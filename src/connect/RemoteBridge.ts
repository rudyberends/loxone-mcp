import { auth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { isInitializeRequest, isJSONRPCRequest, isJSONRPCResponse, type JSONRPCMessage, type JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpLog } from '../McpHost';
import { LoginFlow } from './LoginFlow';

/** How often a message is tried again after the server lost the session or asked for a sign-in. */
const RETRIES = 2;

/**
 * `loxone-mcp connect`: a local MCP server (stdio) that relays every message to a loxone-mcp server
 * on the network, such as Mimic. It signs in with OAuth itself, so clients that refuse OAuth over
 * plain HTTP (Claude Code, Claude Desktop) can still use a server on the LAN. Everything passes
 * through unchanged, the server's questions (confirmations, password pages) included. When the
 * server forgets the session (a restart), the bridge opens a new one with the client's own
 * initialize, unseen by the client.
 */
export class RemoteBridge {
  private remote: StreamableHTTPClientTransport;
  /** The client's initialize, replayed when a new session is needed. */
  private initialize: JSONRPCRequest | null = null;
  private initializeId: JSONRPCRequest['id'] | null = null;
  private signingIn: Promise<void> | null = null;
  private reopening: Promise<void> | null = null;
  private replay = 0;
  private replayWaiters = new Map<string, (message: JSONRPCMessage) => void>();
  private closed = false;

  constructor(
    private readonly local: Transport,
    private readonly login: LoginFlow,
    private readonly log?: McpLog,
  ) {
    this.remote = this.openRemote();
  }

  public async start(): Promise<void> {
    await this.login.listen();
    this.local.onmessage = (message) => void this.toRemote(message);
    this.local.onclose = () => void this.close();
    this.local.onerror = (error) => this.log?.warn(`local: ${error.message}`);
    await this.remote.start();
    await this.local.start();
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.login.close();
    await this.remote.terminateSession().catch(() => undefined);
    await this.remote.close().catch(() => undefined);
    await this.local.close().catch(() => undefined);
  }

  private openRemote(): StreamableHTTPClientTransport {
    const transport = new StreamableHTTPClientTransport(this.login.serverUrl, { authProvider: this.login });
    transport.onmessage = (message) => this.fromRemote(message);
    transport.onerror = (error) => {
      if (!(error instanceof UnauthorizedError)) this.log?.debug(`server: ${error.message}`);
    };
    return transport;
  }

  private fromRemote(message: JSONRPCMessage): void {
    if (isJSONRPCResponse(message)) {
      const waiter = this.replayWaiters.get(String(message.id));
      if (waiter) return waiter(message);
      if (message.id === this.initializeId) {
        const version = (message.result as { protocolVersion?: string }).protocolVersion;
        if (version) this.remote.setProtocolVersion(version);
      }
    }
    void this.local.send(message).catch((error: Error) => this.log?.warn(`local: ${error.message}`));
  }

  private async toRemote(message: JSONRPCMessage): Promise<void> {
    if (isJSONRPCRequest(message) && isInitializeRequest(message)) {
      this.initialize = message;
      this.initializeId = message.id;
    }
    for (let attempt = 0; ; attempt++) {
      // Hold everything while signing in or reopening, so nothing overtakes it.
      await this.signingIn;
      await this.reopening;
      const transport = this.remote;
      try {
        await transport.send(message);
        return;
      } catch (error) {
        if (this.closed) return;
        // Cut off because the bridge replaced the connection (another message found the session
        // gone): send it again on the new one.
        if (attempt < RETRIES && (transport !== this.remote || this.reopening)) continue;
        if (attempt < RETRIES && error instanceof UnauthorizedError) {
          await this.signIn().catch((e: Error) => this.log?.error(e.message));
          continue;
        }
        if (attempt < RETRIES && error instanceof StreamableHTTPError && error.code === 404 && this.initialize && !isInitializeRequest(message)) {
          await this.reopen(transport);
          continue;
        }
        this.fail(message, error as Error);
        return;
      }
    }
  }

  /** One sign-in at a time: every message waits for it. */
  private signIn(): Promise<void> {
    this.signingIn ??= (async () => {
      try {
        const code = await this.login.waitForCode();
        await this.remote.finishAuth(code);
        this.log?.info(`signed in to ${this.login.serverUrl.origin}`);
      } finally {
        this.signingIn = null;
      }
    })();
    return this.signingIn;
  }

  /** The server lost the session: a new transport and session, initialised as the client did. */
  private reopen(lost: StreamableHTTPClientTransport): Promise<void> {
    if (this.remote !== lost) return Promise.resolve();
    this.reopening ??= (async () => {
      try {
        this.log?.info('the server lost the session; opening a new one');
        await lost.close().catch(() => undefined);
        this.remote = this.openRemote();
        await this.remote.start();
        const id = `loxone-mcp-reopen-${++this.replay}`;
        const answered = new Promise<JSONRPCMessage>((resolve) => this.replayWaiters.set(id, resolve));
        await this.remote.send({ ...this.initialize!, id });
        const answer = await answered;
        this.replayWaiters.delete(id);
        const version = 'result' in answer ? (answer.result as { protocolVersion?: string }).protocolVersion : undefined;
        if (version) this.remote.setProtocolVersion(version);
        await this.remote.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      } finally {
        this.reopening = null;
      }
    })();
    return this.reopening;
  }

  /** A request that could not be delivered gets an error answer, so the client is not left waiting. */
  private fail(message: JSONRPCMessage, error: Error): void {
    this.log?.warn(`not delivered: ${error.message}`);
    if (!isJSONRPCRequest(message)) return;
    const text =
      error instanceof UnauthorizedError
        ? `Not signed in to ${this.login.serverUrl.origin}. Run "loxone-mcp login ${this.login.serverUrl.origin}" or try again.`
        : `${this.login.serverUrl.origin} could not be reached: ${error.message}`;
    void this.local.send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: text } }).catch(() => undefined);
  }
}

/** `loxone-mcp login`: signs in once, so `connect` starts with a token. */
export async function signInOnce(login: LoginFlow, log?: McpLog): Promise<void> {
  await login.listen();
  try {
    const first = await auth(login, { serverUrl: login.serverUrl });
    if (first === 'AUTHORIZED') {
      log?.info(`already signed in to ${login.serverUrl.origin}`);
      return;
    }
    const code = await login.waitForCode();
    await auth(login, { serverUrl: login.serverUrl, authorizationCode: code });
    log?.info(`signed in to ${login.serverUrl.origin}`);
  } finally {
    login.close();
  }
}

/** `loxone-mcp logout`: revokes the grant at the server and forgets the tokens. */
export async function signOut(login: LoginFlow, log?: McpLog): Promise<void> {
  const tokens = login.tokens();
  const client = login.clientInformation();
  const token = tokens?.refresh_token ?? tokens?.access_token;
  if (token) {
    const body = new URLSearchParams({ token, ...(client ? { client_id: client.client_id } : {}) });
    await fetch(new URL('/oauth/revoke', login.serverUrl), { method: 'POST', body }).catch((error: Error) => log?.warn(`revoke: ${error.message}`));
  }
  login.forget();
  log?.info(`signed out of ${login.serverUrl.origin}`);
}
