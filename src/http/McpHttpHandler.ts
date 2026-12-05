import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { OAuthError, type OAuthServer } from '../auth/OAuthServer';
import { language, messagePage, signInPage, t, visuPage } from '../auth/pages';
import type { McpLog } from '../McpHost';
import { ALL_SCOPES, SCOPE_CONTROL, type Principal } from '../tools/context';
import { ElicitationConfirmer, SecretPrompts } from './confirmer';

const MAX_BODY = 1024 * 1024;
/** An MCP session nobody used for this long is closed. */
const SESSION_IDLE_MS = 60 * 60_000;

/** The outcome of checking a Loxone sign-in. */
export type SignInResult = { ok: true } | { ok: false; reason: 'wrong' | 'unreachable'; error?: string };

/** What the HTTP side needs from the core. */
export interface McpHttpCore {
  serverName: string;
  signIn(user: string, password: string): Promise<SignInResult>;
  controlAllowed(): boolean;
  buildServer(principal: Principal, confirmer: (server: McpServer, requestId: string | number) => ElicitationConfirmer): McpServer;
  log?: McpLog;
}

export interface McpHttpOptions {
  /** The public base URL; otherwise taken from each request. */
  publicUrl?: () => string | undefined;
  /** Trust `X-Forwarded-Proto` / `X-Forwarded-Host` / `X-Forwarded-For` (behind your own reverse proxy). */
  trustProxy?: boolean;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  grantId: string | undefined;
  lastSeen: number;
}

/**
 * The HTTP face of the server: OAuth metadata and endpoints, the sign-in and password pages, and the
 * MCP endpoint itself (Streamable HTTP, one session per client connection, each bound to its grant).
 * `handle` answers the paths it owns and returns false for every other, so a host can mount it on
 * its own web server.
 */
export class McpHttpHandler {
  private readonly sessions = new Map<string, Session>();
  private readonly prompts = new SecretPrompts();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly oauth: OAuthServer,
    private readonly core: McpHttpCore,
    private readonly options: McpHttpOptions = {},
  ) {
    this.sweeper = setInterval(() => this.sweep(), 5 * 60_000);
    this.sweeper.unref();
  }

  /** The paths this handler answers (for a host that routes by prefix). */
  public static owns(path: string): boolean {
    return path === '/mcp' || path.startsWith('/oauth/') || path.startsWith('/.well-known/oauth-');
  }

  public async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (!McpHttpHandler.owns(path)) return false;
    try {
      await this.route(req, res, url);
    } catch (error) {
      if (error instanceof OAuthError) {
        json(res, error.status, { error: error.code, error_description: error.message });
      } else {
        this.core.log?.error('MCP HTTP request failed', { path, message: (error as Error).message });
        if (!res.headersSent) json(res, 500, { error: 'server_error' });
        else res.end();
      }
    }
    return true;
  }

  public async close(): Promise<void> {
    clearInterval(this.sweeper);
    for (const [id, s] of this.sessions) {
      this.sessions.delete(id);
      await s.transport.close().catch(() => undefined);
    }
  }

  /** Closes the sessions of a grant (it was revoked). */
  public async dropGrant(grantId: string): Promise<void> {
    for (const [id, s] of this.sessions) {
      if (s.grantId !== grantId) continue;
      this.sessions.delete(id);
      await s.transport.close().catch(() => undefined);
    }
  }

  public get sessionCount(): number {
    return this.sessions.size;
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? 'GET';
    const path = url.pathname;
    const base = this.baseUrl(req);
    cors(res, path);
    if (method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (path.startsWith('/.well-known/oauth-protected-resource') && method === 'GET') {
      json(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: [...ALL_SCOPES],
        bearer_methods_supported: ['header'],
        resource_name: this.core.serverName,
      });
      return;
    }
    if (path.startsWith('/.well-known/oauth-authorization-server') && method === 'GET') {
      json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        scopes_supported: [...ALL_SCOPES],
        authorization_response_iss_parameter_supported: false,
      });
      return;
    }
    if (path === '/oauth/register' && method === 'POST') {
      json(res, 201, this.oauth.register(JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>));
      return;
    }
    if (path === '/oauth/authorize' && method === 'GET') return this.authorizePage(req, res, url);
    if (path === '/oauth/authorize' && method === 'POST') return this.authorizeSubmit(req, res);
    if (path === '/oauth/token' && method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      res.setHeader('Cache-Control', 'no-store');
      json(res, 200, this.oauth.token(form, basicAuth(req)));
      return;
    }
    if (path === '/oauth/revoke' && method === 'POST') {
      this.oauth.revoke(new URLSearchParams(await readBody(req)));
      res.writeHead(200).end();
      return;
    }
    const secretMatch = /^\/oauth\/secret\/([A-Za-z0-9_-]+)$/.exec(path);
    if (secretMatch) return this.secretPage(req, res, secretMatch[1]!, method);
    if (path === '/mcp') return this.mcp(req, res, base);
    json(res, 404, { error: 'not_found' });
  }

  // --- sign-in ----------------------------------------------------------------------

  private authorizePage(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const lang = language(req.headers['accept-language']);
    let begun: ReturnType<OAuthServer['begin']>;
    try {
      begun = this.oauth.begin(url.searchParams);
    } catch (error) {
      html(res, 400, messagePage(lang, 'expired').replace('</main>', `<p>${(error as Error).message.replace(/</g, '&lt;')}</p></main>`));
      return;
    }
    if ('redirect' in begun) {
      redirect(res, begun.redirect);
      return;
    }
    html(res, 200, this.signIn(lang, begun.pending));
  }

  private signIn(lang: ReturnType<typeof language>, p: NonNullable<ReturnType<OAuthServer['pendingRequest']>>, extra: { user?: string; error?: string } = {}): string {
    const controlAllowed = this.core.controlAllowed();
    return signInPage({
      lang,
      server: this.core.serverName,
      client: p.clientName,
      redirectHost: hostOf(p.redirectUri),
      request: p.id,
      action: '/oauth/authorize',
      offerControl: p.scopes.includes(SCOPE_CONTROL) && controlAllowed,
      controlOff: p.scopes.includes(SCOPE_CONTROL) && !controlAllowed,
      ...extra,
    });
  }

  private async authorizeSubmit(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const lang = language(req.headers['accept-language']);
    const form = new URLSearchParams(await readBody(req));
    const pending = this.oauth.pendingRequest(form.get('request'));
    if (!pending) {
      html(res, 400, messagePage(lang, 'expired'));
      return;
    }
    if (form.get('decision') === 'cancel') {
      redirect(res, this.oauth.cancel(pending));
      return;
    }
    const user = (form.get('username') ?? '').trim();
    const password = form.get('password') ?? '';
    const address = this.clientAddress(req);
    if (this.oauth.blocked(address) || this.oauth.blocked(`user:${user}`)) {
      html(res, 429, this.signIn(lang, pending, { user, error: t(lang, 'tooMany') }));
      return;
    }
    const result = user && password ? await this.core.signIn(user, password) : ({ ok: false, reason: 'wrong' } as const);
    if (!result.ok) {
      if (result.reason === 'wrong') {
        this.oauth.failed(address);
        this.oauth.failed(`user:${user}`);
        this.core.log?.warn('MCP sign-in failed', { user, address });
      }
      const error = result.reason === 'wrong' ? t(lang, 'wrong') : t(lang, 'unreachable', { error: result.error ?? '' });
      html(res, 200, this.signIn(lang, pending, { user, error }));
      return;
    }
    redirect(res, this.oauth.approve(pending, user, form.get('control') === '1' && this.core.controlAllowed()));
  }

  private async secretPage(req: IncomingMessage, res: ServerResponse, id: string, method: string): Promise<void> {
    const lang = language(req.headers['accept-language']);
    const prompt = this.prompts.get(id);
    if (!prompt) {
      html(res, 404, messagePage(lang, 'expired'));
      return;
    }
    const action = `/oauth/secret/${id}`;
    if (method === 'GET') {
      html(res, 200, visuPage({ lang, message: prompt.message, action }));
      return;
    }
    if (method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const form = new URLSearchParams(await readBody(req));
    if (form.get('decision') === 'cancel') {
      this.prompts.finish(id, undefined);
      html(res, 200, messagePage(lang, 'cancelled'));
      return;
    }
    const password = form.get('password') ?? '';
    if (!(await prompt.check(password).catch(() => false))) {
      html(res, 200, visuPage({ lang, message: prompt.message, action, error: t(lang, 'visuWrong') }));
      return;
    }
    this.prompts.finish(id, password);
    html(res, 200, messagePage(lang, 'done'));
  }

  // --- MCP -----------------------------------------------------------------------------

  private async mcp(req: IncomingMessage, res: ServerResponse, base: string): Promise<void> {
    const auth = req.headers.authorization;
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
    const principal = this.oauth.authenticate(bearer);
    if (!principal) {
      res.setHeader(
        'WWW-Authenticate',
        `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"${bearer ? ', error="invalid_token"' : ''}, scope="${ALL_SCOPES.join(' ')}"`,
      );
      json(res, 401, { error: bearer ? 'invalid_token' : 'unauthorized' });
      return;
    }

    const sessionId = header(req, 'mcp-session-id');
    const body = req.method === 'POST' ? parseJson(await readBody(req)) : undefined;

    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session || session.grantId !== principal.grantId) {
        json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        return;
      }
      session.lastSeen = Date.now();
      await session.transport.handleRequest(req, res, body);
      if (req.method === 'DELETE') this.sessions.delete(sessionId);
      return;
    }

    if (req.method !== 'POST' || !isInitialize(body)) {
      json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'No session: send initialize first' }, id: null });
      return;
    }

    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server, grantId: principal.grantId, lastSeen: Date.now() });
      },
      onsessionclosed: (id) => {
        this.sessions.delete(id);
      },
    });
    const server = this.core.buildServer(
      principal,
      (s, requestId) => new ElicitationConfirmer(s, this.prompts, (id) => `${base}/oauth/secret/${id}`, requestId),
    );
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private sweep(): void {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of this.sessions) {
      if (s.lastSeen > cutoff) continue;
      this.sessions.delete(id);
      void s.transport.close().catch(() => undefined);
    }
  }

  private baseUrl(req: IncomingMessage): string {
    const configured = this.options.publicUrl?.();
    if (configured) return configured.replace(/\/+$/, '');
    const forwardedProto = this.options.trustProxy ? header(req, 'x-forwarded-proto')?.split(',')[0]?.trim() : undefined;
    const forwardedHost = this.options.trustProxy ? header(req, 'x-forwarded-host')?.split(',')[0]?.trim() : undefined;
    const proto = forwardedProto ?? ((req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http');
    return `${proto}://${forwardedHost ?? req.headers.host ?? 'localhost'}`;
  }

  private clientAddress(req: IncomingMessage): string {
    const forwarded = this.options.trustProxy ? header(req, 'x-forwarded-for')?.split(',')[0]?.trim() : undefined;
    return forwarded ?? req.socket.remoteAddress ?? 'unknown';
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function isInitialize(body: unknown): boolean {
  return Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body);
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new OAuthError('invalid_request', 'request body too large', 413);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function basicAuth(req: IncomingMessage): { id: string; secret: string } | undefined {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Basic ')) return undefined;
  const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return undefined;
  return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function html(res: ServerResponse, status: number, body: string): void {
  res
    .writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
    })
    .end(body);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' }).end();
}

/** Browser-based MCP clients call the metadata, token and MCP endpoints cross-origin. */
function cors(res: ServerResponse, path: string): void {
  if (path === '/oauth/authorize' || path.startsWith('/oauth/secret/')) return;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
}

function hostOf(uri: string): string {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : `${u.protocol}//`;
  } catch {
    return uri;
  }
}
