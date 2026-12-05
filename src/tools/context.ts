import type { LoxoneHome } from '../home/LoxoneHome';
import type { AuditEntry } from '../McpHost';
import type { McpPolicy } from '../safety/policy';

export const SCOPE_READ = 'loxone:read';
export const SCOPE_CONTROL = 'loxone:control';
export const ALL_SCOPES = [SCOPE_READ, SCOPE_CONTROL] as const;

/** Who is asking: a Loxone user through a client, with what the grant allows. */
export interface Principal {
  user: string;
  client: string;
  scopes: ReadonlySet<string>;
  grantId?: string;
}

/** The person's answer to a confirmation. */
export type ConfirmAnswer = 'accepted' | 'declined' | 'unavailable';

/** Asks the person (not the model) through their client. */
export interface Confirmer {
  /** A yes/no question (MCP form elicitation). */
  confirm(message: string): Promise<ConfirmAnswer>;
  /**
   * The visualisation password for a secured control, typed by the person on the server's own page
   * (MCP URL elicitation), so it never passes the model or the client. `undefined` when declined
   * or when the client cannot open such a page.
   */
  visuPassword(message: string, check: (password: string) => Promise<boolean>): Promise<string | undefined>;
  /** Whether the client can ask yes/no questions at all. */
  canConfirm(): boolean;
}

/** What every tool works with. */
export interface ToolContext {
  home: () => Promise<LoxoneHome>;
  principal: Principal;
  policy: () => McpPolicy;
  /** Asks the person, tied to the tool call that needs it (its request id). */
  confirmer: (call: { requestId: string | number }) => Confirmer;
  audit: (entry: Omit<AuditEntry, 'at' | 'user' | 'client'>) => void;
  now: () => number;
}
