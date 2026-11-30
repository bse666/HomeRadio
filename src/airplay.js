// AirPlay zone: the server plays the shared queue itself, as one endless MP3 stream that OwnTone
// sends to the selected AirPlay speakers (HomePods). ffmpeg decodes each track to raw PCM, we mix
// crossfades in JS and pace the output in real time, a second ffmpeg encodes MP3 for listeners.
// While the zone is active the browsers are remote controls; the queue logic stays the same.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import crypto from 'node:crypto';
import { ffmpegInput, isRawPath } from './paths.js';

export const RATE = 44100;
export const CHANNELS = 2;
export const BYTES_PER_SEC = RATE * CHANNELS * 2; // s16le
const FRAME = CHANNELS * 2;
const LEAD_SEC = 2;         // how far the output runs ahead of the wall clock
const BUFFER_SEC = 6;       // decoded audio kept per source before the decoder is paused
export const AIRPLAY_DEFAULTS = { crossfade: 0, speakers: [] };

const alignFrame = (n) => n - (n % FRAME);

/** Default decoder: ffmpeg turns a file (or a station stream on stdin) into PCM. */
export function ffmpegDecode({ file, input, startSec = 0, durationSec = 0, ffmpeg = 'ffmpeg' }) {
  // a file name that is not UTF-8 cannot be passed as an argument: feed the file through stdin
  // and cut it after decoding
  let seekAfter = false;
  if (file && isRawPath(file)) {
    input = ffmpegInput(file).stream();
    file = null;
    seekAfter = true;
  }
  const args = ['-hide_banner', '-nostdin', '-v', 'error'];
  if (file && startSec > 0) args.push('-ss', String(startSec));
  args.push('-i', file || 'pipe:0');
  if (seekAfter && startSec > 0) args.push('-ss', String(startSec));
  if ((file || seekAfter) && durationSec > 0) args.push('-t', String(durationSec));
  args.push('-vn', '-f', 's16le', '-ac', String(CHANNELS), '-ar', String(RATE), 'pipe:1');
  const child = spawn(ffmpeg, args.map((a, i) => (a === '-nostdin' && !file ? null : a)).filter(Boolean), { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
  if (input) {
    child.stdin.on('error', () => {});
    input.on('error', () => child.kill());
    input.pipe(child.stdin);
  }
  child.on('error', (e) => child.stdout.destroy(e));
  const out = child.stdout;
  out.on('close', () => { input?.destroy?.(); if (child.exitCode === null) child.kill(); });
  return out;
}

/** Default encoder: PCM in, MP3 out. */
export function ffmpegEncode({ ffmpeg = 'ffmpeg', bitrate = '256k' } = {}) {
  const child = spawn(ffmpeg, ['-hide_banner', '-v', 'error', '-f', 's16le', '-ar', String(RATE), '-ac', String(CHANNELS), '-i', 'pipe:0',
    '-c:a', 'libmp3lame', '-b:a', bitrate, '-flush_packets', '1', '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  child.on('error', (e) => console.error(`[airplay] encoder: ${e.message}`));
  return { input: child.stdin, output: child.stdout, contentType: 'audio/mpeg', close: () => { child.stdin.end(); child.kill(); } };
}

/** Buffers one decoder's PCM and hands it out in exact amounts; pauses the decoder when full. */
export class PcmSource {
  constructor(stream, { key, itemId = null, lengthBytes = Infinity }) {
    this.key = key;
    this.itemId = itemId;
    this.lengthBytes = lengthBytes;
    this.stream = stream;
    this.chunks = [];
    this.buffered = 0;
    this.read_ = 0;
    this.ended = false;
    stream.on('data', (c) => {
      this.chunks.push(c);
      this.buffered += c.length;
      if (this.buffered > BUFFER_SEC * BYTES_PER_SEC) stream.pause();
    });
    stream.on('end', () => { this.ended = true; });
    stream.on('error', () => { this.ended = true; });
    stream.on('close', () => { this.ended = true; });
  }

  get bytesRead() { return this.read_; }
  /** Decoder finished and everything was handed out. */
  get done() { return this.ended && this.buffered < FRAME; }
  get remaining() { return this.lengthBytes - this.read_; }

  read(n) {
    const want = alignFrame(Math.min(n, this.buffered));
    const out = Buffer.alloc(want);
    let off = 0;
    while (off < want) {
      const c = this.chunks[0];
      const take = Math.min(c.length, want - off);
      c.copy(out, off, 0, take);
      off += take;
      if (take === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(take);
    }
    this.buffered -= want;
    this.read_ += want;
    if (this.stream.isPaused() && this.buffered < (BUFFER_SEC / 2) * BYTES_PER_SEC) this.stream.resume();
    return out;
  }

  destroy() {
    this.ended = true;
    this.stream.destroy();
  }
}

/** Mixes b into a (both s16le, a gets the result). Gain goes from k0 to k1 across the buffer. */
export function crossfadeInto(a, b, k0, k1) {
  const frames = Math.floor(a.length / FRAME);
  for (let f = 0; f < frames; f++) {
    const k = k0 + ((k1 - k0) * f) / Math.max(1, frames);
    for (let c = 0; c < CHANNELS; c++) {
      const i = f * FRAME + c * 2;
      const va = a.readInt16LE(i);
      const vb = i + 1 < b.length ? b.readInt16LE(i) : 0;
      a.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(va * (1 - k) + vb * k))), i);
    }
  }
}

export class AirPlayZone extends EventEmitter {
  constructor({
    queue, radio = null, owntone = null, pathOf, streamBase = '', ffmpeg = 'ffmpeg', settings = {},
    decode = (o) => ffmpegDecode({ ...o, ffmpeg }), encode = () => ffmpegEncode({ ffmpeg }),
    now = () => Date.now(), setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, log = () => {},
    token = crypto.randomBytes(12).toString('hex'),
  }) {
    super();
    Object.assign(this, { queue, radio, owntone, pathOf, streamBase, decode, encode, now, setIntervalImpl, clearIntervalImpl, log, token });
    this.settings = { ...AIRPLAY_DEFAULTS, ...settings };
    this.active = false;
    this.playing = false;
    this.cur = null;
    this.next_ = null;
    this.preloaded = null; // decoder for the next queue item, started early so changes have no gap
    this.fade = null; // { pos, len } in bytes while a crossfade runs
    this.clients = new Set();
    this.onQueueChange = () => this.follow();
  }

  get available() { return !!this.owntone?.configured; }
  get streamPath() { return `/api/airplay/stream/${this.token}.mp3`; }
  get streamUrl() { return `${this.streamBase.replace(/\/+$/, '')}${this.streamPath}`; }

  state() {
    return { available: this.available, active: this.active, playing: this.playing, crossfade: this.settings.crossfade };
  }

  #emitState() { this.emit('state', this.state()); }

  // ---------- life cycle ----------

  /** Starts the zone: the server becomes the player and OwnTone fetches the stream. */
  async start() {
    if (this.active) { this.play(); return this.state(); }
    this.active = true;
    this.playing = true;
    this.encoder = this.encode();
    this.encoder.output.on('data', (c) => this.#broadcast(c));
    this.t0 = this.now();
    this.sent = 0;
    this.timer = this.setIntervalImpl(() => this.tick(), 100);
    this.queue.on('change', this.onQueueChange);
    this.follow();
    this.#emitState();
    try {
      await this.owntone?.playUrl(this.streamUrl);
    } catch (e) {
      this.stop({ owntone: false });
      throw e;
    }
    return this.state();
  }

  stop({ owntone = true } = {}) {
    if (!this.active) return this.state();
    this.active = false;
    this.playing = false;
    this.clearIntervalImpl(this.timer);
    this.queue.off('change', this.onQueueChange);
    this.cur?.destroy();
    this.next_?.destroy();
    this.preloaded?.destroy();
    this.cur = this.next_ = this.preloaded = this.fade = null;
    this.encoder?.close();
    this.encoder = null;
    for (const res of this.clients) res.end();
    this.clients.clear();
    if (owntone) this.owntone?.stop().catch((e) => this.log(`stop: ${e.message}`));
    this.#emitState();
    return this.state();
  }

  play() { if (this.active && !this.playing) { this.playing = true; this.#emitState(); } }
  pause() { if (this.active && this.playing) { this.playing = false; this.#emitState(); } }

  setCrossfade(sec) {
    this.settings.crossfade = Math.max(0, Math.min(12, Math.round(Number(sec) || 0)));
    this.#emitState();
    return this.settings;
  }

  /** A listener (OwnTone) connects to the stream. */
  addClient(res) {
    res.writeHead(200, { 'Content-Type': this.encoder?.contentType ?? 'audio/mpeg', 'Cache-Control': 'no-store', 'icy-name': 'HomeRadio' });
    if (!this.active) return res.end();
    res.flushHeaders(); // listeners wait for the headers before audio arrives
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }

  #broadcast(chunk) {
    for (const res of this.clients) {
      if (res.writableLength > 4 * 1024 * 1024) { res.destroy(); this.clients.delete(res); continue; } // stuck listener
      res.write(chunk);
    }
  }

  // ---------- sources ----------

  #keyOf(s) {
    if (s.radio) return `radio:${s.radio.id}`;
    return s.current ? `item:${s.current.id}` : null;
  }

  #open(s) {
    if (s.radio) {
      const id = s.radio.id;
      const input = new PassThrough();
      this.radio.stream(id, { onTitle: (t) => this.queue.setRadioTitle(id, t) })
        .then((st) => { st.body.on('error', () => input.destroy()); st.body.pipe(input); input.on('close', st.close); })
        .catch((e) => { this.log(`station ${id}: ${e.message}`); input.destroy(); });
      return new PcmSource(this.decode({ input }), { key: `radio:${id}` });
    }
    const item = s.current;
    const tr = item.track;
    const start = tr.startSec > 0.5 ? tr.startSec : 0;
    const end = tr.endSec > start ? tr.endSec : tr.duration || 0;
    const duration = end > start ? end - start : 0;
    return new PcmSource(this.decode({ file: this.pathOf(tr.id), startSec: start, durationSec: duration }), {
      key: `item:${item.id}`, itemId: item.id, lengthBytes: duration ? alignFrame(Math.round(duration * BYTES_PER_SEC)) : Infinity,
    });
  }

  /** Follows the queue: a change made elsewhere (skip, new list, station) switches right away. */
  follow() {
    if (!this.active) return;
    const s = this.queue.snapshot();
    const key = this.#keyOf(s);
    if (key === (this.cur?.key ?? null)) return;
    if (this.next_ && key === this.next_.key) return; // the item we are fading into
    this.cur?.destroy();
    this.next_?.destroy();
    this.next_ = this.fade = null;
    const pre = this.preloaded;
    this.preloaded = null;
    if (pre && pre.key === key) { this.cur = pre; return; } // a skip to the item we already loaded
    pre?.destroy();
    this.cur = key ? this.#open(s) : null;
  }

  /** Opens the decoder for the next queue item a few seconds early. */
  #preload() {
    const item = this.queue.snapshot().upcoming?.[0];
    if (this.preloaded && this.preloaded.itemId === item?.id) return;
    this.preloaded?.destroy();
    this.preloaded = item ? this.#open({ current: item }) : null;
  }

  /** The preloaded decoder if it still matches the next item, else a new one. */
  #takeNext(item) {
    const pre = this.preloaded;
    this.preloaded = null;
    if (pre && pre.itemId === item.id) return pre;
    pre?.destroy();
    return this.#open({ current: item });
  }

  /** Starts the next queue item (now or as a crossfade) and moves the queue on. */
  #startNext(fadeSec) {
    const s = this.queue.snapshot();
    const item = s.upcoming?.[0];
    const from = this.cur?.itemId;
    if (!item || s.radio) {
      if (this.cur?.done && from != null) { this.cur.destroy(); this.cur = null; this.queue.next(from); }
      return;
    }
    this.next_ = this.#takeNext(item);
    if (fadeSec > 0) this.fade = { pos: 0, len: alignFrame(Math.round(fadeSec * BYTES_PER_SEC)) };
    else { this.cur?.destroy(); this.cur = this.next_; this.next_ = null; }
    if (from != null) this.queue.next(from); // follow() then sees the item we already play
  }

  // ---------- output ----------

  /** Produces exactly n bytes of PCM: queue audio, crossfades, or silence (paused, loading). */
  render(n) {
    const out = Buffer.alloc(n);
    if (!this.playing) return out;
    let off = 0;
    // a track can end inside one block: keep filling from the next one, so changes have no gap
    for (let round = 0; off < n && round < 4; round++) {
      if (!this.cur) break;
      this.#maybeAdvance();
      const cur = this.cur;
      if (!cur) break;
      if (cur.key?.startsWith('radio:') && cur.done) { // dropped station: reconnect
        cur.destroy();
        this.cur = null;
        setTimeout(() => this.follow(), 2000).unref?.();
        break;
      }
      const want = n - off;
      let part;
      if (this.fade && this.next_) {
        const a = cur.read(want);
        const b = this.next_.read(want);
        part = Buffer.alloc(Math.max(a.length, b.length));
        a.copy(part);
        const k0 = this.fade.pos / this.fade.len;
        this.fade.pos += part.length;
        crossfadeInto(part, b, k0, Math.min(1, this.fade.pos / this.fade.len));
        if (this.fade.pos >= this.fade.len || cur.done) {
          cur.destroy();
          this.cur = this.next_;
          this.next_ = this.fade = null;
        }
      } else {
        part = cur.read(want);
      }
      part.copy(out, off);
      off += part.length;
      if (part.length < want && !(this.cur?.done)) break; // decoder not ready yet: silence for now
    }
    return out;
  }

  /** Starts a crossfade near the end of a track, or the next track once it is over. */
  #maybeAdvance() {
    const cur = this.cur;
    if (this.next_ || cur.itemId == null) return;
    const fadeSec = this.settings.crossfade;
    const fadeBytes = fadeSec * BYTES_PER_SEC;
    if (cur.ended || (Number.isFinite(cur.lengthBytes) && cur.remaining <= fadeBytes + 5 * BYTES_PER_SEC)) this.#preload();
    if (fadeSec > 0 && Number.isFinite(cur.lengthBytes) && cur.lengthBytes > 3 * fadeBytes && cur.remaining <= fadeBytes) this.#startNext(fadeSec);
    else if (cur.done) this.#startNext(0);
  }

  /** Called every 100 ms: keeps the encoder fed LEAD_SEC ahead of real time. */
  tick() {
    if (!this.active) return;
    const due = alignFrame(Math.floor(((this.now() - this.t0) / 1000 + LEAD_SEC) * BYTES_PER_SEC)) - this.sent;
    if (due <= 0) return;
    this.sent += due;
    this.encoder.input.write(this.render(due));
  }
}
