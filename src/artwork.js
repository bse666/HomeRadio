// Cover art for what an internet radio station is playing. The station only sends a text such as
// "Artist - Title" (ICY StreamTitle); we look for a matching cover, first in the own library, then
// (optional) online at the iTunes Search API and MusicBrainz/Cover Art Archive. Only artist and
// title leave the server. Found images are kept in <data>/artwork, misses are remembered for a while.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HOUR = 3600_000;
const MISS_TTL = 7 * 24 * HOUR; // nothing found: ask again after a week
const ERROR_TTL = HOUR;         // a service was down: ask again after an hour
const MAX_IMAGE = 3 * 1024 * 1024;
const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** "Artist - Title" → { artist, title }, else null (station slogans, ads and the like). */
export function parseStreamTitle(text) {
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const artist = m[1].trim();
  const title = m[2].trim();
  return artist && title ? { artist, title } : null;
}

/** Lower case, no accents, no "(feat. …)", "[Radio Edit]" or punctuation: for search terms and comparisons. */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[([].*?[)\]]/g, ' ')
    .replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** True when two names are the same after normalizing, or one contains the other as whole words. */
export function sameName(a, b) {
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return false;
  return x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `);
}

export class RadioArtwork {
  /**
   * @param db        node:sqlite database (tables tracks, albums, radio_artwork)
   * @param dir       folder for downloaded images
   * @param online    false = only the own library, nothing leaves the server
   */
  constructor(db, { dir, online = true, userAgent = 'HomeRadio', fetchImpl = (...a) => globalThis.fetch(...a), now = () => Date.now(), log = () => {} } = {}) {
    Object.assign(this, { db, dir, online, userAgent, fetch: fetchImpl, now, log });
    this.pending = new Map(); // key → promise, so one title is looked up once
    this.chain = Promise.resolve(); // online lookups one after another (MusicBrainz allows 1 request/s)
  }

  /** Cover URL for a stream title, or null. Never throws. */
  async find(streamTitle) {
    const parsed = parseStreamTitle(streamTitle);
    if (!parsed) return null;
    try {
      const local = this.#fromLibrary(parsed);
      if (local) return local;
    } catch (e) {
      this.log(`library lookup failed: ${e.message}`);
    }
    if (!this.online || !this.dir) return null;
    const key = `${normalize(parsed.artist)}\t${normalize(parsed.title)}`;
    if (!this.pending.has(key)) {
      const p = this.#cachedOrOnline(key, parsed).finally(() => this.pending.delete(key));
      this.pending.set(key, p);
    }
    return this.pending.get(key);
  }

  /** Path of a downloaded image for /api/artwork/<file>, or null. */
  file(name) {
    if (!this.dir || !/^[0-9a-f]{40}\.(jpg|png|webp)$/.test(name)) return null;
    const file = path.join(this.dir, name);
    return fs.existsSync(file) ? file : null;
  }

  #fromLibrary({ artist, title }) {
    const rows = this.db.prepare(`SELECT a.id, t.artist, a.artist AS albumArtist FROM tracks t JOIN albums a ON a.id = t.album_id
      WHERE a.cover IS NOT NULL AND t.title = ? COLLATE NOCASE LIMIT 20`).all(title);
    const hit = rows.find((r) => sameName(r.artist, artist) || sameName(r.albumArtist, artist));
    return hit ? `/api/albums/${hit.id}/cover` : null;
  }

  async #cachedOrOnline(key, parsed) {
    const row = this.db.prepare('SELECT file, expires_at AS expiresAt FROM radio_artwork WHERE key = ?').get(key);
    if (row?.file && this.file(row.file)) return `/api/artwork/${row.file}`;
    if (row && !row.file && row.expiresAt > this.now()) return null;
    const run = this.chain.then(() => this.#lookup(key, parsed));
    this.chain = run.catch(() => {});
    return run;
  }

  async #lookup(key, parsed) {
    let failed = false;
    for (const source of [() => this.#itunes(parsed), () => this.#musicBrainz(parsed)]) {
      try {
        const url = await source();
        if (!url) continue;
        const file = await this.#download(key, url);
        if (file) {
          this.#remember(key, file, null);
          return `/api/artwork/${file}`;
        }
      } catch (e) {
        failed = true;
        this.log(`cover lookup for "${parsed.artist} - ${parsed.title}" failed: ${e.message}`);
      }
    }
    this.#remember(key, null, this.now() + (failed ? ERROR_TTL : MISS_TTL));
    return null;
  }

  #remember(key, file, expiresAt) {
    this.db.prepare(`INSERT INTO radio_artwork (key, file, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET file = excluded.file, expires_at = excluded.expires_at`).run(key, file, expiresAt);
  }

  async #json(url, headers = {}) {
    const res = await this.fetch(url, { headers: { 'User-Agent': this.userAgent, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return res.json();
  }

  /** iTunes Search API: good, large covers for most pop music. */
  async #itunes({ artist, title }) {
    const term = `${normalize(artist)} ${normalize(title)}`;
    const params = new URLSearchParams({ term, media: 'music', entity: 'song', limit: '10' });
    const data = await this.#json(`https://itunes.apple.com/search?${params}`);
    const hit = (data.results ?? []).find((r) => r.artworkUrl100 && sameName(r.artistName, artist) && sameName(r.trackName, title));
    return hit ? hit.artworkUrl100.replace(/\/\d+x\d+(bb)?\.(jpg|png)$/, '/600x600bb.jpg') : null;
  }

  /** MusicBrainz recording search, then the front cover of one of its releases from the Cover Art Archive. */
  async #musicBrainz({ artist, title }) {
    const q = (s) => `"${normalize(s).replace(/"/g, '')}"`;
    const params = new URLSearchParams({ query: `artist:${q(artist)} AND recording:${q(title)}`, fmt: 'json', limit: '5' });
    const data = await this.#json(`https://musicbrainz.org/ws/2/recording?${params}`);
    const releases = [];
    for (const r of data.recordings ?? []) {
      if ((r.score ?? 0) < 90 || !sameName(r.title, title)) continue;
      const credit = (r['artist-credit'] ?? []).map((c) => `${c.name ?? c.artist?.name ?? ''}${c.joinphrase ?? ''}`).join('');
      if (!sameName(credit, artist)) continue;
      for (const rel of r.releases ?? []) if (rel.id && !releases.includes(rel.id)) releases.push(rel.id);
    }
    for (const id of releases.slice(0, 3)) {
      const res = await this.fetch(`https://coverartarchive.org/release/${id}/front-500`, {
        method: 'HEAD', headers: { 'User-Agent': this.userAgent }, signal: AbortSignal.timeout(8000),
      });
      if (res.ok) return `https://coverartarchive.org/release/${id}/front-500`;
    }
    return null;
  }

  /** Downloads an image into dir, named by the hash of the key. Returns the file name or null. */
  async #download(key, url) {
    const res = await this.fetch(url, { headers: { 'User-Agent': this.userAgent }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} for the image`);
    const ext = IMAGE_TYPES[String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()];
    if (!ext) return null;
    const body = Buffer.from(await res.arrayBuffer());
    if (!body.length || body.length > MAX_IMAGE) return null;
    const name = `${crypto.createHash('sha1').update(key).digest('hex')}.${ext}`;
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = path.join(this.dir, `.${name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, path.join(this.dir, name));
    return name;
  }
}
