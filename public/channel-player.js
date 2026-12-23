// Plays a channel on this device, in step with every other device on it. Two audio elements take turns,
// so the next track is loaded before it starts. The server only says what plays when (src/channels.js).
import { NEW_JUMPS, clockOffset, correction, median, slotAfter, slotAt, steadyOffset, targetPosition } from './sync.js';

const TUNED_KEY = 'homeradio.channel';
const TRIM_KEY = 'homeradio.channelTrim';
const FORMAT_KEY = 'homeradio.channelFormat';
const LAG_KEY = 'homeradio.channelLag';
const TICK_MS = 250;
const REFRESH_MS = 20_000;     // ask for the program: keeps us counted as listener and the plan filled
const CLOCK_MS = 60_000;
const PRELOAD_MS = 25_000;
const SETTLE_TICKS = 4;        // after a jump or start: let the element settle before measuring
const SAMPLES = 8;             // positions that make one measurement; a single reading is too noisy on phones
const SAMPLES_NEW = 4;         // quicker right after tuning in
export const TRIM_MAX = 1000;

function savedLag() {
  try { return JSON.parse(localStorage.getItem(LAG_KEY)) ?? {}; } catch { return {}; }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A very short silent WAV; playing it during a tap allows an element to start on its own later (iOS). */
function silence() {
  const n = 800;
  const b = new DataView(new ArrayBuffer(44 + n));
  const str = (at, s) => [...s].forEach((c, i) => b.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); b.setUint32(4, 36 + n, true); str(8, 'WAVEfmt '); b.setUint32(16, 16, true);
  b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, 8000, true); b.setUint32(28, 8000, true);
  b.setUint16(32, 1, true); b.setUint16(34, 8, true); str(36, 'data'); b.setUint32(40, n, true);
  for (let i = 0; i < n; i++) b.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([b.buffer], { type: 'audio/wav' }));
}

export function createChannelPlayer({ elements, api, volume = () => 1, onChange = () => {} }) {
  const client = Math.random().toString(36).slice(2);
  let id = Number(localStorage.getItem(TUNED_KEY)) || null;
  let program = null;
  let on = false;               // this device should be heard
  let active = 0;
  let offset = null;            // performance.now() + offset = server time
  let wallGap = 0;              // Date.now() - performance.now() at the last clock check
  let clockAt = -Infinity;
  let clockRun = null;          // running clock check
  let refreshAt = -Infinity;
  let format = localStorage.getItem(FORMAT_KEY) || '';
  let timer = null;
  let starting = null;
  // s an element needs until sound comes, learned while playing and kept: after a jump, and for a loaded track
  const lag = { jump: 0.06, start: 0.03, ...savedLag() };
  let learn = null;             // which of them the next measurement tells us about
  let errors = [];
  let settle = 0;
  let settled = false;          // this track was in step once: let it run
  let jumps = 0;
  let jumpAt = -Infinity;
  let measured = null;
  let unlocked = false;
  const loaded = [null, null];  // slot in each element

  const trim = () => Number(localStorage.getItem(TRIM_KEY)) || 0;
  const now = () => performance.now() + offset + trim();
  const el = () => elements[active];

  /** Checks the clock; calls while a check is running share it. */
  function syncClock() {
    clockRun ??= checkClock().finally(() => { clockRun = null; });
    return clockRun;
  }

  async function checkClock() {
    clockAt = performance.now();
    const samples = [];
    for (let i = 0; i < 8; i++) {
      const sent = performance.now();
      const { now: server } = await api('/time');
      samples.push({ sent, received: performance.now(), server });
      await wait(20);
    }
    const gap = Date.now() - performance.now();
    const slept = Math.abs(gap - wallGap) > 100;
    offset = steadyOffset(slept ? null : offset, clockOffset(samples));
    wallGap = gap;
    if (slept) resetMeasure();
  }

  async function refresh() {
    refreshAt = performance.now();
    const want = id;
    const p = await api(`/channels/${want}/program?client=${client}${format ? `&format=${format}` : ''}`);
    if (id === want) setProgram(p);
  }

  function setProgram(p) {
    if (p.id !== id) return;
    program = p;
    onChange();
    if (on) tick();
  }

  function load(i, slot) {
    const a = elements[i];
    loaded[i] = slot;
    a.dataset.format = format;
    a.src = `/api/tracks/${slot.track.id}/exact${format ? `?format=${format}` : ''}`;
    a.preservesPitch = false; // tiny speed changes stay free of artefacts
    a.playbackRate = 1;
    a.volume = volume();
  }

  function clear(i) {
    loaded[i] = null;
    elements[i].pause();
    if (elements[i].getAttribute('src')) { elements[i].removeAttribute('src'); elements[i].load(); }
  }

  function resetMeasure() {
    errors = [];
    settle = SETTLE_TICKS;
  }

  function jump(slot) {
    el().currentTime = targetPosition(slot, now()) + lag.jump;
    learn = 'jump';
    settled = false;
    el().playbackRate = 1;
    jumps++;
    jumpAt = performance.now();
    resetMeasure();
  }

  async function play(a) {
    try {
      await a.play();
    } catch (e) {
      if (e.name === 'NotAllowedError') { pause(); }
    }
  }

  /** Brings the current slot on air on this device, wherever it is by now. */
  function join(slot) {
    clearTimeout(starting);
    starting = null;
    const i = loaded.findIndex((s) => s?.id === slot.id);
    if (i >= 0 && i !== active) { clear(active); active = i; } else if (i < 0) load(active, slot);
    const a = el();
    jumps = 0;
    resetMeasure();
    const go = () => {
      if (!on || loaded[active]?.id !== slot.id || el() !== a) return;
      jump(slot);
      play(a);
    };
    if (a.readyState >= 1) go(); else a.addEventListener('loadedmetadata', go, { once: true });
    onChange();
  }

  /** Loads the next slot into the idle element and starts it on time. */
  function prepareNext(cur) {
    const next = slotAfter(program, cur);
    const i = 1 - active;
    if (loaded[i] && loaded[i].id !== next?.id) { clearTimeout(starting); starting = null; clear(i); }
    if (!next) return;
    const left = next.startsAt - now();
    if (!loaded[i] && left < PRELOAD_MS) {
      load(i, next);
      elements[i].addEventListener('loadedmetadata', () => { if (loaded[i]?.id === next.id) elements[i].currentTime = next.startSec; }, { once: true });
      elements[i].load();
    }
    if (loaded[i] && loaded[i].startsAt !== next.startsAt) { loaded[i] = next; clearTimeout(starting); starting = null; } // moved by a skip
    if (loaded[i] && !starting && left < TICK_MS * 4) {
      starting = setTimeout(() => {
        starting = null;
        if (!on || loaded[i]?.id !== next.id || elements[i].readyState < 2) return; // not ready: tick() joins late
        const old = active;
        play(elements[i]);
        active = i;
        jumps = NEW_JUMPS; // a jump right after a track change would be heard
        learn = 'start';
        settled = false;
        resetMeasure();
        setTimeout(() => { if (active === i) clear(old); }, Math.max(0, next.startsAt - now()));
        onChange();
      }, Math.max(0, left - lag.start * 1000));
    }
  }

  function measure(slot) {
    const a = el();
    if (a.paused || a.seeking || a.readyState < 3) { errors = []; return; }
    if (settle > 0) { settle--; return; }
    errors.push(a.currentTime - targetPosition(slot, now()));
    const need = jumps < NEW_JUMPS ? SAMPLES_NEW : SAMPLES;
    if (errors.length < need) return;
    errors = errors.slice(-need);
    const error = median(errors);
    measured = error * 1000;
    const c = correction(error, { settled, rate: a.playbackRate, jumps, sinceJump: performance.now() - jumpAt });
    if (learn) { // it came too late or too early: aim better next time
      lag[learn] = Math.max(0, Math.min(0.5, lag[learn] - error * 0.8));
      learn = null;
      localStorage.setItem(LAG_KEY, JSON.stringify(lag));
    }
    if (c.seek) {
      jump(slot);
    } else {
      if (c.rate === 1) settled = true;
      jumps = Math.max(jumps, NEW_JUMPS); // in step now: from here on only creep
      if (Math.abs(a.playbackRate - c.rate) > 0.0005) { a.playbackRate = c.rate; resetMeasure(); }
    }
  }

  function tick() {
    if (!on || offset == null) return;
    const t = performance.now();
    // performance.now() can stand still while a phone sleeps; then our idea of the server time is wrong
    const slept = Math.abs(Date.now() - t - wallGap) > 100;
    if (slept || t - clockAt > CLOCK_MS) syncClock().catch(() => {});
    if (slept) resetMeasure(); // correct nothing until the clock is right again
    if (slept || t - refreshAt > REFRESH_MS) refresh().catch(() => {});
    // the next track may already be playing a few ms before its slot begins
    const slot = slotAt(program, now());
    if (!slot) { if (t - refreshAt > 1500) refresh().catch(() => {}); return; }
    const mine = loaded[active];
    if (mine?.id !== slot.id) {
      const early = mine && slotAfter(program, slot)?.id === mine.id && mine.startsAt - now() < 500;
      if (!early) join(slot);
    } else {
      loaded[active] = slot;
      measure(slot);
      if (el().paused && el().readyState >= 2 && !el().ended) { jump(slot); play(el()); }
    }
    prepareNext(loaded[active]);
  }

  function pause() {
    on = false;
    clearInterval(timer);
    clearTimeout(starting);
    timer = starting = measured = null;
    clear(0);
    clear(1);
    if (id) api(`/channels/${id}/leave`, { method: 'POST', body: { client } }).catch(() => {});
    onChange();
  }

  /** Must run directly in a tap, so that iOS lets both elements start later on their own. */
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    const src = silence();
    for (const a of elements) { a.src = src; a.play().catch(() => {}); }
  }

  async function play_() {
    if (!id) return;
    unlock();
    on = true;
    measured = null;
    onChange();
    clearInterval(timer);
    timer = setInterval(tick, TICK_MS);
    try {
      await Promise.all([offset == null || performance.now() - clockAt > CLOCK_MS ? syncClock() : null, refresh()]);
      if (on && !program.current && !program.upcoming.length) pause(); // nothing fits the channel
    } catch (e) {
      pause();
      if (e.status === 404) leave();
      throw e;
    }
  }

  function leave() {
    if (on) pause();
    id = null;
    program = null;
    localStorage.removeItem(TUNED_KEY);
    onChange();
  }

  elements.forEach((a, i) => {
    a.addEventListener('error', () => {
      const slot = loaded[i];
      if (!slot || !a.getAttribute('src')) return;
      if (a.dataset.format !== 'aac') { // this browser may not know MP3 inside MP4: ask for AAC instead
        format = 'aac';
        load(i, slot);
        if (i === active) { loaded[i] = null; join(slot); }
      } else if (i !== active) loaded[i] = null;
    });
    a.addEventListener('playing', () => { if (a.dataset.format === 'aac' && loaded[i]) localStorage.setItem(FORMAT_KEY, 'aac'); });
    a.addEventListener('timeupdate', () => { if (on && i === active && document.visibilityState === 'hidden') tick(); }); // timers are slow in hidden tabs
    a.addEventListener('ended', () => { if (on && i === active) tick(); });
  });
  document.addEventListener('visibilitychange', () => { if (on && document.visibilityState === 'visible') { syncClock().catch(() => {}); refresh().catch(() => {}); } });

  return {
    get tuned() { return id; },
    get on() { return on; },
    get program() { return program; },
    get slot() { return program && offset != null ? slotAt(program, now()) ?? program.current : program?.current ?? null; },
    /** Difference to the channel's clock in ms, or null while it is still settling. */
    get deviation() { return on ? measured : null; },
    get trim() { return trim(); },
    /** Seconds into the current slot and its length. */
    get position() {
      const s = this.slot;
      if (!s || offset == null) return null;
      return { cur: Math.max(0, Math.min(s.duration, performance.now() + offset - s.startsAt)) / 1000, dur: s.duration / 1000 };
    },
    tune(channelId) {
      if (on && id === channelId) return Promise.resolve();
      if (on) pause();
      id = Number(channelId);
      program = null;
      localStorage.setItem(TUNED_KEY, String(id));
      return play_();
    },
    toggle() { if (on) { pause(); return Promise.resolve(); } return play_(); },
    pause,
    leave,
    skip() {
      const s = this.slot;
      return s ? api(`/channels/${id}/skip`, { method: 'POST', body: { from: s.id } }).then((r) => setProgram(r.program)) : Promise.resolve();
    },
    /** Shows what is on without playing, after a reload. */
    async peek() { if (id && !on) { try { await refresh(); api(`/channels/${id}/leave`, { method: 'POST', body: { client } }).catch(() => {}); } catch (e) { if (e.status === 404) leave(); } } },
    setProgram,
    setTrim(ms) {
      localStorage.setItem(TRIM_KEY, String(Math.max(-TRIM_MAX, Math.min(TRIM_MAX, Math.round(ms) || 0))));
      errors = [];
      jumps = 0;
      settled = false;
    },
    setVolume() { for (const a of elements) a.volume = volume(); },
  };
}
