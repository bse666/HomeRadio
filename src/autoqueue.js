// Offline auto queue in the spirit of mpd-sima: when the queue runs low, pick tracks
// that fit the last played one, using only the local library (genre, artist, decade)
// and the play history. See PLAN.md for the options and their mpd-sima counterparts.
// With audio analysis (src/analyzer.js) it also prefers tracks that follow the previous one
// smoothly (tempo, key, energy at the seam), see src/transitions.js.
import { transitionFit, TRANSITION_WEIGHT } from './transitions.js';

export const AUTO_DEFAULTS = {
  mode: 'track',          // off | track | album | top | genre
  queueLength: 2,         // refill when fewer upcoming items than this (sima: queue_length)
  tracksToAdd: 3,         // tracks per refill in track/top/genre mode (sima: track_to_add)
  historyHours: 8,        // do not repeat a track within this time (sima: history_duration)
  artistGap: 5,           // no artist again within the last N tracks
  genres: [],             // only pick from these genres, empty = all (sima: genre filter)
  blockedArtists: [],     // never pick these artists
  singleAlbum: true,      // album mode: skip compilations/various artists (sima: single_album)
  transitions: 'normal',  // off | normal | mix: how much smooth transitions count against similarity
};

const VARIOUS = /^(various( artists)?|va|diverse( interpreten)?|compilation|sampler)$/i;

export function normalizeAutoSettings(input = {}) {
  const s = { ...AUTO_DEFAULTS, ...input };
  const int = (v, min, max, d) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : d);
  return {
    mode: ['off', 'track', 'album', 'top', 'genre'].includes(s.mode) ? s.mode : AUTO_DEFAULTS.mode,
    queueLength: int(s.queueLength, 1, 20, AUTO_DEFAULTS.queueLength),
    tracksToAdd: int(s.tracksToAdd, 1, 20, AUTO_DEFAULTS.tracksToAdd),
    historyHours: int(s.historyHours, 0, 24 * 30, AUTO_DEFAULTS.historyHours),
    artistGap: int(s.artistGap, 0, 50, AUTO_DEFAULTS.artistGap),
    genres: Array.isArray(s.genres) ? s.genres.map(String).filter(Boolean) : [],
    blockedArtists: Array.isArray(s.blockedArtists) ? s.blockedArtists.map(String).filter(Boolean) : [],
    singleAlbum: s.singleAlbum !== false,
    transitions: s.transitions in TRANSITION_WEIGHT ? s.transitions : AUTO_DEFAULTS.transitions,
  };
}

const shuffle = (arr, rnd) => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

export class AutoQueue {
  constructor(db, { now = () => Date.now(), random = Math.random } = {}) {
    this.db = db;
    this.now = now;
    this.random = random;
  }

  /**
   * Suggests track ids to append.
   * @param {object} settings normalized auto settings
   * @param {number|null} seedId the last track in the queue (or last played)
   * @param {number[]} recentIds recently played/queued track ids, newest last
   */
  suggest(settings, seedId, recentIds = []) {
    if (settings.mode === 'off') return [];
    const seed = seedId ? this.db.prepare(`SELECT t.id, t.artist, t.genre, t.year, a.artist AS albumArtist
      FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.id = ?`).get(seedId) : null;

    const since = this.now() - settings.historyHours * 3600_000;
    const blockedTracks = new Set([
      ...recentIds,
      ...this.db.prepare('SELECT track_id FROM history WHERE played_at >= ?').all(since).map((r) => r.track_id),
    ]);
    const recentArtists = new Set();
    if (settings.artistGap > 0 && recentIds.length) {
      const ids = recentIds.slice(-settings.artistGap);
      const rows = this.db.prepare(`SELECT artist FROM tracks WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
      rows.forEach((r) => recentArtists.add(r.artist.toLowerCase()));
    }
    const blockedArtists = new Set(settings.blockedArtists.map((a) => a.toLowerCase()));
    const genreOk = (g) => !settings.genres.length || settings.genres.some((x) => x.toLowerCase() === g.toLowerCase());

    const all = this.db.prepare(`SELECT t.id, t.artist, t.genre, t.year, t.album_id AS albumId, a.artist AS albumArtist,
        t.disc_no AS discNo, t.track_no AS trackNo,
        COALESCE(t.tag_bpm, an.bpm) AS bpm, t.tag_key AS key, an.intro_db AS introDb, an.outro_db AS outroDb
      FROM tracks t JOIN albums a ON a.id = t.album_id LEFT JOIN analysis an ON an.track_id = t.id`).all()
      .filter((t) => genreOk(t.genre) && !blockedArtists.has(t.artist.toLowerCase()));

    const seedFeatures = seed ? this.db.prepare(`SELECT COALESCE(t.tag_bpm, an.bpm) AS bpm, t.tag_key AS key,
      an.intro_db AS introDb, an.outro_db AS outroDb FROM tracks t LEFT JOIN analysis an ON an.track_id = t.id
      WHERE t.id = ?`).get(seed.id) : null;
    const weight = TRANSITION_WEIGHT[settings.transitions] ?? 0;

    const fresh = (t) => !blockedTracks.has(t.id);
    const artistFresh = (t) => !recentArtists.has(t.artist.toLowerCase());

    // Similarity score of a candidate to the seed: same genre counts most, then same decade.
    const score = (t) => {
      if (!seed) return 1;
      let s = 0;
      if (t.genre.toLowerCase() === seed.genre.toLowerCase()) s += 3;
      if (t.year && seed.year && Math.floor(t.year / 10) === Math.floor(seed.year / 10)) s += 1;
      if (t.artist.toLowerCase() === seed.artist.toLowerCase()) s -= 1; // prefer other artists, like sima
      return s;
    };
    // Final rank 0..1: similarity, blended with how well the track follows the seed when known.
    const rank = (t) => {
      const sim = Math.max(0, Math.min(1, (score(t) + 1) / 5));
      const fit = weight && seedFeatures ? transitionFit(seedFeatures, t) : null;
      return fit == null ? sim : (1 - weight) * sim + weight * fit;
    };

    if (settings.mode === 'album') return this.#album(all, rank, fresh, recentArtists, settings);

    let pool = all.filter(fresh);
    if (settings.mode === 'genre' && seed) pool = pool.filter((t) => t.genre.toLowerCase() === seed.genre.toLowerCase());
    if (!pool.length) pool = all.filter((t) => !recentIds.includes(t.id)); // everything was played lately: relax
    if (!pool.length) return [];

    if (settings.mode === 'top') {
      const counts = new Map(this.db.prepare('SELECT track_id, COUNT(*) AS n FROM history GROUP BY track_id').all()
        .map((r) => [r.track_id, r.n]));
      pool = pool.filter((t) => counts.has(t.id));
      if (!pool.length) return this.suggest({ ...settings, mode: 'track' }, seedId, recentIds);
      pool = shuffle(pool, this.random).sort((a, b) => rank(b) - rank(a) || counts.get(b.id) - counts.get(a.id));
    } else {
      pool = shuffle(pool, this.random).sort((a, b) => rank(b) - rank(a));
    }

    // Take the best tracks, at most one per artist and skipping recently heard artists when possible.
    const picked = [];
    const usedArtists = new Set();
    for (const strict of [true, false]) {
      for (const t of pool) {
        if (picked.length >= settings.tracksToAdd) break;
        if (picked.includes(t.id)) continue;
        const a = t.artist.toLowerCase();
        if (strict && (usedArtists.has(a) || !artistFresh(t))) continue;
        picked.push(t.id);
        usedArtists.add(a);
      }
    }
    return picked;
  }

  #album(all, rank, fresh, recentArtists, settings) {
    const albums = new Map();
    const order = (t) => (t.discNo ?? 0) * 1000 + (t.trackNo ?? 999);
    for (const t of all) {
      if (settings.singleAlbum && VARIOUS.test(t.albumArtist)) continue;
      const a = albums.get(t.albumId) ?? { id: t.albumId, artist: t.albumArtist, first: t, fresh: true };
      if (order(t) < order(a.first)) a.first = t;
      if (!fresh(t)) a.fresh = false;
      albums.set(t.albumId, a);
    }
    // the album's opening track decides how well it follows
    for (const a of albums.values()) a.score = rank(a.first);
    let candidates = [...albums.values()].filter((a) => a.fresh && !recentArtists.has(a.artist.toLowerCase()));
    if (!candidates.length) candidates = [...albums.values()].filter((a) => a.fresh);
    if (!candidates.length) return [];
    const best = Math.max(...candidates.map((a) => a.score));
    const top = candidates.filter((a) => a.score === best);
    const album = top[Math.floor(this.random() * top.length)];
    return this.db.prepare('SELECT id FROM tracks WHERE album_id = ? ORDER BY disc_no, track_no, title')
      .all(album.id).map((r) => r.id);
  }
}
