// Seek-exact copies of tracks for channels. Browsers jump imprecisely in VBR MP3 files and still report
// the position that was asked for, so devices on one channel would be up to 0.3 s apart. The same MP3
// frames in an MP4 container (no re-encoding) have an exact index. Formats that are exact already are
// served as they are. Files are made on demand and the oldest are removed when the cache is full.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseFile } from 'music-metadata';
import { ffmpegInput, fsPath } from './paths.js';

const EXACT = new Set(['audio/flac', 'audio/mp4', 'audio/ogg', 'audio/wav']);
const COPY = new Set(['audio/mpeg', 'audio/aac']); // can move into MP4 without re-encoding
const KEEP_MS = 10 * 60_000; // never remove files that were used a moment ago

export function runFfmpeg({ ffmpeg = 'ffmpeg', file, out, args }) {
  return new Promise((resolve, reject) => {
    const input = ffmpegInput(file);
    const child = spawn(ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-i', input.arg, '-map', '0:a:0', '-map_metadata', '-1',
      ...args, '-movflags', '+faststart', '-f', 'mp4', out], { stdio: [input.stream ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => { err = (err + c).slice(-500); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg: ${err.trim() || `exit code ${code}`}`))));
    if (input.stream) {
      child.stdin.on('error', () => {});
      const src = input.stream();
      src.on('error', () => child.kill());
      src.pipe(child.stdin);
    }
  });
}

export class MediaCache {
  constructor(db, { dir, maxBytes = 2048 * 1024 * 1024, ffmpeg = 'ffmpeg', run = runFfmpeg, log = () => {}, onDuration = () => {} } = {}) {
    Object.assign(this, { db, dir, maxBytes, ffmpeg, run, log, onDuration });
    this.jobs = new Map(); // output name → running job
  }

  #track(id) {
    return this.db.prepare('SELECT id, path, mime, mtime, size FROM tracks WHERE id = ?').get(Number(id));
  }

  /**
   * File to serve for a track: { path, type }, or null for an unknown track.
   * format 'aac' is the fallback for browsers that cannot play MP3 inside MP4.
   */
  async get(id, format = '') {
    const track = this.#track(id);
    if (!track) return null;
    const original = { path: fsPath(track.path), type: track.mime || 'application/octet-stream' };
    if (!this.dir || (format !== 'aac' && EXACT.has(track.mime))) return original;
    const aac = format === 'aac' || !COPY.has(track.mime);
    const name = `${track.id}-${Math.round(track.mtime)}-${track.size}.${aac ? 'aac' : 'copy'}.m4a`;
    const file = path.join(this.dir, name);
    if (fs.existsSync(file)) {
      const now = new Date();
      fs.utimes(file, now, now, () => {}); // last use, for the clean-up
      return { path: file, type: 'audio/mp4' };
    }
    if (!this.jobs.has(name)) {
      this.jobs.set(name, this.#make(track, file, aac).finally(() => this.jobs.delete(name)));
    }
    try {
      await this.jobs.get(name);
      return { path: file, type: 'audio/mp4' };
    } catch (e) {
      this.log(`track ${track.id}: ${e.message}`);
      return original; // plays, only less exact
    }
  }

  /** Makes the file early, so a track change does not wait for it. */
  prepare(id, format) {
    this.get(id, format).catch((e) => this.log(`track ${id}: ${e.message}`));
  }

  async #make(track, file, aac) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${file}.tmp`;
    try {
      await this.run({ ffmpeg: this.ffmpeg, file: track.path, out: tmp, args: aac ? ['-c:a', 'aac', '-b:a', '256k'] : ['-c:a', 'copy'] });
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    // the length from the tags is only an estimate for some MP3s; this one is exact
    const duration = await parseFile(file, { duration: true, skipCovers: true }).then((m) => m.format.duration, () => null);
    if (duration > 0) this.onDuration(track.id, duration);
    this.#trim();
  }

  #trim() {
    const files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.m4a')).map((f) => {
      const p = path.join(this.dir, f);
      const st = fs.statSync(p, { throwIfNoEntry: false });
      return st && { p, size: st.size, used: st.mtimeMs };
    }).filter(Boolean).sort((a, b) => a.used - b.used);
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files) {
      if (total <= this.maxBytes || Date.now() - f.used < KEEP_MS) break;
      fs.rmSync(f.p, { force: true });
      total -= f.size;
    }
  }
}
