import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { McpPersistedState, McpStore } from '../McpHost';

/** A random secret with a recognisable prefix (`lxa_…` access, `lxr_…` refresh), 256 bits. */
export function secret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function sha256Base64Url(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

/** Constant-time string comparison. */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A Loxone client UUID (`xxxxxxxx-xxxx-xxxx-xxxxxxxxxxxxxxxx`), random. */
export function loxoneClientUuid(): string {
  const h = randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16)}`;
}

const EMPTY: McpPersistedState = { version: 1, clients: {}, grants: {}, users: {} };

/** The persisted state, read once and written after every change. */
export class StateKeeper {
  private state: McpPersistedState;

  constructor(private readonly store: McpStore) {
    const loaded = store.load();
    this.state = loaded?.version === 1 ? { ...EMPTY, ...loaded } : structuredClone(EMPTY);
  }

  public get current(): Readonly<McpPersistedState> {
    return this.state;
  }

  public change(mutate: (state: McpPersistedState) => void): void {
    mutate(this.state);
    this.store.save(this.state);
  }
}
