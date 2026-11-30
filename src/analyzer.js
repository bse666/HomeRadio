// Audio analysis for smoother transitions. Runs in the background after a scan, one file at a
// time at low priority, and never touches playback. ffmpeg decodes each file to mono PCM; we
// only keep the energy of short frames, so memory stays small even for hour-long mixes.
import { spawn } from 'node:child_process';
import { ffmpegInput } from './paths.js';

export const ANALYSIS_VERSION = 1;
export const SAMPLE_RATE = 11025;
export const FRAME = 256; // samples per frame, ~23 ms
const FRAMES_PER_SEC = SAMPLE_RATE / FRAME;
const SILENCE_DB = -50;
const EDGE_SECONDS = 15;

const toDb = (meanSquare) => (meanSquare > 0 ? 10 * Math.log10(meanSquare) : -120);

/** Mean square energy per frame from float32 PCM chunks. Streams, keeps nothing else. */
export class FrameEnergy {
  constructor() {
    this.values = [];
    this.acc = 0;
    this.count = 0;
    this.rest = Buffer.alloc(0);
  }

  push(chunk) {
    const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const usable = buf.length - (buf.length % 4);
    for (let i = 0; i < usable; i += 4) {
      const v = buf.readFloatLE(i);
      this.acc += v * v;
      if (++this.count === FRAME) {
        this.values.push(this.acc / FRAME);
        this.acc = 0;
        this.count = 0;
      }
    }
    this.rest = buf.subarray(usable);
  }

  finish() {
    if (this.count) this.values.push(this.acc / this.count);
    return Float64Array.from(this.values);
  }
}

/** Estimates the tempo from frame energies (onset strength + autocorrelation). Returns BPM or null. */
export function estimateBpm(energy, { min = 70, max = 180 } = {}) {
  if (energy.length < FRAMES_PER_SEC * 8) return null;
  // onset strength: positive change of log energy
  const onset = new Float64Array(energy.length);
  for (let i = 1; i < energy.length; i++) {
    const d = Math.log10(energy[i] + 1e-10) - Math.log10(energy[i - 1] + 1e-10);
    onset[i] = d > 0 ? d : 0;
  }
  const mean = onset.reduce((a, b) => a + b, 0) / onset.length;
  for (let i = 0; i < onset.length; i++) onset[i] -= mean;

  const minLag = Math.floor((60 / max) * FRAMES_PER_SEC);
  const maxLag = Math.ceil((60 / min) * FRAMES_PER_SEC);
  const n = Math.min(onset.length, FRAMES_PER_SEC * 120); // two minutes are plenty
  const ac = (lag) => {
    let sum = 0;
    for (let i = lag; i < n; i++) sum += onset[i] * onset[i - lag];
    return sum / (n - lag);
  };
  let best = null;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const v = ac(lag);
    if (!best || v > best.v) best = { lag, v };
  }
  if (!best || best.v <= 0) return null;
  // refine with a parabola through the neighbours
  const a = ac(best.lag - 1);
  const c = ac(best.lag + 1);
  const denom = a - 2 * best.v + c;
  const shift = denom ? (0.5 * (a - c)) / denom : 0;
  const lag = best.lag + Math.max(-0.5, Math.min(0.5, shift));
  return Math.round(((60 * FRAMES_PER_SEC) / lag) * 10) / 10;
}

/** Turns frame energies into the values the auto queue uses. */
export function summarize(energy) {
  const sec = (frames) => frames / FRAMES_PER_SEC;
  const duration = sec(energy.length);
  const loud = (v) => toDb(v) > SILENCE_DB;
  let first = 0;
  while (first < energy.length && !loud(energy[first])) first++;
  let last = energy.length - 1;
  while (last > first && !loud(energy[last])) last--;
  if (first >= energy.length) {
    return { duration, startSec: 0, endSec: duration, loudnessDb: -120, introDb: -120, outroDb: -120, bpm: null };
  }
  const meanDb = (from, to) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += energy[i];
    return to > from ? Math.round(toDb(sum / (to - from)) * 10) / 10 : -120;
  };
  const edge = Math.round(EDGE_SECONDS * FRAMES_PER_SEC);
  const body = energy.subarray(first, last + 1);
  return {
    duration: Math.round(duration * 100) / 100,
    startSec: Math.round(sec(first) * 100) / 100,
    endSec: Math.round(sec(last + 1) * 100) / 100,
    loudnessDb: meanDb(first, last + 1),
    introDb: meanDb(first, Math.min(last + 1, first + edge)),
    outroDb: meanDb(Math.max(first, last + 1 - edge), last + 1),
    bpm: estimateBpm(body),
  };
}

/** Decodes a file with ffmpeg and summarizes it. */
export function analyzeFile(file, { ffmpeg = 'ffmpeg', nice = true } = {}) {
  return new Promise((resolve, reject) => {
    const src = ffmpegInput(file);
    // one decoding thread at low priority: the analysis must not load the server
    const args = ['-hide_banner', ...(src.stream ? [] : ['-nostdin']), '-v', 'error', '-threads', '1', '-i', src.arg,
      '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1'];
    const [cmd, cmdArgs] = nice && process.platform !== 'win32' ? ['nice', ['-n', '19', ffmpeg, ...args]] : [ffmpeg, args];
    const child = spawn(cmd, cmdArgs, { stdio: [src.stream ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (src.stream) {
      const input = src.stream();
      child.stdin.on('error', () => {});
      input.on('error', (e) => { child.kill(); reject(e); });
      input.pipe(child.stdin);
    }
    const frames = new FrameEnergy();
    let stderr = '';
    child.stdout.on('data', (c) => frames.push(c));
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `ffmpeg exited with ${code}`));
      resolve(summarize(frames.finish()));
    });
  });
}

export function ffmpegAvailable(ffmpeg = 'ffmpeg') {
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, ['-version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

/** Works through tracks without (current) analysis, one at a time. */
export class Analyzer {
  /**
   * load: share of the time the analysis may work (0.05..1). After each file it rests so long that
   * on average it is busy only this share, e.g. 0.5 = as long as the file took.
   */
  constructor(db, { ffmpeg = 'ffmpeg', enabled = true, log = () => {}, analyze = analyzeFile, load = 0.5,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) {
    this.load = Math.max(0.05, Math.min(1, Number(load) || 0.5));
    this.sleep = sleep;
    this.now = now;
    this.db = db;
    this.ffmpeg = ffmpeg;
    this.enabled = enabled;
    this.log = log;
    this.analyze = analyze;
    this.status = { available: null, running: false, done: 0, total: 0, errors: 0 };
  }

  pending() {
    return this.db.prepare(`SELECT t.id, t.path FROM tracks t LEFT JOIN analysis a ON a.track_id = t.id
      WHERE a.track_id IS NULL OR a.version < ? OR a.mtime != t.mtime ORDER BY t.id`).all(ANALYSIS_VERSION);
  }

  counts() {
    const total = this.db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n;
    const done = this.db.prepare(`SELECT COUNT(*) AS n FROM analysis a JOIN tracks t ON t.id = a.track_id
      WHERE a.version >= ? AND a.mtime = t.mtime`).get(ANALYSIS_VERSION).n;
    return { total, done };
  }

  /** Starts a run unless one is going; resolves when the queue of files is done. */
  run() {
    if (!this.enabled) return Promise.resolve(this.status);
    this.current ??= this.#run().finally(() => { this.current = null; });
    return this.current;
  }

  async #run() {
    if (this.status.available === null) {
      this.status.available = this.analyze !== analyzeFile || await ffmpegAvailable(this.ffmpeg);
      if (!this.status.available) this.log('ffmpeg not found: transition analysis is off');
    }
    if (!this.status.available) return this.status;
    this.status.running = true;
    Object.assign(this.status, this.counts());
    const save = this.db.prepare(`INSERT INTO analysis
      (track_id, version, mtime, duration, start_sec, end_sec, loudness_db, intro_db, outro_db, bpm, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET version = excluded.version, mtime = excluded.mtime,
        duration = excluded.duration, start_sec = excluded.start_sec, end_sec = excluded.end_sec,
        loudness_db = excluded.loudness_db, intro_db = excluded.intro_db, outro_db = excluded.outro_db,
        bpm = excluded.bpm, error = excluded.error`);
    const mtimeOf = this.db.prepare('SELECT mtime FROM tracks WHERE id = ?');
    let lastLog = this.now();
    if (this.status.total > this.status.done) this.log(`Analysing ${this.status.total - this.status.done} files at up to ${Math.round(this.load * 100)} % of one core`);
    try {
      for (const t of this.pending()) {
        const row = mtimeOf.get(t.id);
        if (!row) continue; // removed by a rescan meanwhile
        const started = this.now();
        try {
          const r = await this.analyze(t.path, { ffmpeg: this.ffmpeg });
          save.run(t.id, ANALYSIS_VERSION, row.mtime, r.duration, r.startSec, r.endSec, r.loudnessDb, r.introDb, r.outroDb, r.bpm, null);
        } catch (err) {
          this.status.errors++;
          save.run(t.id, ANALYSIS_VERSION, row.mtime, null, null, null, null, null, null, null, String(err.message).slice(0, 300));
        }
        this.status.done++;
        if (this.now() - lastLog > 60_000) {
          lastLog = this.now();
          this.log(`Analysing: ${this.status.done}/${this.status.total} (${this.status.errors} errors)`);
        }
        if (this.load < 1) await this.sleep((this.now() - started) * (1 / this.load - 1));
      }
    } finally {
      this.status.running = false;
      Object.assign(this.status, this.counts());
    }
    this.log(`Analysis finished: ${this.status.done}/${this.status.total}, ${this.status.errors} errors`);
    return this.status;
  }
}
