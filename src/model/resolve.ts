import type { Control, StructureModel } from 'loxone-ts-client';
import { categoryName, roomName } from './place';
import { reference } from './present';
import { normalize, phraseScore, words } from './text';
import { kindOf, kindsOfType, type Kind } from './vocabulary';

/** A control found for a query, with how well it matched (0..1). */
export interface Match {
  control: Control;
  score: number;
}

/** The outcome of resolving a name to one control. */
export type Resolution =
  | { found: Control }
  | { ambiguous: Match[] }
  | { missing: string; suggestions: Match[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{16}$/i;

/** Every control of the home, sub-controls (a lighting controller's lights) included. */
export function allControls(structure: StructureModel): Control[] {
  return [...structure.controls.values()];
}

function roomOf(c: Control): string {
  return roomName(c) ?? '';
}

/**
 * Finds controls by what a person would call them. A query can be:
 * - an id (`uuidAction`),
 * - `Name [Room]` (what `reference` gives, so the model can name back what it was shown),
 * - free words in any order: name words, room words, a kind ("licht", "rolluik", "Heizung").
 * Words that name a room or a kind narrow the search; the rest must match the control's name.
 */
export class Resolver {
  private readonly controls: Control[];

  constructor(private readonly structure: StructureModel) {
    this.controls = allControls(structure);
  }

  /** Controls matching a query (best first), optionally within a room and/or kind. */
  public search(query: string | undefined, options: { room?: string; kind?: string; limit?: number } = {}): Match[] {
    const limit = options.limit ?? 25;
    let pool = this.controls;

    const room = options.room ? this.room(options.room) : undefined;
    if (options.room && !room) return [];
    if (room) pool = pool.filter((c) => normalize(roomOf(c)) === room);

    const kind = options.kind ? kindOf(options.kind) : undefined;
    if (options.kind && !kind) return [];
    if (kind) pool = pool.filter((c) => inKind(c, kind));

    if (!query?.trim()) return pool.slice(0, limit).map((control) => ({ control, score: 1 }));

    const q = query.trim();
    if (UUID.test(q)) {
      const c = this.controls.find((x) => x.uuidAction.toLowerCase() === q.toLowerCase() || x.uuid.toLowerCase() === q.toLowerCase());
      return c ? [{ control: c, score: 1 }] : [];
    }

    // A reference exactly as the tools write it ("Woonkamer [Woonkamer] (light)").
    const exact = pool.filter((c) => normalize(reference(c)) === normalize(q));
    if (exact.length === 1) return [{ control: exact[0]!, score: 1.02 }];

    const bracket = /^(.*?)\s*\[(.+)\]\s*$/.exec(q);
    if (bracket) {
      const r = this.room(bracket[2]!);
      if (r) return this.search(bracket[1], { ...options, room: r, limit });
    }
    const slash = /^(.+?)\s*\/\s*(.+)$/.exec(q);
    if (slash) {
      const parent = normalize(slash[1]!);
      const name = normalize(slash[2]!);
      const sub = pool.filter((c) => c.parent && normalize(c.parent.name) === parent && normalize(c.name) === name);
      if (sub.length) return sub.slice(0, limit).map((control) => ({ control, score: 1.01 }));
    }
    if (slash && !room) {
      const r = this.room(slash[1]!);
      if (r) return this.search(slash[2], { ...options, room: r, limit });
    }

    // Words that name a room narrow to it.
    let rest = words(q);
    if (!room) {
      const r = this.roomInWords(rest);
      if (r) {
        pool = pool.filter((c) => normalize(roomOf(c)) === r.room);
        rest = r.rest;
      }
    }
    // Name words first: "lamp keuken" is the control named so, not every light in the kitchen.
    const named = rest.length ? scoreNames(pool, rest) : [];
    if (named.length || rest.length === 0) {
      if (rest.length === 0) return pool.slice(0, limit).map((control) => ({ control, score: 0.9 }));
      return named.slice(0, limit);
    }
    // No name matched: words for a kind ("rolluiken", "Heizung") narrow to that kind.
    const kindWords = rest.map((w) => kindOf(w));
    if (kind || !kindWords.some(Boolean)) return [];
    const kinds = kindWords.filter((k): k is Kind => Boolean(k));
    const narrowed = pool.filter((c) => kinds.some((k) => inKind(c, k) || nameHasKindWord(c, k)));
    const others = rest.filter((_, i) => !kindWords[i]);
    if (others.length === 0) return narrowed.slice(0, limit).map((control) => ({ control, score: 0.9 }));
    return scoreNames(narrowed, others).slice(0, limit);
  }

  /** One control for a name: exactly, or the clear winner; otherwise the candidates to choose from. */
  public resolve(query: string): Resolution {
    const matches = this.search(query, { limit: 8 });
    if (matches.length === 0) {
      const loose = this.search(words(query).slice(-1).join(' '), { limit: 5 });
      return { missing: query, suggestions: loose };
    }
    const [best, second] = matches;
    // Two exact names (no room or kind to tell them apart) are ambiguous, not "the first one".
    const exactTie = second && best!.score >= 1.01 && second.score >= best!.score;
    if (!exactTie && (!second || best!.score >= 1.01 || best!.score - second.score >= 0.15)) return { found: best!.control };
    const top = matches.filter((m) => best!.score - m.score < 0.15);
    return { ambiguous: top };
  }

  /** A room's normalized name, from any spelling of it. */
  public room(text: string): string | undefined {
    const n = normalize(text);
    const rooms = [...this.structure.rooms.values()].map((r) => normalize(r.name));
    return rooms.find((r) => r === n) ?? rooms.find((r) => r.startsWith(n) && n.length >= 3) ?? rooms.find((r) => phraseScore(words(n), r.split(' ')) >= 0.6);
  }

  /** The room named by some of the words (longest first), and the words left. */
  private roomInWords(ws: string[]): { room: string; rest: string[] } | undefined {
    const rooms = [...this.structure.rooms.values()].map((r) => normalize(r.name)).sort((a, b) => b.length - a.length);
    const text = ` ${ws.join(' ')} `;
    for (const room of rooms) {
      if (!room) continue;
      if (text.includes(` ${room} `)) {
        const rest = text.replace(` ${room} `, ' ').trim();
        return { room, rest: rest ? rest.split(' ') : [] };
      }
    }
    return undefined;
  }
}

/** Whether a control is of a kind, by its type or by a kind word in its name or category. */
export function looksLike(control: Control, kindId: string): boolean {
  const kind = kindOf(kindId);
  return kind ? inKind(control, kind) || nameHasKindWord(control, kind) : false;
}

/** Controls whose name (or, weaker, parent and category) matches the words, best first. */
function scoreNames(pool: readonly Control[], rest: readonly string[]): Match[] {
  const scored: Match[] = [];
  for (const control of pool) {
    const own = words(control.name);
    const context = control.parent ? words(control.parent.name) : [];
    const category = words(categoryName(control) ?? '');
    let score = phraseScore(rest, own);
    if (score === 0) score = 0.8 * phraseScore(rest, [...own, ...context, ...category]);
    if (score === 0) continue;
    if (normalize(control.name) === rest.join(' ')) score = 1.01;
    scored.push({ control, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.control.name.localeCompare(b.control.name));
}

function inKind(control: Control, kind: Kind): boolean {
  return kindsOfType(control.type).includes(kind);
}

/** "Lamp keuken" is a Switch named after a lamp: a kind word in its name or category counts too. */
function nameHasKindWord(control: Control, kind: Kind): boolean {
  const ws = [...words(control.name), ...words(categoryName(control) ?? '')];
  return ws.some((w) => kind.words.some((k) => w === k || (k.length >= 4 && w.includes(k))));
}

/** The candidates as the model sees them: `Name [Room] (Type)`. */
export function listMatches(matches: readonly Match[]): string {
  return matches.map((m) => `- ${reference(m.control)} (${m.control.type})`).join('\n');
}
