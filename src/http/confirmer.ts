import { randomBytes } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ConfirmAnswer, Confirmer } from '../tools/context';

/** How long the person has to answer. */
const ANSWER_MS = 5 * 60_000;

/** A visualisation-password prompt waiting for the person on the server's own page. */
export interface SecretPrompt {
  id: string;
  message: string;
  check: (password: string) => Promise<boolean>;
  resolve: (password: string | undefined) => void;
  expiresAt: number;
}

/** The open password prompts, by their unguessable id (it is in the page's URL). */
export class SecretPrompts {
  private readonly open = new Map<string, SecretPrompt>();

  public create(message: string, check: SecretPrompt['check']): { id: string; answer: Promise<string | undefined> } {
    const id = randomBytes(24).toString('base64url');
    let resolve: (password: string | undefined) => void = () => undefined;
    const answer = new Promise<string | undefined>((r) => (resolve = r));
    const timer = setTimeout(() => this.finish(id, undefined), ANSWER_MS);
    timer.unref?.();
    this.open.set(id, { id, message, check, resolve, expiresAt: Date.now() + ANSWER_MS });
    return { id, answer };
  }

  public get(id: string): SecretPrompt | undefined {
    const p = this.open.get(id);
    return p && p.expiresAt > Date.now() ? p : undefined;
  }

  public finish(id: string, password: string | undefined): void {
    const p = this.open.get(id);
    if (!p) return;
    this.open.delete(id);
    p.resolve(password);
  }
}

/**
 * Asks the person through their MCP client: yes/no as a form elicitation, the visualisation
 * password as a URL elicitation to the server's own page (so it never passes the client or model).
 */
export class ElicitationConfirmer implements Confirmer {
  constructor(
    private readonly server: McpServer,
    private readonly prompts: SecretPrompts | null,
    private readonly secretUrl: (id: string) => string | undefined,
    /** The tool call this belongs to: the question goes out on that call's own stream. */
    private readonly relatedRequestId?: string | number,
  ) {}

  private get options() {
    return { timeout: ANSWER_MS, ...(this.relatedRequestId !== undefined ? { relatedRequestId: this.relatedRequestId } : {}) };
  }

  private capabilities(): { form: boolean; url: boolean } {
    const e = this.server.server.getClientCapabilities()?.elicitation as { form?: unknown; url?: unknown } | undefined;
    if (!e) return { form: false, url: false };
    // An empty `elicitation: {}` (older clients) means form only.
    return { form: e.form !== undefined || e.url === undefined, url: e.url !== undefined };
  }

  public canConfirm(): boolean {
    return this.capabilities().form;
  }

  public async confirm(message: string): Promise<ConfirmAnswer> {
    if (!this.capabilities().form) return 'unavailable';
    try {
      const result = await this.server.server.elicitInput(
        { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
        this.options,
      );
      return result.action === 'accept' ? 'accepted' : 'declined';
    } catch {
      return 'declined';
    }
  }

  public async visuPassword(message: string, check: (password: string) => Promise<boolean>): Promise<string | undefined> {
    if (!this.prompts || !this.capabilities().url) return undefined;
    const { id, answer } = this.prompts.create(message, check);
    const url = this.secretUrl(id);
    if (!url) {
      this.prompts.finish(id, undefined);
      return undefined;
    }
    try {
      const result = await this.server.server.elicitInput({ mode: 'url', message, elicitationId: id, url }, this.options);
      if (result.action !== 'accept') {
        this.prompts.finish(id, undefined);
        return undefined;
      }
    } catch {
      this.prompts.finish(id, undefined);
      return undefined;
    }
    const password = await answer;
    await this.server.server
      .createElicitationCompletionNotifier(id)()
      .catch(() => undefined);
    return password;
  }
}
