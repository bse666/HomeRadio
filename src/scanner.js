import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { parseFile, parseStream } from 'music-metadata';
import { fsPath, isRawPath, shownPath, storePath } from './paths.js';

export const AUDIO_EXT = new Map([
  ['.mp3', 'audio/mpeg'], ['.flac', 'audio/flac'], ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'], ['.ogg', 'audio/ogg'], ['.oga', 'audio/ogg'],
  ['.opus', 'audio/ogg'], ['.wav', 'audio/wav'], ['.aiff', 'audio/aiff'],
  ['.aif', 'audio/aiff'], ['.wma', 'audio/x-ms-wma'],
]);
// Bump when the way tags are read changes, so the next scan re-reads every file once.
const SCAN_VERSION = 3;
const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart'];
const COVER_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

export const UNKNOWN_ARTIST = 'Unknown Artist';
export const UNKNOWN_GENRE = 'Unknown Genre';

// Windows-1252 characters in 0x80..0x9f (the rest of 0x00..0xff is the same as Latin-1)
const CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

/** Bytes of text as Windows-1252 / Latin-1, or null when it has other characters. */
function cp1252Bytes(text) {
  const out = Buffer.alloc(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const hi = CP1252.indexOf(text[i]);
    if (c < 0x80 || (c >= 0xa0 && c <= 0xff)) out[i] = c;
    else if (hi >= 0) out[i] = 0x80 + hi;
    else return null;
  }
  return out;
}

/**
 * Tag text without NULs; repairs the common mix-up where UTF-8 bytes were read as Latin-1 or
 * Windows-1252 ("MÃ¼ller" becomes "Müller"). Text that does not turn into clean UTF-8 stays as it is.
 */
export function clean(v) {
  if (typeof v !== 'string') return '';
  let s = v.replace(/\0/g, '').trim();
  if (/[Â-ô]./.test(s)) {
    const bytes = cp1252Bytes(s);
    const fixed = bytes?.toString('utf8');
    if (fixed && !fixed.includes('�') && fixed !== s) s = fixed;
  }
  return s;
}

/** Normalizes genre tags: first genre only, strips ID3v1 numbers such as "(17)". */
export function normalizeGenre(genres) {
  const first = clean(Array.isArray(genres) ? genres[0] : genres)
    .replace(/^\(\d+\)/, '').trim();
  if (!first) return UNKNOWN_GENRE;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/**
 * Audio files below dir as stored paths (see paths.js). Names are read as bytes, so files and
 * folders whose names are not valid UTF-8 (e.g. Latin-1) are found and stay playable.
 */
async function* walk(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true, encoding: 'buffer' });
  } catch {
    return;
  }
  const base = typeof dir === 'string' ? Buffer.from(dir) : dir;
  for (const e of entries) {
    const raw = e.name;
    if (raw[0] === 0x2e) continue; // hidden
    const full = Buffer.concat([base, Buffer.from(path.sep), raw]);
    if (e.isDirectory()) yield* walk(full);
    else if (e.isFile() && AUDIO_EXT.has(path.extname(raw.toString('latin1')).toLowerCase())) yield storePath(full);
  }
}

async function findFolderCover(dir) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  for (const base of COVER_NAMES) {
    for (const n of names) {
      const ext = path.extname(n).toLowerCase();
      if (COVER_EXT.includes(ext) && path.basename(n, path.extname(n)).toLowerCase() === base) {
        return path.join(dir, n);
      }
    }
  }
  return null;
}

export class Scanner {
  constructor(db, { musicDir, coverDir, folderGenre = true, log = () => {} }) {
    this.folderGenre = folderGenre;
    this.db = db;
    this.musicDir = musicDir;
    this.coverDir = coverDir;
    this.log = log;
    this.status = { running: false, lastRun: null, added: 0, updated: 0, removed: 0, errors: 0, scanned: 0 };
    this.prepare();
  }

  prepare() {
    const db = this.db;
    this.q = {
      getTrack: db.prepare('SELECT id, mtime, size FROM tracks WHERE path = ?'),
      getError: db.prepare('SELECT mtime, size, error FROM scan_errors WHERE path = ?'),
      setError: db.prepare(`INSERT INTO scan_errors (path, mtime, size, error) VALUES (?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, error = excluded.error`),
      delError: db.prepare('DELETE FROM scan_errors WHERE path = ?'),
      allErrors: db.prepare('SELECT path FROM scan_errors'),
      getAlbum: db.prepare('SELECT id, cover, year FROM albums WHERE key = ?'),
      insAlbum: db.prepare('INSERT INTO albums (key, title, artist, year) VALUES (?, ?, ?, ?)'),
      setAlbumYear: db.prepare('UPDATE albums SET year = ? WHERE id = ? AND year IS NULL'),
      setCover: db.prepare('UPDATE albums SET cover = ? WHERE id = ?'),
      insTrack: db.prepare(`INSERT INTO tracks
        (path, mtime, size, title, artist, album_id, genre, year, track_no, disc_no, duration, mime, tag_bpm, tag_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updTrack: db.prepare(`UPDATE tracks SET mtime = ?, size = ?, title = ?, artist = ?, album_id = ?,
        genre = ?, year = ?, track_no = ?, disc_no = ?, duration = ?, mime = ?, tag_bpm = ?, tag_key = ? WHERE id = ?`),
      allPaths: db.prepare('SELECT id, path FROM tracks'),
      delTrack: db.prepare('DELETE FROM tracks WHERE id = ?'),
      orphanAlbums: db.prepare('SELECT id, cover FROM albums WHERE id NOT IN (SELECT DISTINCT album_id FROM tracks)'),
      delAlbum: db.prepare('DELETE FROM albums WHERE id = ?'),
    };
  }

  /** Starts a scan; if one is already running, returns its promise. */
  scan() {
    if (this.current) return this.current;
    this.current = this.#run().finally(() => { this.current = null; });
    return this.current;
  }

  async #run() {
    const s = this.status;
    Object.assign(s, { running: true, added: 0, updated: 0, removed: 0, errors: 0, skipped: 0, scanned: 0, startedAt: new Date().toISOString() });
    const seen = new Set();
    // Re-read all files once if the reader or the folder-genre setting changed since the last scan.
    const stamp = JSON.stringify({ version: SCAN_VERSION, folderGenre: this.folderGenre });
    const last = this.db.prepare("SELECT value FROM kv WHERE key = 'scan'").get()?.value;
    this.force = last !== stamp;
    try {
      await fs.mkdir(this.coverDir, { recursive: true });
      for await (const file of walk(this.musicDir)) {
        seen.add(file);
        s.scanned++;
        let st = null;
        try {
          st = await fs.stat(fsPath(file));
          await this.#scanFile(file, st);
        } catch (err) {
          this.#failed(file, st, err.message);
        }
      }
      for (const row of this.q.allErrors.all()) if (!seen.has(row.path)) this.q.delError.run(row.path);
      for (const row of this.q.allPaths.all()) {
        if (!seen.has(row.path)) {
          this.q.delTrack.run(row.id);
          s.removed++;
        }
      }
      for (const a of this.q.orphanAlbums.all()) {
        this.q.delAlbum.run(a.id);
        if (a.cover) await fs.rm(path.join(this.coverDir, a.cover), { force: true });
      }
      this.db.prepare("INSERT INTO kv (key, value) VALUES ('scan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(stamp);
    } finally {
      s.running = false;
      s.lastRun = new Date().toISOString();
    }
    this.log(`Scan finished: ${s.scanned} files, +${s.added} ~${s.updated} -${s.removed}, ${s.errors} new errors, ${s.skipped} unreadable skipped`);
    return s;
  }

  /** Remembers a file that could not be read; logs it only when it is new or changed. */
  #failed(file, st, message) {
    const known = this.q.getError.get(file);
    const same = known && known.mtime === (st?.mtimeMs ?? null) && known.size === (st?.size ?? null);
    if (same) { this.status.skipped++; return; }
    this.status.errors++;
    this.q.setError.run(file, st?.mtimeMs ?? null, st?.size ?? null, String(message).slice(0, 300));
    this.log(`Skipping ${shownPath(file)}: ${message}`);
  }

  async #scanFile(file, st) {
    const existing = this.q.getTrack.get(file);
    if (!this.force && existing && existing.mtime === st.mtimeMs && existing.size === st.size) return;
    // a file that failed before is only read again once it changed
    const failed = this.q.getError.get(file);
    if (failed && !this.force && failed.mtime === st.mtimeMs && failed.size === st.size) {
      this.status.skipped++;
      return;
    }

    const shown = shownPath(file);
    const ext = path.extname(shown);
    const meta = isRawPath(file)
      ? await parseStream(createReadStream(fsPath(file)), { path: shown, size: st.size, mimeType: AUDIO_EXT.get(ext.toLowerCase()) }, { duration: false })
      : await parseFile(file, { duration: false });
    if (failed) this.q.delError.run(file);
    const c = meta.common;
    // the folder (for album name and cover); a folder name that is not UTF-8 is shown as Latin-1
    const dir = path.dirname(shown);
    const bytes = isRawPath(file) ? fsPath(file) : Buffer.from(file);
    const dirReadable = !isRawPath(storePath(bytes.subarray(0, bytes.lastIndexOf(path.sep))));

    const title = clean(c.title) || path.basename(shown, ext);
    const artist = clean(c.artist) || clean(c.albumArtist) || UNKNOWN_ARTIST;
    const albumArtist = clean(c.albumArtist) || artist;
    const albumTitle = clean(c.album) || path.basename(dir);
    let genre = normalizeGenre(c.genres);
    if (genre === UNKNOWN_GENRE && this.folderGenre) genre = this.#genreFromFolder(file) ?? genre;
    const year = Number.isInteger(c.year) ? c.year : null;
    const albumKey = `${albumArtist.toLowerCase()}\u001f${albumTitle.toLowerCase()}`;

    let album = this.q.getAlbum.get(albumKey);
    if (!album) {
      const r = this.q.insAlbum.run(albumKey, albumTitle, albumArtist, year);
      album = { id: Number(r.lastInsertRowid), cover: null };
    } else if (year) {
      this.q.setAlbumYear.run(year, album.id);
    }
    if (!album.cover) {
      const cover = await this.#saveCover(album.id, c.picture, dirReadable ? dir : null);
      if (cover) this.q.setCover.run(cover, album.id);
    }

    const values = [
      title, artist, album.id, genre, year,
      c.trackNumber ?? null, c.discNumber ?? null,
      meta.format.duration ?? null, AUDIO_EXT.get(ext.toLowerCase()),
      Number(c.bpm) > 0 ? Number(c.bpm) : null, clean(c.key) || null,
    ];
    if (existing) {
      this.q.updTrack.run(st.mtimeMs, st.size, ...values, existing.id);
      this.status.updated++;
    } else {
      this.q.insTrack.run(file, st.mtimeMs, st.size, ...values);
      this.status.added++;
    }
  }

  /** Fallback for files without a genre tag: the top-level folder below the music folder (Rock/Band/Album/01.mp3 → Rock). */
  #genreFromFolder(file) {
    const parts = path.relative(this.musicDir, shownPath(file)).split(path.sep);
    return parts.length >= 2 && parts[0] && parts[0] !== '..' ? normalizeGenre([parts[0]]) : null;
  }

  async #saveCover(albumId, pictures, dir) {
    let data;
    let ext;
    const pic = pictures?.find((p) => /front/i.test(p.type ?? '')) ?? pictures?.[0];
    if (pic?.data?.length) {
      data = Buffer.from(pic.data);
      ext = /png/i.test(pic.format) ? '.png' : /webp/i.test(pic.format) ? '.webp' : '.jpg';
    } else {
      const f = dir ? await findFolderCover(dir) : null;
      if (!f) return null;
      data = await fs.readFile(f);
      ext = path.extname(f).toLowerCase().replace('.jpeg', '.jpg');
    }
    const hash = crypto.createHash('sha1').update(data).digest('hex').slice(0, 10);
    const name = `${albumId}-${hash}${ext}`;
    await fs.writeFile(path.join(this.coverDir, name), data);
    return name;
  }
}
