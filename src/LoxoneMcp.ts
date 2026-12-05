import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LoxoneAuthenticationError, type Logger } from 'loxone-ts-client';
import { OAuthServer, type GrantView } from './auth/OAuthServer';
import { loxoneClientUuid, StateKeeper } from './auth/state';
import { ElicitationConfirmer } from './http/confirmer';
import { McpHttpHandler, type SignInResult } from './http/McpHttpHandler';
import { LoxoneHome, type MiniserverAddress } from './home/LoxoneHome';
import type { McpHost, McpLog } from './McpHost';
import { completePolicy, type McpPolicy } from './safety/policy';
import { ALL_SCOPES, type Confirmer, type Principal, type ToolContext } from './tools/context';
import { registerTools } from './tools/tools';
import { VERSION } from './version';

/** What the model is told about this server, once per session. */
export const INSTRUCTIONS = `This server is a Loxone smart home (lights, blinds, heating, sensors, alarms, energy), live.
- Start with home_overview; use find to locate controls ("lamp keuken", "Rollladen Bad", any language). Refer to controls as "Name [Room]" exactly as the tools write them.
- describe shows a control's states and the actions it takes; control operates it, set_light_mood picks a room's lighting mood.
- The person's own Loxone user decides what is visible and allowed; the server owner decides what may be operated. Doors, gates, alarms and bulk actions are only done after the person confirms in their client; never ask the person for passwords or codes yourself.
- Values carry their freshness; say so when a value is old. Use dry_run when unsure what an action will do.`;

export interface LoxoneMcpOptions {
  /** Trust X-Forwarded-* headers (behind your own reverse proxy). */
  trustProxy?: boolean;
}

/**
 * A Loxone MCP server. Each person signs in (OAuth) with their own Loxone user; the server keeps one
 * live connection per user (by their Loxone token, never their password), so every state is known
 * and fresh. The host gives the Miniserver, the owner's policy and a store; it mounts `handle` on
 * its web server, or the server runs alone (the `loxone-mcp` command).
 */
export class LoxoneMcp {
  private readonly log: McpLog | undefined;
  private readonly state: StateKeeper;
  private readonly oauth: OAuthServer;
  private readonly http: McpHttpHandler;
  private readonly homes = new Map<string, LoxoneHome>();

  constructor(
    private readonly host: McpHost,
    options: LoxoneMcpOptions = {},
  ) {
    this.log = host.log;
    this.state = new StateKeeper(host.store);
    this.oauth = new OAuthServer(this.state, this.log);
    this.oauth.onRevoked = (id, user) => void this.afterRevoke(id, user);
    this.http = new McpHttpHandler(
      this.oauth,
      {
        serverName: host.serverName ?? 'Loxone',
        signIn: (user, password) => this.signIn(user, password),
        controlAllowed: () => this.policy().control,
        buildServer: (principal, confirmer) => this.buildServer(principal, confirmer),
        ...(this.log ? { log: this.log } : {}),
      },
      { ...(host.publicUrl ? { publicUrl: host.publicUrl } : {}), ...(options.trustProxy ? { trustProxy: true } : {}) },
    );
  }

  /** Connects the homes of everyone with access, so their states are live (and tokens kept fresh). */
  public start(): void {
    for (const user of this.oauth.users()) {
      const home = this.homeOf(user);
      if (!home) continue;
      home.ready().catch((error: Error) => this.log?.warn(`MCP: Miniserver not reached for ${user}`, { message: error.message }));
    }
  }

  public async stop(): Promise<void> {
    await this.http.close();
    for (const home of this.homes.values()) await home.close(true);
    this.homes.clear();
  }

  /** Answers the MCP and OAuth paths (`/mcp`, `/oauth/*`, `/.well-known/oauth-*`); false for others. */
  public handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return this.http.handle(req, res);
  }

  /** Whether a path is one `handle` answers. */
  public static owns(path: string): boolean {
    return McpHttpHandler.owns(path);
  }

  /** For the host's admin page: who has access through which client, and the live connections. */
  public status(): {
    grants: GrantView[];
    users: Array<{ user: string; connected: boolean; error: string | null }>;
    sessions: number;
  } {
    return {
      grants: this.oauth.grants(),
      users: [...this.homes.values()].map((h) => ({ user: h.user, connected: h.connected, error: h.failure?.message ?? null })),
      sessions: this.http.sessionCount,
    };
  }

  /** Takes a client's access away (its sessions end; it must sign in again). */
  public async revokeGrant(id: string): Promise<void> {
    const grant = this.oauth.grants().find((g) => g.id === id);
    this.oauth.revokeGrant(id);
    if (grant) await this.afterRevoke(id, grant.user);
  }

  /**
   * After a grant ended: its sessions close, and a Loxone user left without any grant is forgotten
   * (their Loxone token killed, the connection closed).
   */
  private async afterRevoke(id: string, user: string): Promise<void> {
    await this.http.dropGrant(id);
    if (!this.oauth.users().includes(user)) await this.forgetUser(user);
  }

  /**
   * Serves one person over stdio (for a local client such as Claude Desktop): signed in with a
   * Loxone user and password from the environment, read-only unless `control` is set.
   */
  public static async serveStdio(
    host: Omit<McpHost, 'store'>,
    credentials: { user: string; password: string },
    control: boolean,
  ): Promise<void> {
    const address = host.miniserver();
    if (!address) throw new Error('no Miniserver address');
    const home = new LoxoneHome(address, credentials, { clientUuid: loxoneClientUuid(), clientInfo: 'loxone-mcp', logger: quiet(host.log) });
    const mcp = new LoxoneMcp({ ...host, store: { load: () => undefined, save: () => undefined } });
    mcp.homes.set(credentials.user, home);
    const principal: Principal = { user: credentials.user, client: 'stdio', scopes: new Set(control ? ALL_SCOPES : [ALL_SCOPES[0]]) };
    const server = mcp.buildServer(principal, (s, requestId) => new ElicitationConfirmer(s, null, () => undefined, requestId));
    await home.ready();
    await server.connect(new StdioServerTransport());
  }

  private policy(): McpPolicy {
    return completePolicy(this.host.policy());
  }

  private buildServer(principal: Principal, confirmer: (server: McpServer, requestId: string | number) => Confirmer): McpServer {
    const server = new McpServer({ name: 'loxone-mcp', title: this.host.serverName ?? 'Loxone', version: VERSION }, { instructions: INSTRUCTIONS });
    const context: ToolContext = {
      home: async () => {
        const home = this.homeOf(principal.user);
        if (!home) throw new Error('this Loxone user is no longer signed in');
        await home.ready();
        return home;
      },
      principal,
      policy: () => this.policy(),
      confirmer: (call) => confirmer(server, call.requestId),
      audit: (entry) => this.host.audit?.({ ...entry, at: new Date().toISOString(), user: principal.user, client: principal.client }),
      now: Date.now,
    };
    registerTools(server, context);
    for (const extension of this.host.extensions ?? []) extension.register(server, context);
    return server;
  }

  /** The live home of a signed-in user (connecting with their kept token). */
  private homeOf(user: string): LoxoneHome | undefined {
    const existing = this.homes.get(user);
    if (existing) return existing;
    const record = this.state.current.users[user];
    const address = this.host.miniserver();
    if (!record || !address) return undefined;
    const home = this.newHome(address, user, { user, token: record.token }, record.clientUuid);
    this.homes.set(user, home);
    return home;
  }

  private newHome(address: MiniserverAddress, user: string, credentials: ConstructorParameters<typeof LoxoneHome>[1], clientUuid: string): LoxoneHome {
    const home = new LoxoneHome(address, credentials, {
      clientUuid,
      clientInfo: `${this.host.serverName ?? 'loxone-mcp'} MCP`,
      logger: quiet(this.log),
      onToken: (token) => this.state.change((s) => (s.users[user] = { user, token, clientUuid })),
      onTokenRejected: () => {
        this.log?.warn(`MCP: the Loxone token of ${user} was rejected; they must sign in again`);
        this.oauth.revokeUser(user);
        void this.forgetUser(user);
      },
    });
    return home;
  }

  /** Checks a Loxone sign-in by connecting as that user; on success this becomes their live home. */
  private async signIn(user: string, password: string): Promise<SignInResult> {
    const address = this.host.miniserver();
    if (!address) return { ok: false, reason: 'unreachable', error: 'no Miniserver is set up' };
    const clientUuid = this.state.current.users[user]?.clientUuid ?? loxoneClientUuid();
    const home = this.newHome(address, user, { user, password }, clientUuid);
    try {
      await home.ready();
    } catch (error) {
      await home.close(false);
      if (error instanceof LoxoneAuthenticationError || /401|403|auth|password|user/i.test((error as Error).message)) return { ok: false, reason: 'wrong' };
      return { ok: false, reason: 'unreachable', error: (error as Error).message };
    }
    const old = this.homes.get(user);
    this.homes.set(user, home);
    if (old && old !== home) await old.close(true);
    return { ok: true };
  }

  private async forgetUser(user: string): Promise<void> {
    const home = this.homes.get(user);
    this.homes.delete(user);
    this.state.change((s) => delete s.users[user]);
    if (home) await home.close(false);
  }
}

/** loxone-ts-client's logger, fed into the host's (its debug and trace dropped). */
function quiet(log: McpLog | undefined): Logger | undefined {
  if (!log) return undefined;
  return {
    trace: () => undefined,
    debug: () => undefined,
    info: (m: string) => log.debug(`loxone: ${m}`),
    warn: (m: string) => log.warn(`loxone: ${m}`),
    error: (m: string) => log.error(`loxone: ${m}`),
  };
}
