import { randomUUID } from 'node:crypto';
import type { GrantRecord, McpLog, OAuthClientRecord } from '../McpHost';
import { ALL_SCOPES, SCOPE_CONTROL, SCOPE_READ, type Principal } from '../tools/context';
import { sameSecret, secret, sha256, sha256Base64Url, type StateKeeper } from './state';

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 90 * 86_400_000;
const CODE_TTL_MS = 5 * 60_000;
const PENDING_TTL_MS = 15 * 60_000;
const MAX_CLIENTS = 200;
/** Failed sign-ins per address before it has to wait. */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;

/** An OAuth error, sent as `{ error, error_description }` with its HTTP status. */
export class OAuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
  }
}

/** An authorization request waiting for the person to sign in. */
export interface PendingRequest {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
  scopes: string[];
  expiresAt: number;
}

interface IssuedCode {
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: number;
}

interface AccessToken {
  grantId: string;
  expiresAt: number;
}

/** What the host sees of a grant (no secrets). */
export interface GrantView {
  id: string;
  user: string;
  client: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string;
}

/**
 * The OAuth 2.1 authorization server in front of the MCP endpoint (as the MCP authorization spec
 * asks): dynamic client registration, authorization code with PKCE (S256 only), rotating refresh
 * tokens, revocation. A person signs in with their Loxone user; what they consent to is a grant.
 * Secrets are kept only as hashes; access tokens and codes only in memory.
 */
export class OAuthServer {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly codes = new Map<string, IssuedCode>();
  private readonly access = new Map<string, AccessToken>();
  private readonly failures = new Map<string, { count: number; until: number }>();
  /** Told about every grant that ends, however it ended (the client's revoke, the owner, a refused token). */
  public onRevoked: ((grantId: string, user: string) => void) | undefined;

  constructor(
    private readonly state: StateKeeper,
    private readonly log: McpLog | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  // --- registration (RFC 7591) ------------------------------------------------

  public register(body: Record<string, unknown>): Record<string, unknown> {
    const uris = Array.isArray(body['redirect_uris']) ? (body['redirect_uris'] as unknown[]).filter((u): u is string => typeof u === 'string') : [];
    if (uris.length === 0) throw new OAuthError('invalid_redirect_uri', 'redirect_uris is required');
    for (const uri of uris) if (!acceptableRedirect(uri)) throw new OAuthError('invalid_redirect_uri', `redirect URI not allowed: ${uri}`);
    const method = typeof body['token_endpoint_auth_method'] === 'string' ? body['token_endpoint_auth_method'] : 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      throw new OAuthError('invalid_client_metadata', `token_endpoint_auth_method ${method} is not supported`);
    }
    const name = (typeof body['client_name'] === 'string' ? body['client_name'] : 'An MCP client').slice(0, 80);
    const id = randomUUID();
    const clientSecret = method === 'none' ? undefined : secret('lxs');
    const record: OAuthClientRecord = {
      id,
      name,
      redirectUris: uris,
      createdAt: new Date(this.now()).toISOString(),
      ...(clientSecret ? { secretHash: sha256(clientSecret) } : {}),
    };
    this.state.change((s) => {
      s.clients[id] = record;
      this.pruneClients(s.clients, s.grants);
    });
    this.log?.info(`MCP client registered: ${name}`, { clientId: id });
    return {
      client_id: id,
      client_id_issued_at: Math.floor(this.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: method,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    };
  }

  // --- authorization ------------------------------------------------------------

  /**
   * Checks an authorization request. Problems with the client or redirect URI cannot be sent back
   * (`OAuthError` thrown: show it); later problems go back to the client as a redirect.
   */
  public begin(query: URLSearchParams): { pending: PendingRequest } | { redirect: string } {
    const client = this.client(query.get('client_id'));
    const redirectUri = query.get('redirect_uri') ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : '');
    if (!redirectMatches(client.redirectUris, redirectUri)) throw new OAuthError('invalid_request', 'redirect_uri does not match the registered one');
    const state = query.get('state') ?? undefined;
    const fail = (error: string, description: string) => ({ redirect: withParams(redirectUri, { error, error_description: description, state }) });
    if (query.get('response_type') !== 'code') return fail('unsupported_response_type', 'only response_type=code');
    const challenge = query.get('code_challenge');
    if (!challenge || query.get('code_challenge_method') !== 'S256') return fail('invalid_request', 'PKCE with S256 is required');
    const requested = (query.get('scope') ?? ALL_SCOPES.join(' ')).split(/\s+/).filter((s) => (ALL_SCOPES as readonly string[]).includes(s));
    const scopes = requested.includes(SCOPE_READ) ? requested : [SCOPE_READ, ...requested];
    this.sweep();
    const pending: PendingRequest = {
      id: secret('lxp'),
      clientId: client.id,
      clientName: client.name,
      redirectUri,
      state,
      codeChallenge: challenge,
      scopes,
      expiresAt: this.now() + PENDING_TTL_MS,
    };
    this.pending.set(pending.id, pending);
    return { pending };
  }

  public pendingRequest(id: string | null | undefined): PendingRequest | undefined {
    const p = id ? this.pending.get(id) : undefined;
    return p && p.expiresAt > this.now() ? p : undefined;
  }

  /** The person cancelled: back to the client with `access_denied`. */
  public cancel(request: PendingRequest): string {
    this.pending.delete(request.id);
    return withParams(request.redirectUri, { error: 'access_denied', error_description: 'the person cancelled', state: request.state });
  }

  /** Whether this address has failed too often lately. */
  public blocked(address: string): boolean {
    const f = this.failures.get(address);
    return Boolean(f && f.count >= MAX_FAILURES && f.until > this.now());
  }

  public failed(address: string): void {
    const f = this.failures.get(address);
    const fresh = !f || f.until <= this.now();
    this.failures.set(address, { count: fresh ? 1 : f.count + 1, until: this.now() + FAILURE_WINDOW_MS });
  }

  /** The person signed in as `user` and agreed: make the grant, send the client its code. */
  public approve(request: PendingRequest, user: string, allowControl: boolean): string {
    this.pending.delete(request.id);
    const scopes = request.scopes.filter((s) => s !== SCOPE_CONTROL || allowControl);
    const now = new Date(this.now()).toISOString();
    const grant: GrantRecord = {
      id: randomUUID(),
      clientId: request.clientId,
      user,
      scopes,
      createdAt: now,
      lastUsedAt: now,
      refreshHash: '',
      refreshExpiresAt: now,
    };
    this.state.change((s) => {
      // One grant per client and person: signing in again replaces the old one.
      for (const [id, g] of Object.entries(s.grants)) if (g.clientId === grant.clientId && g.user === user) delete s.grants[id];
      s.grants[grant.id] = grant;
    });
    this.dropAccess((g) => !this.state.current.grants[g]);
    const code = secret('lxc');
    this.codes.set(sha256(code), {
      grantId: grant.id,
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    this.failures.delete(`user:${user}`);
    this.log?.info(`MCP access granted to ${request.clientName} for Loxone user ${user}`, { scopes });
    return withParams(request.redirectUri, { code, state: request.state });
  }

  // --- tokens ------------------------------------------------------------------------

  public token(form: URLSearchParams, basic: { id: string; secret: string } | undefined): Record<string, unknown> {
    const clientId = basic?.id ?? form.get('client_id');
    const client = this.client(clientId, 'invalid_client');
    if (client.secretHash) {
      const given = basic?.secret ?? form.get('client_secret') ?? '';
      if (!sameSecret(sha256(given), client.secretHash)) throw new OAuthError('invalid_client', 'client authentication failed', 401);
    }
    const type = form.get('grant_type');
    if (type === 'authorization_code') return this.exchangeCode(form, client);
    if (type === 'refresh_token') return this.refresh(form, client);
    throw new OAuthError('unsupported_grant_type', 'only authorization_code and refresh_token');
  }

  private exchangeCode(form: URLSearchParams, client: OAuthClientRecord): Record<string, unknown> {
    const code = form.get('code') ?? '';
    const key = sha256(code);
    const issued = this.codes.get(key);
    this.codes.delete(key);
    if (!issued || issued.expiresAt < this.now() || issued.clientId !== client.id) throw new OAuthError('invalid_grant', 'the code is invalid or expired');
    const redirect = form.get('redirect_uri');
    if (redirect !== null && redirect !== issued.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
    const verifier = form.get('code_verifier') ?? '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameSecret(sha256Base64Url(verifier), issued.codeChallenge)) {
      throw new OAuthError('invalid_grant', 'PKCE verification failed');
    }
    const grant = this.state.current.grants[issued.grantId];
    if (!grant) throw new OAuthError('invalid_grant', 'the grant was revoked');
    return this.issue(grant);
  }

  private refresh(form: URLSearchParams, client: OAuthClientRecord): Record<string, unknown> {
    const hash = sha256(form.get('refresh_token') ?? '');
    const grant = Object.values(this.state.current.grants).find((g) => g.refreshHash && sameSecret(g.refreshHash, hash));
    if (!grant || grant.clientId !== client.id || Date.parse(grant.refreshExpiresAt) < this.now()) {
      throw new OAuthError('invalid_grant', 'the refresh token is invalid or expired');
    }
    const asked = form.get('scope');
    if (asked) {
      const narrowed = asked.split(/\s+/).filter((s) => grant.scopes.includes(s));
      if (narrowed.length) this.state.change((s) => (s.grants[grant.id]!.scopes = narrowed));
    }
    return this.issue(this.state.current.grants[grant.id]!);
  }

  /** A fresh access token and a rotated refresh token for a grant. */
  private issue(grant: GrantRecord): Record<string, unknown> {
    const accessToken = secret('lxa');
    const refreshToken = secret('lxr');
    this.dropAccess((g) => g === grant.id);
    this.access.set(sha256(accessToken), { grantId: grant.id, expiresAt: this.now() + ACCESS_TTL_S * 1000 });
    const now = new Date(this.now()).toISOString();
    this.state.change((s) => {
      const g = s.grants[grant.id];
      if (!g) return;
      g.refreshHash = sha256(refreshToken);
      g.refreshExpiresAt = new Date(this.now() + REFRESH_TTL_MS).toISOString();
      g.lastUsedAt = now;
    });
    return { access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refreshToken, scope: grant.scopes.join(' ') };
  }

  /** RFC 7009: forget an access or refresh token (always "ok", as the RFC asks). */
  public revoke(form: URLSearchParams): void {
    const hash = sha256(form.get('token') ?? '');
    const access = this.access.get(hash);
    if (access) {
      this.access.delete(hash);
      return;
    }
    const grant = Object.values(this.state.current.grants).find((g) => g.refreshHash && sameSecret(g.refreshHash, hash));
    if (grant) this.revokeGrant(grant.id);
  }

  // --- resource side --------------------------------------------------------------

  /** Who a bearer token belongs to, or null when it is not (or no longer) valid. */
  public authenticate(bearer: string | undefined): Principal | null {
    if (!bearer) return null;
    const entry = this.access.get(sha256(bearer));
    if (!entry || entry.expiresAt < this.now()) return null;
    const grant = this.state.current.grants[entry.grantId];
    if (!grant) return null;
    if (this.now() - Date.parse(grant.lastUsedAt) > 3_600_000) {
      this.state.change((s) => {
        const g = s.grants[grant.id];
        if (g) g.lastUsedAt = new Date(this.now()).toISOString();
      });
    }
    const client = this.state.current.clients[grant.clientId];
    return { user: grant.user, client: client?.name ?? 'MCP client', scopes: new Set(grant.scopes), grantId: grant.id };
  }

  // --- for the host -------------------------------------------------------------------

  public grants(): GrantView[] {
    const { grants, clients } = this.state.current;
    return Object.values(grants)
      .map((g) => ({ id: g.id, user: g.user, client: clients[g.clientId]?.name ?? 'MCP client', scopes: g.scopes, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt }))
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  public revokeGrant(id: string): void {
    const grant = this.state.current.grants[id];
    if (!grant) return;
    this.state.change((s) => delete s.grants[id]);
    this.dropAccess((g) => g === id);
    this.onRevoked?.(id, grant.user);
  }

  /** Revokes every grant of a Loxone user (their token stopped working, or they were removed). */
  public revokeUser(user: string): void {
    const ids = Object.values(this.state.current.grants).filter((g) => g.user === user).map((g) => g.id);
    for (const id of ids) this.revokeGrant(id);
  }

  /** The Loxone users that have at least one grant. */
  public users(): string[] {
    return [...new Set(Object.values(this.state.current.grants).map((g) => g.user))];
  }

  private client(id: string | null | undefined, code = 'invalid_request'): OAuthClientRecord {
    const client = id ? this.state.current.clients[id] : undefined;
    if (!client) throw new OAuthError(code, 'unknown client_id', code === 'invalid_client' ? 401 : 400);
    return client;
  }

  private dropAccess(match: (grantId: string) => boolean): void {
    for (const [hash, a] of this.access) if (match(a.grantId) || a.expiresAt < this.now()) this.access.delete(hash);
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, p] of this.pending) if (p.expiresAt < now) this.pending.delete(id);
    for (const [k, c] of this.codes) if (c.expiresAt < now) this.codes.delete(k);
    for (const [k, f] of this.failures) if (f.until < now) this.failures.delete(k);
  }

  /** Keeps registrations bounded: clients without a grant go first, oldest first. */
  private pruneClients(clients: Record<string, OAuthClientRecord>, grants: Record<string, GrantRecord>): void {
    const ids = Object.keys(clients);
    if (ids.length <= MAX_CLIENTS) return;
    const used = new Set(Object.values(grants).map((g) => g.clientId));
    const removable = ids.filter((id) => !used.has(id)).sort((a, b) => clients[a]!.createdAt.localeCompare(clients[b]!.createdAt));
    for (const id of removable.slice(0, ids.length - MAX_CLIENTS)) delete clients[id];
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https anywhere, http only to this machine, or an app's own scheme (`cursor://`), never script/data/file. */
export function acceptableRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:'].includes(url.protocol);
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
export function redirectMatches(registered: readonly string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let given: URL;
  try {
    given = new URL(uri);
  } catch {
    return false;
  }
  if (given.protocol !== 'http:' || !LOOPBACK.has(given.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === 'http:' && u.hostname === given.hostname && u.pathname === given.pathname && u.search === given.search;
    } catch {
      return false;
    }
  });
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}
