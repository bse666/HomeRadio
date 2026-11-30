// Typo-tolerant matching, shared by the server (library search) and the browser (filters such as
// the genre list in the DJ panel). Every word of the query has to match a word of the entry, in any
// order: exactly, as a prefix, inside a word or with a few typos. Case, accents and the German
// spellings ä/ae, ö/oe, ü/ue, ß/ss do not matter.

/** Lower case, no accents, umlauts folded (ä = ae = a), only letters and digits, single spaces. */
export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/([aou])e/g, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export const words = (text) => normalize(text).split(' ').filter(Boolean);

/** Typos allowed for a query word of this length. */
const maxTypos = (len) => (len <= 3 ? 0 : len <= 6 ? 1 : 2);

/** Damerau-Levenshtein distance (with swapped neighbours), stops early above max. */
export function distance(a, b, max = Infinity) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** How well one query word matches one word of an entry: 0 = not at all, 1 = exactly. */
export function wordScore(q, w) {
  if (w === q) return 1;
  if (w.startsWith(q)) return 0.9;
  if (q.length >= 3 && w.includes(q)) return 0.7;
  const max = maxTypos(q.length);
  if (!max) return 0;
  // a typo in a word typed in full, or in the beginning of a longer word ("beetl" for "beatles")
  const d = Math.min(distance(q, w, max), w.length > q.length ? distance(q, w.slice(0, q.length), max) : max + 1);
  return d <= max ? 0.6 - 0.1 * d : 0;
}

/** Score (0..1) of a plain text for a query; 0 = some query word has no match. */
export function matchScore(query, text) {
  const qw = words(query);
  if (!qw.length) return 1;
  const tw = words(text);
  let total = 0;
  for (const q of qw) {
    let best = 0;
    for (const w of tw) best = Math.max(best, wordScore(q, w));
    if (!best) return 0;
    total += best;
  }
  return total / qw.length;
}
