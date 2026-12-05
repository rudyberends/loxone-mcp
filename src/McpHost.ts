import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MiniserverAddress } from './home/LoxoneHome';
import type { ToolContext } from './tools/context';
import type { McpPolicy } from './safety/policy';

/** Logging, as the host does it. */
export interface McpLog {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** An MCP client that registered itself (OAuth dynamic client registration). */
export interface OAuthClientRecord {
  id: string;
  /** SHA-256 of the client secret, for confidential clients. */
  secretHash?: string;
  name: string;
  redirectUris: string[];
  createdAt: string;
}

/** A person's consent for a client: who, which client, what it may do, its refresh token. */
export interface GrantRecord {
  id: string;
  clientId: string;
  /** The Loxone user who signed in. */
  user: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string;
  /** SHA-256 of the current refresh token (rotated at every use). */
  refreshHash: string;
  refreshExpiresAt: string;
}

/** A Loxone user's token, kept to connect as them without their password. */
export interface UserRecord {
  user: string;
  /** The Loxone token (JWT). Secret: the store must keep it private. */
  token: string;
  clientUuid: string;
}

/** Everything the server keeps between restarts. */
export interface McpPersistedState {
  version: 1;
  clients: Record<string, OAuthClientRecord>;
  grants: Record<string, GrantRecord>;
  users: Record<string, UserRecord>;
}

/** Where the persisted state lives (a file, the host's settings). Keep it private (tokens). */
export interface McpStore {
  load(): McpPersistedState | undefined;
  save(state: McpPersistedState): void;
}

/** One thing the assistant did or tried, for the audit log. */
export interface AuditEntry {
  at: string;
  user: string;
  client: string;
  tool: string;
  target?: string;
  action?: string;
  command?: string;
  outcome: 'done' | 'dry-run' | 'refused' | 'declined' | 'failed';
  detail?: string;
  before?: string;
  after?: string;
}

/** Tools a host adds to the core's (its own devices, its history, ...). */
export interface McpExtension {
  register(server: McpServer, context: ToolContext): void;
}

/**
 * What a host gives the MCP core: the Miniserver, the owner's policy, a store, and optionally an
 * audit log, logging and its own tools. Mimic is one host; the `loxone-mcp` command is another.
 */
export interface McpHost {
  /** Where the Miniserver is (null: not set up yet). */
  miniserver(): MiniserverAddress | null;
  /** What the assistant may operate (read at every call: changes apply at once). */
  policy(): Partial<McpPolicy>;
  store: McpStore;
  audit?(entry: AuditEntry): void;
  log?: McpLog;
  /** The name shown on the sign-in page and to clients. Default "Loxone". */
  serverName?: string;
  /** The public base URL (`https://home.example.com`), when behind a proxy; else taken from each request. */
  publicUrl?(): string | undefined;
  extensions?: McpExtension[];
}
