import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { escapeHtml } from '../auth/pages';
import type { McpLog } from '../McpHost';
import { sha256 } from '../auth/state';
import { VERSION } from '../version';

/** How long the person has to sign in in the browser. */
const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** What `connect` keeps per server: the client registration and the tokens (never a password). */
interface Saved {
  url: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

/** Where the tokens for a server live: one file per server URL, readable by this user only. */
export function tokenFileFor(serverUrl: string, dir = defaultDir()): string {
  return path.join(dir, `${sha256(serverUrl).slice(0, 16)}.json`);
}

function defaultDir(): string {
  const base = process.env['XDG_CONFIG_HOME'] || (process.platform === 'win32' ? process.env['APPDATA'] : undefined) || path.join(os.homedir(), '.config');
  return path.join(base, 'loxone-mcp', 'connect');
}

/** `http://mimic:8080` → `http://mimic:8080/mcp`; a URL with a path is taken as it is. */
export function mcpUrl(given: string): URL {
  const url = new URL(/^https?:\/\//i.test(given) ? given : `http://${given}`);
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/mcp';
  url.hash = '';
  return url;
}

export interface LoginOptions {
  /** Opens the sign-in page; by default the system browser. */
  openBrowser?: (url: URL) => void | Promise<void>;
  log?: McpLog;
  timeoutMs?: number;
}

/**
 * The OAuth client side of `connect`: registers with the server, sends the person to its sign-in
 * page, takes the code on a loopback callback (RFC 8252) and keeps the tokens in a file. Plain HTTP
 * is fine here: it is the person's own server on their own network, which is exactly what some MCP
 * clients refuse to sign in to.
 */
export class LoginFlow implements OAuthClientProvider {
  private saved: Saved;
  private verifier = '';
  private expectedState = '';
  private callback: http.Server | null = null;
  private port = 0;
  private waiting: { resolve: (code: string) => void; reject: (error: Error) => void } | null = null;
  private pendingUrl: URL | null = null;

  constructor(
    public readonly serverUrl: URL,
    private readonly file: string,
    private readonly options: LoginOptions = {},
  ) {
    this.saved = read(file, serverUrl.href);
  }

  /** Listens for the callback on a free loopback port (before anything asks for the redirect URL). */
  public async listen(): Promise<void> {
    if (this.callback) return;
    const server = http.createServer((req, res) => this.onCallback(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    server.unref();
    this.callback = server;
    this.port = (server.address() as { port: number }).port;
  }

  public close(): void {
    this.callback?.close();
    this.callback = null;
    this.waiting?.reject(new Error('stopped'));
    this.waiting = null;
  }

  public get signedIn(): boolean {
    return Boolean(this.saved.tokens?.access_token || this.saved.tokens?.refresh_token);
  }

  /**
   * Waits until the person signed in on the page the server asked to open, and returns the code.
   * Call after the SDK said it needs a redirect (UnauthorizedError).
   */
  public async waitForCode(): Promise<string> {
    const url = this.pendingUrl;
    if (!url) throw new Error('the server did not ask for a sign-in');
    const code = new Promise<string>((resolve, reject) => {
      this.waiting = { resolve, reject };
      const timer = setTimeout(() => reject(new Error('nobody signed in within 5 minutes')), this.options.timeoutMs ?? LOGIN_TIMEOUT_MS);
      timer.unref();
    });
    this.options.log?.info(`sign in to ${this.serverUrl.origin} in your browser: ${url.href}`);
    try {
      await (this.options.openBrowser ?? openInBrowser)(url);
    } catch {
      // the URL is in the log: the person can open it by hand
    }
    try {
      return await code;
    } finally {
      this.waiting = null;
      this.pendingUrl = null;
    }
  }

  // --- OAuthClientProvider ------------------------------------------------------

  public get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}/callback`;
  }

  public get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: `loxone-mcp connect on ${os.hostname().replace(/\.local$/, '')}`,
      client_uri: 'https://github.com/rudyberends/loxone-mcp',
      software_id: 'loxone-mcp-connect',
      software_version: VERSION,
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  public state(): string {
    this.expectedState = randomBytes(16).toString('base64url');
    return this.expectedState;
  }

  public clientInformation(): OAuthClientInformationMixed | undefined {
    return this.saved.client;
  }

  public saveClientInformation(client: OAuthClientInformationMixed): void {
    this.saved.client = client;
    this.write();
  }

  public tokens(): OAuthTokens | undefined {
    return this.saved.tokens;
  }

  public saveTokens(tokens: OAuthTokens): void {
    this.saved.tokens = tokens;
    this.write();
  }

  public redirectToAuthorization(url: URL): void {
    this.pendingUrl = url;
  }

  public saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  public codeVerifier(): string {
    return this.verifier;
  }

  public invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'client') delete this.saved.client;
    if (scope === 'all' || scope === 'tokens') delete this.saved.tokens;
    if (scope === 'all' || scope === 'verifier') this.verifier = '';
    this.write();
  }

  /** Forgets everything for this server (after a sign-out). */
  public forget(): void {
    this.saved = { url: this.serverUrl.href };
    fs.rmSync(this.file, { force: true });
  }

  // --- the loopback callback ------------------------------------------------------

  private onCallback(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback' || req.method !== 'GET') {
      res.writeHead(404).end();
      return;
    }
    const waiting = this.waiting;
    const page = (title: string, text: string, status = 200) =>
      res
        .writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" })
        .end(
          `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:90vh}main{max-width:28rem;text-align:center}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main></body></html>`,
        );
    if (!waiting || !this.expectedState || url.searchParams.get('state') !== this.expectedState) {
      page('Sign-in not recognised', 'This sign-in does not belong to a running loxone-mcp. Start the sign-in again from your assistant.', 400);
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    this.expectedState = '';
    if (error || !code) {
      page('Not signed in', url.searchParams.get('error_description') ?? error ?? 'No code was given.');
      waiting.reject(new Error(`sign-in ${error === 'access_denied' ? 'cancelled' : `failed: ${url.searchParams.get('error_description') ?? error ?? 'no code'}`}`));
      return;
    }
    page('Signed in', `You can close this tab; your assistant is connected to ${this.serverUrl.host}.`);
    waiting.resolve(code);
  }

  private write(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.saved, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
}

function read(file: string, url: string): Saved {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Saved;
    if (saved.url === url) return saved;
  } catch {
    // none yet
  }
  return { url };
}

/** Opens a URL in the system browser (without a shell, so the URL is never interpreted). */
export function openInBrowser(url: URL): void {
  const href = url.href;
  const [command, args] =
    process.platform === 'darwin' ? ['open', [href]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', href]] : ['xdg-open', [href]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
}
