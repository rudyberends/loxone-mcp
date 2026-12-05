/** Lower case, without accents, punctuation as single spaces: "Plafondlamp – Woonkamer" → "plafondlamp woonkamer". */
export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The words of a text, normalized. */
export function words(text: string): string[] {
  const n = normalize(text);
  return n ? n.split(' ') : [];
}

/** Levenshtein distance, stopping early once it exceeds `limit`. */
export function editDistance(a: string, b: string, limit = Infinity): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * How well a query word matches a word of a name (0 = not, 1 = exactly): exact, a prefix, a part
 * of a compound ("lamp" in "plafondlamp"), or a typo (one edit per five letters).
 */
export function wordScore(query: string, word: string): number {
  if (query === word) return 1;
  if (query.length >= 2 && word.startsWith(query)) return 0.85;
  if (query.length >= 3 && word.includes(query)) return 0.7;
  if (query.length >= 4) {
    const allowed = Math.max(1, Math.floor(query.length / 5));
    const d = editDistance(query, word.slice(0, query.length + allowed), allowed);
    if (d <= allowed) return 0.6 - 0.1 * d;
  }
  return 0;
}

/** How well all query words match a name's words (0..1): each query word scores its best word. */
export function phraseScore(queryWords: readonly string[], nameWords: readonly string[]): number {
  if (queryWords.length === 0) return 0;
  let total = 0;
  for (const q of queryWords) {
    let best = 0;
    for (const w of nameWords) best = Math.max(best, wordScore(q, w));
    if (best === 0) return 0;
    total += best;
  }
  return total / queryWords.length;
}
