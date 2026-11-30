// Typo-tolerant library search: every word of the query has to match a word of the entry (in any
// order), exactly, as a prefix, inside a word or with a few typos. Case, accents and the German
// spellings ä/ae, ö/oe, ü/ue, ß/ss do not matter. The index lives in memory and is rebuilt when the
// library changes; scoring 50 000 tracks takes a few milliseconds.

/** Lower case, no accents, umlauts folded (ä = ae = a), only letters and digits, single spaces. */
export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/([aou])e/g, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const words = (text) => normalize(text).split(' ').filter(Boolean);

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

/**
 * Scores an entry for the query: fields are [[wordIds, weight], ...], wordScores[i][id] is how well
 * query word i matches vocabulary word id. Each query word takes its best match over all fields;
 * one query word without a match excludes the entry.
 */
export function scoreEntry(wordScores, fields) {
  let total = 0;
  for (const scores of wordScores) {
    let best = 0;
    for (const [ids, weight] of fields) {
      for (const id of ids) {
        const s = scores[id] * weight;
        if (s > best) best = s;
      }
    }
    if (!best) return 0;
    total += best;
  }
  return total / wordScores.length;
}

// how often the index checks whether the library changed (cheap aggregate queries)
const CHECK_MS = 5_000;

export class LibrarySearch {
  constructor(db, { now = () => Date.now() } = {}) {
    this.db = db;
    this.now = now;
    this.index = null;
  }

  /** Cheap check whether tracks or albums were added, removed or retagged since the last build. */
  #signature() {
    const t = this.db.prepare('SELECT COUNT(*) AS n, MAX(id) AS m, TOTAL(mtime) AS s FROM tracks').get();
    const a = this.db.prepare('SELECT COUNT(*) AS n, MAX(id) AS m FROM albums').get();
    return `${t.n}:${t.m}:${t.s}:${a.n}:${a.m}`;
  }

  /** Every distinct word is scored once per query; entries keep word ids. */
  #build() {
    const vocab = [];
    const ids = new Map();
    const encode = (text) => words(text).map((w) => {
      let id = ids.get(w);
      if (id === undefined) { id = vocab.length; vocab.push(w); ids.set(w, id); }
      return id;
    });
    const albums = this.db.prepare('SELECT id, title, artist FROM albums').all()
      .map((a) => ({ id: a.id, title: encode(a.title), artist: encode(a.artist), sortKey: normalize(a.title), name: a.artist }));
    const byId = new Map(albums.map((a) => [a.id, a]));
    const tracks = this.db.prepare('SELECT id, title, artist, album_id AS albumId FROM tracks').all().map((t) => ({
      id: t.id,
      title: encode(t.title),
      artist: encode(t.artist),
      album: byId.get(t.albumId)?.title ?? [],
      sortKey: normalize(t.title),
    }));
    const artists = new Map();
    for (const a of albums) {
      const key = normalize(a.name);
      if (key && !artists.has(key)) artists.set(key, { name: a.name, words: a.artist, sortKey: key });
    }
    return { vocab, tracks, albums, artists: [...artists.values()] };
  }

  #current() {
    const stamp = this.now();
    if (this.index && stamp - this.index.checkedAt < CHECK_MS) return this.index;
    const sig = this.#signature();
    if (!this.index || this.index.sig !== sig) this.index = { ...this.#build(), sig };
    this.index.checkedAt = stamp;
    return this.index;
  }

  /** Forget the index, e.g. after a scan. */
  invalidate() { this.index = null; }

  static #rank(entries, wordScores, fieldsOf, limit) {
    if (!limit) return [];
    const hits = [];
    for (const e of entries) {
      const score = scoreEntry(wordScores, fieldsOf(e));
      if (score) hits.push({ e, score });
    }
    hits.sort((x, y) => y.score - x.score || x.e.sortKey.localeCompare(y.e.sortKey));
    return hits.slice(0, limit).map((h) => h.e);
  }

  /** Best matches: { artists: [name], albums: [id], tracks: [id] }, best first. */
  search(query, { artists = 20, albums = 30, tracks = 50 } = {}) {
    const qw = [...new Set(words(query))];
    if (!qw.length) return { artists: [], albums: [], tracks: [] };
    const idx = this.#current();
    // typing repeats earlier words: keep their scores for the current index
    idx.cache ??= new Map();
    const wordScores = qw.map((q) => {
      let scores = idx.cache.get(q);
      if (!scores) {
        scores = Float32Array.from(idx.vocab, (w) => wordScore(q, w));
        if (idx.cache.size >= 64) idx.cache.delete(idx.cache.keys().next().value);
        idx.cache.set(q, scores);
      }
      return scores;
    });
    return {
      artists: LibrarySearch.#rank(idx.artists, wordScores, (a) => [[a.words, 1]], artists).map((a) => a.name),
      albums: LibrarySearch.#rank(idx.albums, wordScores, (a) => [[a.title, 1], [a.artist, 0.9]], albums).map((a) => a.id),
      tracks: LibrarySearch.#rank(idx.tracks, wordScores, (t) => [[t.title, 1], [t.artist, 0.9], [t.album, 0.8]], tracks).map((t) => t.id),
    };
  }
}
