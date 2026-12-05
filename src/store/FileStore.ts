import fs from 'node:fs';
import path from 'node:path';
import type { McpPersistedState, McpStore } from '../McpHost';

/** Keeps the state in one JSON file, readable by its owner only (it holds Loxone tokens). */
export class FileStore implements McpStore {
  constructor(private readonly file: string) {}

  public load(): McpPersistedState | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as McpPersistedState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  public save(state: McpPersistedState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
