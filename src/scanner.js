import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFile } from 'music-metadata';

export const AUDIO_EXT = new Map([
  ['.mp3', 'audio/mpeg'], ['.flac', 'audio/flac'], ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'], ['.ogg', 'audio/ogg'], ['.oga', 'audio/ogg'],
  ['.opus', 'audio/ogg'], ['.wav', 'audio/wav'], ['.aiff', 'audio/aiff'],
  ['.aif', 'audio/aiff'], ['.wma', 'audio/x-ms-wma'],
]);
const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart'];
const COVER_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

export const UNKNOWN_ARTIST = 'Unbekannter Künstler';
export const UNKNOWN_GENRE = 'Unbekannt';

const clean = (v) => (typeof v === 'string' ? v.replace(/\0/g, '').trim() : '');

/** Genre-Tags vereinheitlichen: erstes Genre, ID3v1-Nummern wie "(17)" entfernen. */
export function normalizeGenre(genres) {
  const first = clean(Array.isArray(genres) ? genres[0] : genres)
    .replace(/^\(\d+\)/, '').trim();
  if (!first) return UNKNOWN_GENRE;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

async function* walk(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full);
    else if (e.isFile() && AUDIO_EXT.has(path.extname(e.name).toLowerCase())) yield full;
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
  constructor(db, { musicDir, coverDir, log = () => {} }) {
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
      getAlbum: db.prepare('SELECT id, cover, year FROM albums WHERE key = ?'),
      insAlbum: db.prepare('INSERT INTO albums (key, title, artist, year) VALUES (?, ?, ?, ?)'),
      setAlbumYear: db.prepare('UPDATE albums SET year = ? WHERE id = ? AND year IS NULL'),
      setCover: db.prepare('UPDATE albums SET cover = ? WHERE id = ?'),
      insTrack: db.prepare(`INSERT INTO tracks
        (path, mtime, size, title, artist, album_id, genre, year, track_no, disc_no, duration, mime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updTrack: db.prepare(`UPDATE tracks SET mtime = ?, size = ?, title = ?, artist = ?, album_id = ?,
        genre = ?, year = ?, track_no = ?, disc_no = ?, duration = ?, mime = ? WHERE id = ?`),
      allPaths: db.prepare('SELECT id, path FROM tracks'),
      delTrack: db.prepare('DELETE FROM tracks WHERE id = ?'),
      orphanAlbums: db.prepare('SELECT id, cover FROM albums WHERE id NOT IN (SELECT DISTINCT album_id FROM tracks)'),
      delAlbum: db.prepare('DELETE FROM albums WHERE id = ?'),
    };
  }

  /** Startet einen Scan; läuft bereits einer, wird dessen Promise zurückgegeben. */
  scan() {
    if (this.current) return this.current;
    this.current = this.#run().finally(() => { this.current = null; });
    return this.current;
  }

  async #run() {
    const s = this.status;
    Object.assign(s, { running: true, added: 0, updated: 0, removed: 0, errors: 0, scanned: 0, startedAt: new Date().toISOString() });
    const seen = new Set();
    try {
      await fs.mkdir(this.coverDir, { recursive: true });
      for await (const file of walk(this.musicDir)) {
        seen.add(file);
        s.scanned++;
        try {
          await this.#scanFile(file);
        } catch (err) {
          s.errors++;
          this.log(`Fehler bei ${file}: ${err.message}`);
        }
      }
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
    } finally {
      s.running = false;
      s.lastRun = new Date().toISOString();
    }
    this.log(`Scan fertig: ${s.scanned} Dateien, +${s.added} ~${s.updated} -${s.removed}, ${s.errors} Fehler`);
    return s;
  }

  async #scanFile(file) {
    const st = await fs.stat(file);
    const existing = this.q.getTrack.get(file);
    if (existing && existing.mtime === st.mtimeMs && existing.size === st.size) return;

    const meta = await parseFile(file, { duration: false });
    const c = meta.common;
    const dir = path.dirname(file);
    const ext = path.extname(file);

    const title = clean(c.title) || path.basename(file, ext);
    const artist = clean(c.artist) || clean(c.albumArtist) || UNKNOWN_ARTIST;
    const albumArtist = clean(c.albumArtist) || artist;
    const albumTitle = clean(c.album) || path.basename(dir);
    const genre = normalizeGenre(c.genres);
    const year = Number.isInteger(c.year) ? c.year : null;
    const albumKey = `${albumArtist.toLowerCase()}\u0000${albumTitle.toLowerCase()}`;

    let album = this.q.getAlbum.get(albumKey);
    if (!album) {
      const r = this.q.insAlbum.run(albumKey, albumTitle, albumArtist, year);
      album = { id: Number(r.lastInsertRowid), cover: null };
    } else if (year) {
      this.q.setAlbumYear.run(year, album.id);
    }
    if (!album.cover) {
      const cover = await this.#saveCover(album.id, c.picture, dir);
      if (cover) this.q.setCover.run(cover, album.id);
    }

    const values = [
      title, artist, album.id, genre, year,
      c.trackNumber ?? null, c.discNumber ?? null,
      meta.format.duration ?? null, AUDIO_EXT.get(ext.toLowerCase()),
    ];
    if (existing) {
      this.q.updTrack.run(st.mtimeMs, st.size, ...values, existing.id);
      this.status.updated++;
    } else {
      this.q.insTrack.run(file, st.mtimeMs, st.size, ...values);
      this.status.added++;
    }
  }

  async #saveCover(albumId, pictures, dir) {
    let data;
    let ext;
    const pic = pictures?.find((p) => /front/i.test(p.type ?? '')) ?? pictures?.[0];
    if (pic?.data?.length) {
      data = Buffer.from(pic.data);
      ext = /png/i.test(pic.format) ? '.png' : /webp/i.test(pic.format) ? '.webp' : '.jpg';
    } else {
      const f = await findFolderCover(dir);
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
