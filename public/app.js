// HomeRadio web app: plain ES modules, no build step.
// The play queue lives on the server (see src/queue.js); every open page follows it through
// server-sent events. The device that pressed play is the "output" and plays the audio.
import { initI18n, t, tText, raw, lang, LANGUAGES, setLanguage, applyI18n } from './i18n.js';
import { createLiveConnection } from './live.js';
import { matchScore } from './fuzzy.js';
import { createVisualizer, generateCover, generatedCoverFor } from './visual.js';
import { splitStreamTitle } from './visual-core.js';
import { createChannelPlayer, TRIM_MAX } from './channel-player.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const view = $('#view');

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;
const fmtTime = (s) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
// The scanner stores these placeholders; show them translated.
const artistName = (a) => (a === 'Unknown Artist' ? tText('unknown.artist') : a);
const genreName = (g) => (g === 'Unknown Genre' ? tText('unknown.genre') : g);

const hue = (str) => [...String(str)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
// Dark, saturated gradients so white text stays readable
const hueBg = (str) => {
  const h = hue(str);
  return `background: linear-gradient(135deg, hsl(${h} 55% 26%), hsl(${(h + 40) % 360} 55% 18%))`;
};
const coverUrl = (albumId) => `/api/albums/${albumId}/cover`;
const initials = (s) => String(s || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

function art(albumId, hasCover, label, cls = 'art') {
  if (hasCover && albumId) return `<img class="${cls}" src="${coverUrl(albumId)}" alt="" loading="lazy">`;
  return `<div class="${cls} ph" style="${hueBg(label)}" aria-hidden="true">${esc(initials(label))}</div>`;
}

/** Server settings from /api/config (DJ rights, AirPlay, party); filled at start. */
let cfg = {};
/** Full-screen visualization (visual.js), created once the player exists. */
let vis = null;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw Object.assign(new Error(data?.error || res.statusText), { status: res.status });
  return data;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- shared queue ----------
const queue = {
  state: null,
  play: (trackIds, start = 0) => api('/queue/play', { method: 'POST', body: { trackIds, start } }).then(setState),
  add: (trackIds, where = 'end') => api('/queue/add', { method: 'POST', body: { trackIds, where } }).then(setState),
  next: (from) => api('/queue/next', { method: 'POST', body: { from } }).then(setState),
  prev: (from) => api('/queue/prev', { method: 'POST', body: { from } }).then(setState),
};

function setState(s) {
  if (!s || (queue.state && s.version < queue.state.version)) return;
  queue.state = s;
  player.sync();
  if (['dj', 'party'].includes(currentRoute())) refreshLiveView();
}

function connectEvents() {
  createLiveConnection({
    onState: setState,
    events: { program: (p) => chan.setProgram(p) },
    keepOpen: () => chan.on, // a skip has to reach this device in time, also in the background
    // after a reconnect (or a server restart, where versions start at 0 again) accept the next state
    onOpen: () => { if (queue.state) queue.state.version = -1; },
    // a hidden tab only needs updates if it is the one playing
    shouldPoll: () => player.isOutput && player.playing,
  });
}

// ---------- player ----------
// Two audio elements take turns: while one plays, the next queue item is preloaded in the other.
// That gives gapless changes and, where the browser lets us set the volume, crossfades.
// The active element is the one you hear; only its events drive the UI and the queue.
const elements = [$('#audio'), $('#audio2')];
const playerEl = $('#player');
const OUTPUT_KEY = 'homeradio.output';
const POS_KEY = 'homeradio.position';
const FADE_KEY = 'homeradio.crossfade';
const VOLUME_KEY = 'homeradio.volume';
// iPhone/iPad Safari ignores audio.volume: no volume slider and no fading there (gapless still works),
// the device buttons set the volume.
const canSetVolume = (() => {
  const a = document.createElement('audio');
  a.volume = 0.5;
  return a.volume === 0.5 && !/iP(hone|ad|od)/.test(navigator.userAgent) && !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
})();
const canFade = canSetVolume;
/** Volume of this device's output (0..1); only this browser, never the stream or other devices. */
const deviceVolume = () => {
  if (!canSetVolume) return 1;
  const v = Number(localStorage.getItem(VOLUME_KEY) ?? 1);
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
};
const FADE_CHOICES = [0, 3, 6, 9, 12];
const crossfadeSeconds = () => (canFade ? Math.max(0, Math.min(12, Number(localStorage.getItem(FADE_KEY)) || 0)) : 0);

const player = {
  active: 0,
  loadedItem: null,
  next_: null,        // { itemId, el } preloaded in the idle element
  fading: null,       // interval id while a crossfade runs
  get el() { return elements[this.active]; },
  get idle() { return elements[1 - this.active]; },
  get isOutput() { return localStorage.getItem(OUTPUT_KEY) === '1'; },
  set isOutput(v) { localStorage.setItem(OUTPUT_KEY, v ? '1' : '0'); },
  get current() { return queue.state?.current ?? null; },
  /** A live station playing instead of the queue, or null. */
  get radio() { return queue.state?.radio ?? null; },
  /** The server's AirPlay zone plays; browsers only control it. */
  get zone() { return queue.state?.airplay?.active ? queue.state.airplay : null; },
  get playing() { return !this.el.paused; },

  /** Called on every queue change: follow the server's current item. */
  sync() {
    const cur = this.current;
    this.render();
    vis?.update();
    if (chan.tuned) {
      // this device is on a channel: the shared queue stays quiet here
      if (this.loadedItem || this.playing) { this.stopAll(); this.loadedItem = null; }
      return;
    }
    if (this.zone) {
      // the speakers play now: this browser stays quiet and only shows the state
      if (this.loadedItem || this.playing) { this.stopAll(); this.loadedItem = null; }
      setPlaying(this.zone.playing);
      this.wasZone = true;
      return;
    }
    if (this.wasZone) { this.wasZone = false; setPlaying(false); } // AirPlay ended: back to this browser, paused
    if (!this.isOutput) return;
    const radio = this.radio;
    if (radio) {
      if (this.loadedItem !== `radio:${radio.id}`) this.loadRadio(radio, this.autoplay || this.playing);
      this.autoplay = false;
      return;
    }
    if (!cur) {
      if (this.loadedItem) { this.stopAll(); this.loadedItem = null; }
      return;
    }
    if (cur.id !== this.loadedItem) {
      // the item we already started from the idle element (gapless or crossfade): nothing to load
      if (this.next_?.itemId === cur.id && this.next_.started) {
        this.loadedItem = cur.id;
        this.next_ = null;
      } else {
        this.load(cur, this.autoplay || this.playing);
      }
      this.autoplay = false;
    }
    this.preloadNext();
  },

  stopAll() {
    this.cancelFade();
    for (const el of elements) { el.pause(); el.removeAttribute('src'); el.load(); }
    this.next_ = null;
  },

  /** Plays a live station through the server's proxy. No preloading or fading for live streams. */
  loadRadio(radio, autoplay) {
    this.cancelFade();
    this.dropPreload();
    for (const el of elements) if (el !== this.el) { el.pause(); el.removeAttribute('src'); }
    const el = this.el;
    el.volume = deviceVolume();
    this.loadedItem = `radio:${radio.id}`;
    el.src = `/api/radio/${radio.id}/stream?t=${Date.now()}`; // fresh connection, never cached audio
    if (autoplay) el.play().catch(() => {});
    this.updateMediaSession();
  },

  load(item, autoplay) {
    this.cancelFade();
    this.next_ = null;
    for (const el of elements) if (el !== this.el) { el.pause(); el.removeAttribute('src'); }
    const el = this.el;
    el.volume = deviceVolume();
    this.loadedItem = item.id;
    el.src = streamUrl(item);
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    const start = saved?.item === item.id && saved.position > 1 ? saved.position : (item.track.startSec > 0.5 ? item.track.startSec : 0);
    if (start) el.addEventListener('loadedmetadata', () => { el.currentTime = start; }, { once: true });
    if (autoplay) el.play().catch(() => {});
    this.updateMediaSession();
  },

  /** Loads the next upcoming item into the idle element so it can start without a gap. */
  preloadNext() {
    const nextItem = queue.state?.upcoming?.[0];
    if (!this.isOutput || !nextItem) { if (this.next_ && !this.next_.started) this.dropPreload(); return; }
    if (this.next_?.itemId === nextItem.id) return;
    if (this.next_?.started || this.fading) return; // a fade is running: the idle element is still fading out
    const el = this.idle;
    el.pause();
    el.volume = deviceVolume();
    el.preload = 'auto';
    el.src = streamUrl(nextItem);
    const start = nextItem.track.startSec > 0.5 ? nextItem.track.startSec : 0;
    if (start) el.addEventListener('loadedmetadata', () => { el.currentTime = start; }, { once: true });
    el.load();
    this.next_ = { itemId: nextItem.id, item: nextItem, el, started: false };
  },

  dropPreload() {
    if (this.next_ && !this.next_.started) { this.next_.el.removeAttribute('src'); this.next_.el.load(); }
    this.next_ = null;
  },

  /** Starts the preloaded item now. fade > 0 crossfades, 0 switches right away. */
  startNext(fade = 0) {
    const n = this.next_;
    const cur = this.current;
    if (!n || n.started || !cur || queue.state.upcoming?.[0]?.id !== n.itemId) return false;
    n.started = true;
    const old = this.el;
    const incoming = n.el;
    this.active = elements.indexOf(incoming);
    localStorage.removeItem(POS_KEY);
    if (fade > 0) {
      incoming.volume = 0;
      incoming.play().catch(() => {});
      const t0 = performance.now();
      this.fading = setInterval(() => {
        const k = Math.min(1, (performance.now() - t0) / (fade * 1000));
        const v = deviceVolume(); // read each step, so the slider works during a fade
        incoming.volume = k * v;
        old.volume = (1 - k) * v;
        if (k >= 1) this.finishFade(old);
      }, 100);
    } else {
      incoming.volume = deviceVolume();
      incoming.play().catch(() => {});
      old.pause();
    }
    // tell the server; sync() then sees the item we already play and loads nothing
    queue.next(cur.id);
    return true;
  },

  finishFade(old) {
    clearInterval(this.fading);
    this.fading = null;
    old.pause();
    old.volume = deviceVolume();
    old.removeAttribute('src');
    this.el.volume = deviceVolume();
    this.preloadNext();
  },

  cancelFade() {
    if (!this.fading) return;
    clearInterval(this.fading);
    this.fading = null;
    this.el.volume = deviceVolume();
    this.idle.pause();
    this.idle.volume = deviceVolume();
  },

  /** Sets this device's volume; a running fade picks it up on its next step. */
  setVolume(v) {
    localStorage.setItem(VOLUME_KEY, String(Math.max(0, Math.min(1, v))));
    chan.setVolume();
    if (!this.fading) for (const el of elements) el.volume = deviceVolume();
    renderVolume();
  },

  /** Checks on every timeupdate whether the crossfade should begin. */
  maybeCrossfade() {
    const fade = crossfadeSeconds();
    const el = this.el;
    if (!fade || this.fading || el.paused || !this.next_ || this.next_.started) return;
    const end = this.current?.track.endSec > 0 && this.current.track.endSec < el.duration ? this.current.track.endSec : el.duration;
    if (!Number.isFinite(end) || end < fade * 2) return; // very short tracks: just switch at the end
    if (el.currentTime >= end - fade) this.startNext(fade);
  },

  /** The active track ended (or reached its trimmed end): continue without a gap. */
  advance() {
    if (this.startNext(0)) return;
    this.autoplay = true;
    this.next();
  },

  toggle() {
    if (chan.tuned) { chan.toggle().catch((e) => console.warn(e)); return; }
    if (this.zone) { api(`/airplay/${this.zone.playing ? 'pause' : 'play'}`, { method: 'POST' }).catch(() => {}); return; }
    if (!this.current && !this.radio) return;
    if (!this.isOutput) {
      this.isOutput = true;
      this.loadedItem = null;
      this.autoplay = true;
      this.sync();
      return;
    }
    if (this.radio) {
      // live: resume with a fresh stream instead of the stale buffer
      if (this.el.paused || this.loadedItem !== `radio:${this.radio.id}`) this.loadRadio(this.radio, true);
      else this.el.pause();
      return;
    }
    if (this.loadedItem !== this.current.id) this.load(this.current, true);
    else if (this.el.paused) { this.el.play().catch(() => {}); if (this.fading) this.idle.play().catch(() => {}); }
    else { this.el.pause(); if (this.fading) this.idle.pause(); }
  },

  /** Stop: ends playback and goes back to the start of the track; a station's connection is closed. */
  stop() {
    if (chan.tuned) { chan.leave(); return; }
    if (this.zone) { api('/airplay/pause', { method: 'POST' }).catch(() => {}); return; }
    this.cancelFade();
    this.dropPreload();
    localStorage.removeItem(POS_KEY);
    for (const el of elements) if (el !== this.el) { el.pause(); el.removeAttribute('src'); }
    const el = this.el;
    el.pause();
    if (this.radio) {
      el.removeAttribute('src');
      el.load(); // closes the stream; play opens a fresh one
      this.loadedItem = null;
    } else if (el.getAttribute('src')) {
      const start = this.current?.track.startSec;
      el.currentTime = start > 0.5 ? start : 0;
    }
    this.preloadNext();
    setPlaying(false);
  },

  /** Starts playback on this device for a queue change the user just made here. */
  async start(promise) {
    chan.leave();
    this.isOutput = true;
    this.autoplay = true;
    try { await promise; } catch (e) { console.warn(e); }
  },

  /** Reconnects a dropped station a few times, with growing pauses. */
  retryRadio() {
    const radio = this.radio;
    if (!radio || !this.isOutput) return;
    this.radioRetries = (this.radioRetries || 0) + 1;
    if (this.radioRetries > 5) { this.radioRetries = 0; return; }
    setTimeout(() => {
      if (this.radio?.id === radio.id) this.loadRadio(radio, true);
    }, 1000 * 2 ** this.radioRetries);
  },

  /** Leaves the station; the queue continues where it was. */
  stopRadio() {
    this.autoplay = this.playing;
    return api('/radio/stop', { method: 'POST' }).then(setState);
  },

  next() {
    if (chan.tuned) { chan.skip().catch((e) => console.warn(e)); return; }
    if (this.radio) { this.stopRadio(); return; }
    if (!this.current) return;
    if (this.isOutput && this.playing && this.startNext(0)) return;
    queue.next(this.current.id);
  },
  prev() {
    if (chan.tuned) return;
    if (this.radio) { this.stopRadio(); return; }
    if (!this.zone && this.isOutput && this.el.currentTime > 4) { this.el.currentTime = 0; return; }
    queue.prev(this.current?.id ?? null);
  },

  render() {
    playerEl.classList.toggle('on-channel', !!chan.tuned);
    seek.disabled = !!chan.tuned;
    $('#btn-next').disabled = $('#vis-next').disabled = chan.tuned ? chan.program?.skip === 'off' : false;
    $('#btn-prev').disabled = $('#vis-prev').disabled = !!chan.tuned;
    if (chan.tuned) { renderChannelBar(); return; }
    delete $('#np-cover').dataset.channelTrack;
    const item = this.current;
    const radio = this.radio;
    playerEl.hidden = !item && !radio;
    playerEl.classList.toggle('live', !!radio);
    playerEl.classList.toggle('zone', !!this.zone);
    document.body.classList.toggle('has-player', !!(item || radio));
    const zone = this.zone;
    $('#np-remote').hidden = this.isOutput && !zone;
    $('#np-remote').textContent = tText(zone ? 'player.onSpeakers' : 'player.otherDevice');
    $('#vol').hidden = !canSetVolume || !this.isOutput || !!zone;
    const out = $('#out');
    out.classList.toggle('on', !!zone);
    if (out.classList.contains('open')) renderOutputs();
    // cover and title lead to what is playing: the station list for radio, else the queue in the DJ panel
    $('#np-link').setAttribute('href', radio ? '#/radio' : '#/dj');
    const badge = $('#np-badge');
    badge.hidden = true;
    if (radio) {
      // a song cover when one was found; the station stays visible as badge, in the text and as LIVE
      const split = splitStreamTitle(radio.title);
      $('#np-title').textContent = split?.title ?? radio.title ?? radio.name;
      $('#np-artist').textContent = split ? `${split.artist} · ${radio.name}` : (radio.title ? radio.name : tText('radio.live'));
      $('#np-time').textContent = tText('radio.liveBadge');
      const img = $('#np-cover');
      const fallback = radioCoverFallback(radio);
      img.onerror = () => { img.onerror = null; img.src = fallback; };
      img.src = radio.cover || radio.favicon || fallback;
      img.style.visibility = '';
      if (radio.cover) {
        badge.onerror = () => { badge.onerror = null; badge.src = '/icons/icon-192.png'; };
        badge.src = radio.favicon || '/icons/icon-192.png';
        badge.alt = radio.name;
        badge.hidden = false;
      }
      document.title = `${radio.title || radio.name} – HomeRadio`;
      this.updateMediaSession();
      return;
    }
    if (!item) { document.title = 'HomeRadio'; return; }
    const tr = item.track;
    $('#np-title').textContent = tr.title;
    $('#np-artist').textContent = [artistName(tr.artist), tr.album].filter(Boolean).join(' · ');
    const img = $('#np-cover');
    img.onerror = null;
    // no cover: the same generated one the visualization shows
    img.src = tr.hasCover ? coverUrl(tr.albumId) : generateCover(generatedCoverFor({ ...tr, artist: artistName(tr.artist), genre: tr.genre ? genreName(tr.genre) : '' }, tText));
    img.style.visibility = '';
    document.title = `${tr.title} – HomeRadio`;
    this.updateMediaSession();
  },

  updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    if (chan.tuned) {
      const tr = chan.slot?.track;
      if (!tr) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: tr.title, artist: artistName(tr.artist), album: chan.program.name,
        artwork: [{ src: new URL(tr.hasCover ? coverUrl(tr.albumId) : '/icons/icon-512.png', location.href).href, sizes: '512x512' }],
      });
      return;
    }
    const radio = this.radio;
    if (radio) {
      const split = splitStreamTitle(radio.title);
      const artwork = [{ src: new URL(radio.cover || radio.favicon || '/icons/icon-512.png', location.href).href, sizes: radio.cover ? '600x600' : '512x512' }];
      // the station goes into the album line, so the lock screen still says which station plays
      navigator.mediaSession.metadata = new MediaMetadata({
        title: split?.title ?? radio.title ?? radio.name,
        artist: split?.artist ?? (radio.title ? radio.name : tText('radio.live')),
        album: split ? `${radio.name} · ${tText('radio.liveBadge')}` : '',
        artwork,
      });
      return;
    }
    if (!this.current) return;
    const tr = this.current.track;
    const artwork = tr.hasCover
      ? [{ src: new URL(coverUrl(tr.albumId), location.href).href, sizes: '512x512' }]
      : [{ src: new URL('/icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }];
    navigator.mediaSession.metadata = new MediaMetadata({ title: tr.title, artist: artistName(tr.artist), album: tr.album, artwork });
  },

  updatePosition() {
    const el = this.el;
    if (!navigator.mediaSession?.setPositionState || !Number.isFinite(el.duration) || el.duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({ duration: el.duration, playbackRate: el.playbackRate, position: Math.min(el.currentTime, el.duration) });
    } catch { /* older browsers */ }
  },
};

const streamUrl = (item) => `/api/tracks/${item.track.id}/stream`;

const seek = $('#seek');

// ---------- channels: this device plays in step with all others on the channel ----------
const chan = createChannelPlayer({
  elements: [$('#channel-audio'), $('#channel-audio2')], api, volume: deviceVolume, onChange: () => channelChanged(),
});
let channelWasTuned = false;

function channelChanged() {
  if (chan.tuned && !channelWasTuned) player.sync(); // silences the queue on this device
  if (!chan.tuned && channelWasTuned) setPlaying(false);
  channelWasTuned = !!chan.tuned;
  if (chan.tuned) setPlaying(chan.on);
  player.render();
  vis?.update();
  renderChannelStatus();
}

const trackCover = (tr) => (tr.hasCover ? coverUrl(tr.albumId)
  : generateCover(generatedCoverFor({ ...tr, artist: artistName(tr.artist), genre: tr.genre ? genreName(tr.genre) : '' }, tText)));

function renderChannelBar() {
  playerEl.hidden = false;
  playerEl.classList.remove('live', 'zone');
  document.body.classList.add('has-player');
  const tr = chan.slot?.track;
  const name = chan.program ? `${chan.program.number} · ${chan.program.name}` : tText('channels.tuning');
  $('#np-link').setAttribute('href', '#/channels');
  $('#np-badge').hidden = true;
  $('#np-remote').hidden = true;
  $('#vol').hidden = !canSetVolume;
  $('#np-title').textContent = tr?.title ?? name;
  $('#np-artist').textContent = tr ? `${artistName(tr.artist)} · ${name}` : '';
  const img = $('#np-cover');
  const key = tr ? String(tr.id) : '';
  if (img.dataset.channelTrack !== key) {
    img.dataset.channelTrack = key;
    img.onerror = null;
    img.src = tr ? trackCover(tr) : '/icons/icon-192.png';
  }
  img.style.visibility = '';
  document.title = `${tr?.title ?? name} – HomeRadio`;
  renderChannelTime();
  player.updateMediaSession();
}

function renderChannelTime() {
  const p = chan.position;
  if (!p) return;
  seek.value = Math.round((p.cur / p.dur) * 1000);
  $('#np-time').textContent = `${fmtTime(p.cur)} / ${fmtTime(p.dur)}`;
}

/** Updates the parts of the channel page that change while it is open. */
function renderChannelStatus() {
  const box = $('#channel-sync');
  if (box) {
    box.hidden = !chan.on;
    const ms = chan.deviation;
    box.textContent = ms == null ? tText('channels.syncing') : tText('channels.inSync', { ms: Math.abs(Math.round(ms)) });
  }
  $$('[data-channel]', view).forEach((el) => {
    const mine = Number(el.dataset.channel) === chan.tuned;
    el.classList.toggle('current', mine);
    el.classList.toggle('playing', mine && chan.on);
    const tr = mine ? chan.slot?.track : null;
    if (tr) $('.sub', el).textContent = `${tr.title} · ${artistName(tr.artist)}`;
  });
}
setInterval(() => { if (chan.on) { renderChannelTime(); renderChannelStatus(); } }, 1000);
let seeking = false;
$('#btn-play').addEventListener('click', () => player.toggle());
$('#btn-next').addEventListener('click', () => player.next());
$('#btn-stop').addEventListener('click', () => player.stop());
$('#btn-prev').addEventListener('click', () => player.prev());

// volume: inline slider on wide screens (the button mutes), a small pop-up on phones
const volEl = $('#vol');
const volInput = $('#volume');
let volBeforeMute = 1;
function renderVolume() {
  const v = deviceVolume();
  volInput.value = Math.round(v * 100);
  volEl.classList.toggle('muted', v === 0);
  volInput.setAttribute('aria-valuetext', `${Math.round(v * 100)} %`);
}
volInput.addEventListener('input', () => player.setVolume(volInput.value / 100));
$('#btn-vol').addEventListener('click', (e) => {
  e.stopPropagation();
  if (matchMedia('(min-width: 721px)').matches) {
    const v = deviceVolume();
    if (v > 0) { volBeforeMute = v; player.setVolume(0); } else player.setVolume(volBeforeMute || 1);
    return;
  }
  const open = !volEl.classList.contains('open');
  volEl.classList.toggle('open', open);
  $('#btn-vol').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (volEl.classList.contains('open') && !volEl.contains(e.target)) {
    volEl.classList.remove('open');
    $('#btn-vol').setAttribute('aria-expanded', 'false');
  }
});
renderVolume();

// output picker in the player bar: this browser or the server's AirPlay speakers
const outEl = $('#out');
const outPop = $('#out-pop');
let outData = null;
let outMsg = '';
const isOutOpen = () => outEl.classList.contains('open');

function renderOutputs() {
  const a = outData;
  if (!a) { outPop.innerHTML = `<p class="muted">${t('out.loading')}</p>`; return; }
  const zone = !!player.zone;
  const anyOn = a.speakers.some((s) => s.selected);
  const opt = (key, active, disabled, label) => `<button class="out-opt${active ? ' active' : ''}" data-out="${key}" aria-pressed="${active}"${disabled ? ' disabled' : ''}>
    <span class="dot" aria-hidden="true"></span><span>${label}</span></button>`;
  const speakers = a.error
    ? `<p class="warn small">${t('out.unreachable')}</p>`
    : a.speakers.length
      ? `<ul class="out-spk">${a.speakers.map((s) => `<li>
          <label class="check"><input type="checkbox" data-out-spk="${esc(s.id)}"${s.selected ? ' checked' : ''}${s.needsPin ? ' disabled' : ''}> <span>${esc(s.name)}</span></label>
          ${s.needsPin
            ? `<a class="link small" href="#/speakers">${t('out.pair')}</a>`
            : `<input type="range" min="0" max="100" value="${s.volume}" data-out-vol="${esc(s.id)}" aria-label="${esc(tText('speakers.volume', { name: s.name }))}">`}
        </li>`).join('')}</ul>`
      : `<p class="muted small">${t('speakers.none')}</p>`;
  outPop.innerHTML = `
    <div class="out-head">${t('out.title')}</div>
    ${opt('browser', !zone, false, t('out.browser'))}
    ${opt('airplay', zone, !zone && !anyOn, t(zone ? (player.zone.playing ? 'speakers.playing' : 'speakers.paused') : 'out.airplay'))}
    ${speakers}
    ${!zone && !anyOn && a.speakers.length ? `<p class="muted small">${t('speakers.pickFirst')}</p>` : ''}
    <p class="warn small" role="status"${outMsg ? '' : ' hidden'}>${esc(outMsg)}</p>
    <a class="link small out-more" href="#/speakers">${t('out.more')}</a>`;
}

async function loadOutputs() {
  try { outData = await api('/airplay'); } catch (e) { outData = { speakers: [], error: e.message }; }
  if (isOutOpen()) renderOutputs();
}

/** Runs an action from the picker, shows its error in the picker, then reloads the speakers. */
async function outAction(fn) {
  outMsg = '';
  try { await fn(); } catch (e) { outMsg = e.message; }
  await loadOutputs();
}

function closeOutputs() {
  outEl.classList.remove('open');
  $('#btn-out').setAttribute('aria-expanded', 'false');
}

$('#btn-out').addEventListener('click', (e) => {
  e.stopPropagation();
  if (isOutOpen()) { closeOutputs(); return; }
  outEl.classList.add('open');
  $('#btn-out').setAttribute('aria-expanded', 'true');
  outMsg = '';
  renderOutputs();
  loadOutputs();
});
outPop.addEventListener('click', (e) => {
  if (e.target.closest('a')) { closeOutputs(); return; }
  const b = e.target.closest('[data-out]');
  if (!b || b.disabled) return;
  if (b.dataset.out === 'airplay' && !player.zone) {
    outAction(() => api('/airplay/start', { method: 'POST' }).then(() => api('/queue')).then(setState));
  } else if (b.dataset.out === 'browser' && player.zone) {
    // back to this browser: it becomes the output and carries on if the speakers were playing
    const wasPlaying = player.zone.playing;
    player.isOutput = true;
    player.loadedItem = null;
    player.autoplay = wasPlaying;
    outAction(() => api('/airplay/stop', { method: 'POST' }).then(() => api('/queue')).then(setState));
  }
});
outPop.addEventListener('change', (e) => {
  const spk = e.target.closest('[data-out-spk]');
  if (spk) outAction(() => api(`/airplay/speakers/${enc(spk.dataset.outSpk)}`, { method: 'PUT', body: { selected: spk.checked } }));
  const vol = e.target.closest('[data-out-vol]');
  if (vol) api(`/airplay/speakers/${enc(vol.dataset.outVol)}`, { method: 'PUT', body: { volume: Number(vol.value) } }).catch((err) => { outMsg = err.message; renderOutputs(); });
});
document.addEventListener('click', (e) => {
  if (isOutOpen() && !outEl.contains(e.target)) closeOutputs();
});

/** Colourful generated cover for a station without song cover and logo (same as the visualization). */
function radioCoverFallback(radio) {
  const split = splitStreamTitle(radio.title);
  return generateCover({
    seed: `radio:${radio.name}`, kicker: radio.name, title: split?.title ?? radio.title ?? radio.name,
    artist: split?.artist ?? (radio.title ? '' : tText('radio.live')), live: true,
  });
}

// ---------- visualization ----------

/** What the full-screen visualization shows; null when nothing plays. */
function visualInfo() {
  if (chan.tuned) {
    const tr = chan.slot?.track;
    if (!tr) return null;
    return {
      // reading the levels would route the sound through Web Audio and add a delay of its own
      playing: chan.on, canAnalyse: false, simReason: 'channel', kind: 'track', key: `channel:${chan.slot.id}`,
      title: tr.title, artist: artistName(tr.artist), album: tr.album, genre: tr.genre ? genreName(tr.genre) : '',
      coverUrl: tr.hasCover ? coverUrl(tr.albumId) : null, bpm: tr.bpm, position: () => chan.position,
    };
  }
  const zone = player.zone;
  const local = player.isOutput && !zone;
  // real audio levels only where this browser plays the sound itself; never on iOS (see visual.js)
  const simReason = zone ? 'zone' : !player.isOutput ? 'remote' : !canSetVolume ? 'ios' : null;
  // another device plays: we cannot see its pause state, so the animation keeps running
  const base = { playing: zone ? zone.playing : (local ? player.playing : true), canAnalyse: !simReason, simReason };
  const radio = player.radio;
  if (radio) {
    return {
      ...base, kind: 'radio', key: `radio:${radio.id}:${radio.title || ''}:${radio.cover || ''}`,
      station: radio.name, stationLogo: radio.favicon, title: radio.title, coverUrl: radio.cover, bpm: null,
    };
  }
  const item = player.current;
  if (!item) return null;
  const tr = item.track;
  return {
    ...base,
    kind: 'track',
    key: `item:${item.id}`,
    title: tr.title,
    artist: artistName(tr.artist),
    album: tr.album,
    genre: tr.genre ? genreName(tr.genre) : '',
    coverUrl: tr.hasCover ? coverUrl(tr.albumId) : null,
    bpm: tr.bpm,
    position: local ? () => {
      const el = player.el;
      return Number.isFinite(el.duration) && el.duration > 0 ? { cur: el.currentTime, dur: el.duration } : null;
    } : null,
  };
}

vis = createVisualizer({
  elements,
  info: visualInfo,
  actions: { toggle: () => player.toggle(), next: () => player.next(), prev: () => player.prev() },
  text: tText,
});
$('#btn-vis').addEventListener('click', () => vis.open());

// already on the page the cover leads to: show the current item instead of doing nothing
$('#np-link').addEventListener('click', (e) => {
  if (location.hash === $('#np-link').getAttribute('href')) {
    e.preventDefault();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
});

seek.addEventListener('input', () => { seeking = true; });
seek.addEventListener('change', () => {
  const el = player.el;
  if (Number.isFinite(el.duration)) el.currentTime = (seek.value / 1000) * el.duration;
  seeking = false;
});

const setPlaying = (on) => {
  playerEl.classList.toggle('playing', on);
  $('#btn-play').setAttribute('aria-label', tText(on ? 'player.pause' : 'player.play'));
  $('#vis-play').setAttribute('aria-label', tText(on ? 'player.pause' : 'player.play'));
  vis?.update();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
};

let lastSave = 0;
for (const el of elements) {
  const isActive = () => el === player.el;
  el.addEventListener('timeupdate', () => {
    if (!isActive()) return;
    if (player.radio) return; // live: no position, no fading, no trimming
    if (!seeking && Number.isFinite(el.duration) && el.duration > 0) seek.value = Math.round((el.currentTime / el.duration) * 1000);
    $('#np-time').textContent = `${fmtTime(el.currentTime)} / ${fmtTime(el.duration)}`;
    player.maybeCrossfade();
    // trimmed end: skip trailing silence found by the analysis
    const endSec = player.current?.track.endSec;
    if (!crossfadeSeconds() && endSec > 0 && el.duration - endSec > 1.5 && el.currentTime >= endSec && !el.paused) player.advance();
    if (Date.now() - lastSave > 5000) {
      lastSave = Date.now();
      localStorage.setItem(POS_KEY, JSON.stringify({ item: player.loadedItem, position: el.currentTime }));
      player.updatePosition();
    }
  });
  el.addEventListener('play', () => { if (isActive()) setPlaying(true); });
  el.addEventListener('playing', () => { if (isActive() && player.radio) player.radioRetries = 0; });
  el.addEventListener('pause', () => { if (isActive()) setPlaying(false); });
  el.addEventListener('loadedmetadata', () => { if (isActive()) player.updatePosition(); });
  el.addEventListener('ended', () => {
    if (!isActive()) return;
    if (player.radio) { player.retryRadio(); return; } // the station dropped the connection
    localStorage.removeItem(POS_KEY);
    player.advance();
  });
  el.addEventListener('error', () => {
    if (!el.getAttribute('src')) return;
    if (!isActive()) { player.dropPreload(); return; } // a broken next file: load it normally later
    if (player.radio) { player.retryRadio(); return; }
    // skip broken files instead of getting stuck
    if (player.isOutput && player.current) setTimeout(() => { player.autoplay = true; player.next(); }, 800);
  });
}

if ('mediaSession' in navigator) {
  const handlers = {
    play: () => player.toggle(),
    pause: () => { if (chan.tuned) { chan.pause(); return; } player.el.pause(); if (player.fading) player.idle.pause(); },
    stop: () => player.stop(),
    previoustrack: () => player.prev(),
    nexttrack: () => { player.autoplay = true; player.next(); },
    seekbackward: (d) => { if (chan.tuned) return; player.el.currentTime = Math.max(0, player.el.currentTime - (d.seekOffset || 10)); },
    seekforward: (d) => { if (chan.tuned) return; player.el.currentTime = Math.min(player.el.duration || 0, player.el.currentTime + (d.seekOffset || 10)); },
    seekto: (d) => { if (chan.tuned) return; player.el.currentTime = d.seekTime; player.updatePosition(); },
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* not supported */ }
  }
}

// ---------- shared view pieces ----------
const ICON = {
  next: '<svg viewBox="0 0 24 24"><path d="M3 6h12v2H3zm0 5h12v2H3zm0 5h8v2H3zm13-3 6 4-6 4z"/></svg>',
  add: '<svg viewBox="0 0 24 24"><path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path d="m12 7-6 6 1.4 1.4L12 9.8l4.6 4.6L18 13z"/></svg>',
  down: '<svg viewBox="0 0 24 24"><path d="m12 17 6-6-1.4-1.4-4.6 4.6-4.6-4.6L6 11z"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6z"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4 17.2V20h2.8L17.6 9.2l-2.8-2.8zM19.7 7.1a1 1 0 0 0 0-1.4l-1.4-1.4a1 1 0 0 0-1.4 0l-1.1 1.1 2.8 2.8z"/></svg>',
  ok: '<svg viewBox="0 0 24 24"><path d="m9 16.2-3.5-3.5L4 14.2l5 5 11-11-1.4-1.4z"/></svg>',
};
const iconBtn = (icon, label, attrs) => `<button class="icon-btn small" aria-label="${esc(tText(label))}" title="${esc(tText(label))}" ${attrs}>${ICON[icon]}</button>`;

function trackRows(tracks, { showArtist = true, numbers = true, thumbs = false, actions = true } = {}) {
  const curId = player.current?.track.id;
  return `<ul class="list">${tracks.map((tr, i) => `
    <li class="track${curId === tr.id ? ' current' : ''}">
      <button class="row" data-play-index="${i}">
        ${thumbs ? art(tr.albumId, tr.hasCover, tr.album, 'thumb art') : `<span class="no">${numbers ? (tr.trackNo ?? i + 1) : ''}</span>`}
        <span class="main"><div>${esc(tr.title)}</div>${showArtist ? `<div class="sub">${esc(artistName(tr.artist))}${thumbs ? ` · ${esc(tr.album)}` : ''}</div>` : ''}</span>
        <span class="dur">${tr.duration ? fmtTime(tr.duration) : ''}</span>
      </button>
      ${actions ? `<span class="row-actions">${iconBtn('next', 'track.next', `data-next="${tr.id}"`)}${iconBtn('add', 'track.append', `data-append="${tr.id}"`)}</span>` : ''}
    </li>`).join('')}</ul>`;
}

function bindTrackRows(tracks) {
  $$('[data-play-index]', view).forEach((el) => el.addEventListener('click', () => player.start(queue.play(tracks.map((x) => x.id), Number(el.dataset.playIndex)))));
  $$('[data-next]', view).forEach((el) => el.addEventListener('click', () => queue.add([Number(el.dataset.next)], 'next').then(() => flash(el))));
  $$('[data-append]', view).forEach((el) => el.addEventListener('click', () => queue.add([Number(el.dataset.append)]).then(() => flash(el))));
}

function flash(el) {
  el.classList.add('done');
  setTimeout(() => el.classList.remove('done'), 900);
}

const albumCards = (albums) => `<div class="grid">${albums.map((a) => `
  <a class="card" href="#/album/${a.id}">
    ${art(a.id, a.hasCover, a.title)}
    <div class="t1">${esc(a.title)}</div>
    <div class="t2">${esc(artistName(a.artist))}${a.year ? ` · ${a.year}` : ''}</div>
  </a>`).join('')}</div>`;

const genreTiles = (genres) => `<div class="tiles">${genres.map((g) => `
  <a class="tile" href="#/genre/${enc(g.name)}" style="${hueBg(g.name)}">
    <b>${esc(genreName(g.name))}</b><span>${t('count.albumsTracks', { albums: g.albumCount, tracks: g.trackCount })}</span>
  </a>`).join('')}</div>`;

const artistChips = (artists) => `<div class="chips">${artists.map((a) => `<a class="chip" href="#/artist/${enc(a.name)}">${esc(artistName(a.name))}</a>`).join('')}</div>`;

/** Starts an endless station: one random track, then the auto queue keeps going. */
async function startStation(genre) {
  await api('/queue/auto', { method: 'PUT', body: genre ? { mode: 'genre', genres: [genre] } : { mode: 'track', genres: [] } });
  const [first] = await api(`/tracks?${genre ? `genre=${enc(genre)}&` : ''}shuffle=1&limit=1`);
  if (first) await player.start(queue.play([first.id]));
}

function emptyLibrary(stats) {
  const running = stats.scan?.running;
  return `<div class="empty">
    <h1>${t(running ? 'library.scanning' : 'library.empty')}</h1>
    <p>${running ? t('library.scanned', { n: stats.scan.scanned }) : t('library.emptyHint')}</p>
    <button class="btn primary" data-action="scan">${t('library.rescan')}</button>
  </div>`;
}

function bindCommon() {
  $$('[data-action="scan"]', view).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    b.textContent = tText('library.rescanning');
    await api('/scan', { method: 'POST' });
    const poll = setInterval(async () => {
      if (!(await api('/scan')).running) { clearInterval(poll); route(); }
    }, 1500);
  }));
  $$('[data-station]', view).forEach((b) => b.addEventListener('click', () => startStation(b.dataset.station || null)));
}

// ---------- channels ----------
const suggestionName = (s) => (s.kind === 'decade' ? tText('channels.decade', { decade: s.value }) : genreName(s.value));

function channelsHtml(list, suggestions) {
  return `
    <div class="section-head first"><h1>${t('nav.channels')}</h1><a class="btn" href="#/channels/new">${t('channels.new')}</a></div>
    <p class="muted">${t('channels.hint')}</p>
    ${list.length ? `<ul class="list channels">${list.map((c) => `
      <li class="track channel" data-channel="${c.id}">
        <button class="row" data-tune="${c.id}" aria-label="${esc(tText('channels.tune', { name: c.name }))}">
          <span class="ch-no" style="${hueBg(c.name)}">${c.number}</span>
          <span class="main"><div class="ch-name">${esc(c.name)}</div>
            <div class="sub">${c.current ? `${esc(c.current.track.title)} · ${esc(artistName(c.current.track.artist))}` : t('channels.empty')}</div></span>
          ${c.listeners ? `<span class="badge">${t(c.listeners === 1 ? 'channels.listener' : 'channels.listeners', { n: c.listeners })}</span>` : ''}
        </button>
        <span class="row-actions"><a class="icon-btn small" href="#/channels/${c.id}" aria-label="${esc(tText('channels.edit', { name: c.name }))}" title="${esc(tText('channels.edit', { name: c.name }))}">${ICON.edit}</a></span>
      </li>`).join('')}</ul>
      <p id="channel-sync" class="ch-sync" role="status" hidden></p>
      <details class="ch-trim"><summary>${t('channels.trim')}</summary>
        <p class="muted small">${t('channels.trimHint')}</p>
        <div class="trim-row"><input type="range" id="trim" min="${-TRIM_MAX}" max="${TRIM_MAX}" step="10" value="${chan.trim}" aria-label="${esc(tText('channels.trim'))}">
          <output id="trim-value" for="trim"></output><button class="btn" id="trim-reset" type="button">${t('channels.trimReset')}</button></div>
      </details>`
    : `<p class="muted">${t('channels.none')}</p>`}
    ${suggestions.length ? `<h2>${t('channels.suggestions')}</h2><div class="chips">${suggestions.map((s, i) => `
      <button class="chip" data-suggest="${i}">+ ${esc(suggestionName(s))} <span class="muted">${t('album.tracks', { n: s.tracks })}</span></button>`).join('')}</div>` : ''}
    <p id="channel-msg" class="warn" role="alert" hidden></p>`;
}

function bindChannels(suggestions) {
  const fail = (e) => { const m = $('#channel-msg'); if (m) { m.hidden = false; m.textContent = e.message; } };
  $$('[data-tune]', view).forEach((b) => b.addEventListener('click', () => {
    const id = Number(b.dataset.tune);
    (chan.tuned === id ? chan.toggle() : chan.tune(id)).catch(fail);
  }));
  $$('[data-suggest]', view).forEach((b) => b.addEventListener('click', async () => {
    const s = suggestions[Number(b.dataset.suggest)];
    b.disabled = true;
    try { await api('/channels', { method: 'POST', body: { name: suggestionName(s), config: s.config } }); route(); } catch (e) { fail(e); }
  }));
  const range = $('#trim');
  const show = () => { $('#trim-value').textContent = `${range.value > 0 ? '+' : ''}${range.value} ms`; };
  if (range) {
    show();
    range.addEventListener('input', () => { chan.setTrim(Number(range.value)); show(); });
    $('#trim-reset').addEventListener('click', () => { range.value = 0; chan.setTrim(0); show(); });
  }
  renderChannelStatus();
}

async function channelForm(arg) {
  const [list, genres] = await Promise.all([api('/channels'), api('/genres')]);
  const c = arg === 'new' ? null : list.find((x) => x.id === Number(arg));
  if (!c && arg !== 'new') { location.hash = '#/channels'; return ''; }
  const cfg_ = c?.config ?? { genres: [], artists: [], order: 'shuffle', noRepeatHours: 8, artistGap: 3, skip: 'dj' };
  const picked = new Set(cfg_.genres.map((g) => g.toLowerCase()));
  const options = (name, values) => `<select name="${name}">${values.map((v) => `<option value="${v}"${cfg_[name] === v ? ' selected' : ''}>${t(`channels.${name}.${v}`)}</option>`).join('')}</select>`;
  const num = (key, name, min, max, value) => `<label class="num"><span>${t(key)}</span><input type="number" name="${name}" min="${min}" max="${max}" value="${value ?? ''}"></label>`;
  const html = `
    <h1>${c ? t('channels.edit', { name: c.name }) : t('channels.new')}</h1>
    <form id="channel-form" class="panel channel-form">
      <label class="text"><span>${t('channels.name')}</span><input type="text" name="name" required maxlength="80" value="${esc(c?.name ?? '')}"></label>
      ${num('channels.number', 'number', 1, 9999, c?.number)}
      <h2>${t('channels.content')}</h2>
      <p class="muted small">${t('channels.contentHint')}</p>
      <fieldset><legend>${t('nav.genres')}</legend>
        ${genres.length > 8 ? `<input type="search" id="genre-filter" class="filter" placeholder="${esc(tText('auto.genreFilter'))}" aria-label="${esc(tText('auto.genreFilter'))}" autocomplete="off">` : ''}
        <div class="chips" id="genre-chips">${genres.map((g) => `<label class="chip check" data-genre="${esc(genreName(g.name))} ${esc(g.name)}"><input type="checkbox" name="genres" value="${esc(g.name)}"${picked.has(g.name.toLowerCase()) ? ' checked' : ''}> ${esc(genreName(g.name))}</label>`).join('')}</div>
        <p class="muted small" id="genre-none" hidden>${t('auto.genreNone')}</p>
      </fieldset>
      <label class="text"><span>${t('channels.artists')}</span><input type="text" name="artists" value="${esc(cfg_.artists.join('; '))}" placeholder="${esc(tText('channels.artistsHint'))}"></label>
      ${num('channels.yearFrom', 'yearFrom', 1000, 3000, cfg_.yearFrom)}
      ${num('channels.yearTo', 'yearTo', 1000, 3000, cfg_.yearTo)}
      <p id="channel-preview" class="ch-preview" role="status"></p>
      <h2>${t('channels.playback')}</h2>
      <label class="sel"><span>${t('channels.order')}</span>${options('order', ['shuffle', 'sequential'])}</label>
      <div id="shuffle-options">${num('auto.historyHours', 'noRepeatHours', 0, 720, cfg_.noRepeatHours)}${num('auto.artistGap', 'artistGap', 0, 50, cfg_.artistGap)}</div>
      <label class="sel"><span>${t('channels.skip')}</span>${options('skip', ['dj', 'off'])}</label>
      <div class="actions">
        <button class="btn primary" type="submit">${t('settings.save')}</button>
        <a class="btn" href="#/channels">${t('channels.cancel')}</a>
        ${c ? `<button class="btn" type="button" id="channel-delete">${t('channels.delete')}</button>` : ''}
      </div>
      <p id="channel-msg" class="warn" role="alert" hidden></p>
    </form>`;
  return { html, after: () => bindChannelForm(c) };
}

function bindChannelForm(c) {
  const form = $('#channel-form');
  bindGenreFilter();
  const read = () => {
    const f = new FormData(form);
    return {
      name: f.get('name'), number: f.get('number') || null,
      config: {
        genres: f.getAll('genres'), artists: f.get('artists').split(';').map((x) => x.trim()).filter(Boolean),
        ...Object.fromEntries(['yearFrom', 'yearTo', 'noRepeatHours', 'artistGap', 'order', 'skip'].map((k) => [k, f.get(k)])),
      },
    };
  };
  let run = 0;
  const preview = async () => {
    const mine = ++run;
    $('#shuffle-options').hidden = form.elements.order.value !== 'shuffle';
    const p = await api('/channels/preview', { method: 'POST', body: read().config }).catch(() => null);
    if (mine !== run || !p || !$('#channel-preview')) return;
    $('#channel-preview').textContent = p.tracks ? tText('channels.preview', { tracks: p.tracks, artists: p.artists, hours: p.hours < 10 ? p.hours.toFixed(1).replace('.', lang === 'de' ? ',' : '.') : Math.round(p.hours) }) : tText('channels.empty');
  };
  let timer;
  form.addEventListener('input', (e) => { if (e.target.id !== 'genre-filter') { clearTimeout(timer); timer = setTimeout(preview, 250); } });
  preview();
  const fail = (e) => { $('#channel-msg').hidden = false; $('#channel-msg').textContent = e.status === 409 ? tText('channels.numberTaken') : e.message; };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api(c ? `/channels/${c.id}` : '/channels', { method: c ? 'PUT' : 'POST', body: read() });
      location.hash = '#/channels';
    } catch (err) { fail(err); }
  });
  // asks once more on the button itself instead of opening a dialog, which would stop the page
  const del = $('#channel-delete');
  del?.addEventListener('click', async () => {
    if (!del.classList.contains('sure')) { del.classList.add('sure'); del.textContent = tText('channels.deleteSure'); return; }
    try {
      await api(`/channels/${c.id}`, { method: 'DELETE' });
      if (chan.tuned === c.id) chan.leave();
      location.hash = '#/channels';
    } catch (err) { fail(err); }
  });
}

// ---------- internet radio ----------
const radioSearch = { q: '', results: null, error: '' };

const stationLogo = (s) => s.favicon
  ? `<img class="art station-logo" src="${esc(s.favicon)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback="${esc(initials(s.name))}" data-style="${esc(hueBg(s.name))}">`
  : `<div class="art ph" style="${hueBg(s.name)}" aria-hidden="true">${esc(initials(s.name))}</div>`;

const stationMeta = (s) => [s.country, s.codec && `${s.codec}${s.bitrate ? ` ${s.bitrate} kbit/s` : ''}`, s.tags?.split(',').slice(0, 3).join(', ')].filter(Boolean).map(esc).join(' · ');

function radioHtml(stations) {
  const playing = player.radio?.id;
  const saved = stations.length
    ? `<div class="grid">${stations.map((s) => `
      <div class="card station${playing === s.id ? ' current' : ''}">
        <button class="station-play" data-radio-play="${s.id}" aria-label="${esc(tText('radio.play', { name: s.name }))}">
          ${stationLogo(s)}
          <div class="t1">${esc(s.name)}</div>
          <div class="t2">${stationMeta(s) || '&nbsp;'}</div>
        </button>
        ${iconBtn('remove', 'radio.remove', `data-radio-del="${s.id}"`)}
      </div>`).join('')}</div>`
    : `<p class="muted">${t('radio.none')}</p>`;
  const results = radioSearch.results;
  const savedUuids = new Set(stations.map((s) => s.uuid).filter(Boolean));
  return `
    <h1>${t('nav.radio')}</h1>
    ${saved}
    <h2>${t('radio.find')}</h2>
    <p class="muted">${t('radio.findHint')}</p>
    <form class="field" id="radio-search">
      <input type="search" id="radio-q" value="${esc(radioSearch.q)}" placeholder="${esc(tText('radio.searchPlaceholder'))}" aria-label="${esc(tText('radio.find'))}">
      <button class="btn primary" type="submit">${t('radio.search')}</button>
    </form>
    ${radioSearch.error ? `<p class="warn">${esc(radioSearch.error)}</p>` : ''}
    ${results ? (results.length ? `<ul class="list">${results.map((s, i) => `
      <li class="track">
        <button class="row" data-result-play="${i}">
          ${stationLogo({ ...s, favicon: s.favicon }).replace('class="art', 'class="thumb art')}
          <span class="main"><div>${esc(s.name)}</div><div class="sub">${stationMeta(s)}</div></span>
        </button>
        <span class="row-actions">${savedUuids.has(s.uuid) ? iconBtn('ok', 'radio.saved', 'disabled') : iconBtn('add', 'radio.add', `data-result-add="${i}"`)}</span>
      </li>`).join('')}</ul>` : `<p class="muted">${t('radio.noResults')}</p>`) : ''}
    <details class="radio-manual">
      <summary>${t('radio.manual')}</summary>
      <form id="radio-add" class="stack">
        <input type="text" id="radio-name" required placeholder="${esc(tText('radio.name'))}" aria-label="${esc(tText('radio.name'))}">
        <input type="url" id="radio-url" required inputmode="url" placeholder="https://… (.mp3, .aac, .pls, .m3u)" aria-label="${esc(tText('radio.url'))}">
        <button class="btn primary" type="submit">${t('radio.add')}</button>
        <p id="radio-add-msg" class="warn" hidden></p>
      </form>
    </details>`;
}

function bindRadio() {
  $$('img.station-logo', view).forEach((img) => img.addEventListener('error', () => {
    const ph = document.createElement('div');
    ph.className = `${img.className.replace('station-logo', '')} ph`;
    ph.style.cssText = img.dataset.style; // dark gradient, so the white initials stay readable
    ph.setAttribute('aria-hidden', 'true');
    ph.textContent = img.dataset.fallback;
    img.replaceWith(ph);
  }));
  const playStation = (id) => player.start(api(`/radio/${id}/play`, { method: 'POST' }).then(setState));
  $$('[data-radio-play]', view).forEach((b) => b.addEventListener('click', () => playStation(b.dataset.radioPlay).then(route)));
  $$('[data-radio-del]', view).forEach((b) => b.addEventListener('click', async () => {
    await api(`/radio/${b.dataset.radioDel}`, { method: 'DELETE' });
    route();
  }));
  const addResult = (i) => api('/radio', { method: 'POST', body: radioSearch.results[i] });
  $$('[data-result-add]', view).forEach((b) => b.addEventListener('click', async () => { await addResult(Number(b.dataset.resultAdd)); route(); }));
  $$('[data-result-play]', view).forEach((b) => b.addEventListener('click', async () => {
    const s = await addResult(Number(b.dataset.resultPlay));
    await playStation(s.id);
    route();
  }));
  $('#radio-search').addEventListener('submit', async (e) => {
    e.preventDefault();
    radioSearch.q = $('#radio-q').value.trim();
    radioSearch.error = '';
    try {
      radioSearch.results = radioSearch.q ? await api(`/radio/search?q=${enc(radioSearch.q)}`) : null;
    } catch (err) {
      radioSearch.results = null;
      radioSearch.error = tText('radio.catalogueDown');
    }
    route();
  });
  $('#radio-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/radio', { method: 'POST', body: { name: $('#radio-name').value, url: $('#radio-url').value } });
      route();
    } catch (err) {
      $('#radio-add-msg').hidden = false;
      $('#radio-add-msg').textContent = err.message;
    }
  });
}

// ---------- AirPlay speakers ----------
function speakersHtml(a) {
  if (!a.available) return `<h1>${t('nav.speakers')}</h1><p class="muted">${t('speakers.notSetUp')}</p>`;
  const list = a.speakers.length
    ? `<ul class="list speakers">${a.speakers.map((s) => `
      <li class="speaker${s.selected ? ' on' : ''}">
        <button class="chip${s.selected ? ' active' : ''}" data-spk-toggle="${esc(s.id)}" aria-pressed="${s.selected}">${t(s.selected ? 'speakers.on' : 'speakers.off')}</button>
        <span class="main"><div>${esc(s.name)}</div>${s.needsPin ? `<div class="sub warn-text">${t('speakers.needsPin')}</div>` : ''}</span>
        <input type="range" min="0" max="100" value="${s.volume}" data-spk-volume="${esc(s.id)}" aria-label="${esc(tText('speakers.volume', { name: s.name }))}">
        ${s.needsPin ? `<form class="pin" data-spk-pin="${esc(s.id)}"><input type="text" inputmode="numeric" maxlength="8" placeholder="PIN" aria-label="${esc(tText('speakers.pin', { name: s.name }))}"><button class="btn" type="submit">${t('speakers.pair')}</button></form>` : ''}
      </li>`).join('')}</ul>`
    : a.error ? '' : `<p class="muted">${t('speakers.none')}</p>`;
  return `
    <h1>${t('nav.speakers')}</h1>
    <p class="muted">${t('speakers.hint')}</p>
    <div class="actions">
      ${a.active
        ? `<span class="badge on-air">${t(a.playing ? 'speakers.playing' : 'speakers.paused')}</span><button class="btn" data-zone="stop">${t('speakers.stop')}</button>`
        : `<button class="btn primary" data-zone="start"${a.speakers.some((s) => s.selected) ? '' : ' disabled'}>${t('speakers.start')}</button>`}
      <button class="btn" data-zone="refresh">${t('speakers.refresh')}</button>
    </div>
    ${a.error
    ? `<div class="warn"><p>${t('speakers.unreachable')}</p><p><code>${esc(a.error)}</code></p><p>${t('speakers.logsHint')}</p></div>`
    : `<p class="muted">${t('speakers.status', { version: a.owntone?.version ?? '?', url: a.owntone?.url ?? '' })}</p>`}
    ${!a.active && !a.speakers.some((s) => s.selected) && a.speakers.length ? `<p class="muted">${t('speakers.pickFirst')}</p>` : ''}
    ${list}
    <h2>${t('settings.crossfade')}</h2>
    <p class="muted">${t('speakers.crossfadeHint')}</p>
    <div class="chips">${FADE_CHOICES.map((sec) => `<button class="chip${sec === a.crossfade ? ' active' : ''}" data-zone-fade="${sec}">${sec ? t('settings.crossfadeSeconds', { n: sec }) : t('settings.crossfadeOff')}</button>`).join('')}</div>
    <p id="spk-msg" class="warn" role="status" hidden></p>`;
}

function bindSpeakers() {
  const msg = (text) => { const el = $('#spk-msg'); if (el) { el.hidden = !text; el.textContent = text || ''; } };
  const run = async (fn, { reload = true } = {}) => {
    try { await fn(); if (reload) route(); } catch (e) { msg(e.message); }
  };
  $$('[data-zone]', view).forEach((b) => b.addEventListener('click', () => run(async () => {
    if (b.dataset.zone === 'refresh') return;
    b.disabled = true;
    await api(`/airplay/${b.dataset.zone}`, { method: 'POST' });
  })));
  $$('[data-spk-toggle]', view).forEach((b) => b.addEventListener('click', () => run(() =>
    api(`/airplay/speakers/${enc(b.dataset.spkToggle)}`, { method: 'PUT', body: { selected: b.getAttribute('aria-pressed') !== 'true' } }))));
  $$('[data-spk-volume]', view).forEach((r) => r.addEventListener('change', () => run(() =>
    api(`/airplay/speakers/${enc(r.dataset.spkVolume)}`, { method: 'PUT', body: { volume: Number(r.value) } }), { reload: false })));
  $$('[data-spk-pin]', view).forEach((f) => f.addEventListener('submit', (e) => {
    e.preventDefault();
    run(() => api(`/airplay/speakers/${enc(f.dataset.spkPin)}`, { method: 'PUT', body: { pin: $('input', f).value, selected: true } }));
  }));
  $$('[data-zone-fade]', view).forEach((b) => b.addEventListener('click', () => run(() =>
    api('/airplay/settings', { method: 'PUT', body: { crossfade: Number(b.dataset.zoneFade) } }))));
}

// ---------- views ----------
const views = {
  async home() {
    const [stats, genres] = await Promise.all([api('/stats'), api('/genres')]);
    if (!stats.tracks) return emptyLibrary(stats);
    return `
      <h1>${t('home.hello')}</h1>
      <p class="muted">${t('home.stats', stats)}</p>
      <div class="actions"><button class="btn primary" data-station="">${t('home.shuffleAll')}</button></div>
      <h2>${t('home.stations')}</h2>
      ${genreTiles(genres)}`;
  },

  async genres() {
    const genres = await api('/genres');
    return `<h1>${t('nav.genres')}</h1>${genres.length ? genreTiles(genres) : `<p class="empty">${t('library.none')}</p>`}`;
  },

  async genre(name) {
    const [artists, albums] = await Promise.all([api(`/artists?genre=${enc(name)}`), api(`/albums?genre=${enc(name)}`)]);
    return `
      <h1>${esc(genreName(name))}</h1>
      <div class="actions"><button class="btn primary" data-station="${esc(name)}">${t('genre.start', { genre: genreName(name) })}</button></div>
      <h2>${t('nav.artists')}</h2>${artistChips(artists)}
      <h2>${t('nav.albums')}</h2>${albumCards(albums)}`;
  },

  async artists() {
    const artists = await api('/artists');
    return `<h1>${t('nav.artists')}</h1><ul class="list">${artists.map((a) => `
      <li><a class="row" href="#/artist/${enc(a.name)}">
        ${art(a.coverAlbumId, !!a.coverAlbumId, a.name, 'thumb art')}
        <span class="main"><div>${esc(artistName(a.name))}</div><div class="sub">${t('count.albumsTracks', { albums: a.albumCount, tracks: a.trackCount })}</div></span>
      </a></li>`).join('')}</ul>`;
  },

  async artist(name) {
    const albums = await api(`/albums?artist=${enc(name)}`);
    return {
      html: `<h1>${esc(artistName(name))}</h1>
        <div class="actions"><button class="btn primary" data-shuffle-artist>${t('artist.shuffle')}</button></div>
        ${albumCards(albums)}`,
      after() {
        $('[data-shuffle-artist]', view).addEventListener('click', async () => {
          const tracks = await api(`/tracks?artist=${enc(name)}&shuffle=1&limit=500`);
          player.start(queue.play(tracks.map((x) => x.id)));
        });
      },
    };
  },

  async albums() {
    const albums = await api('/albums');
    return `<h1>${t('nav.albums')}</h1>${albums.length ? albumCards(albums) : `<p class="empty">${t('library.none')}</p>`}`;
  },

  async album(id) {
    const a = await api(`/albums/${Number(id)}`);
    const total = a.tracks.reduce((s, x) => s + (x.duration || 0), 0);
    const ids = a.tracks.map((x) => x.id);
    return {
      html: `
        <div class="album-head">
          ${art(a.id, a.hasCover, a.title)}
          <div class="meta">
            <h1>${esc(a.title)}</h1>
            <p class="muted"><a href="#/artist/${enc(a.artist)}">${esc(artistName(a.artist))}</a>${a.year ? ` · ${a.year}` : ''} · ${t('album.tracks', { n: a.trackCount })}${total ? ` · ${fmtTime(total)}` : ''}</p>
          </div>
        </div>
        <div class="actions">
          <button class="btn primary" data-all="play">${t('album.play')}</button>
          <button class="btn" data-all="shuffle">${t('album.shuffle')}</button>
          <button class="btn" data-all="next">${t('album.next')}</button>
          <button class="btn" data-all="append">${t('album.append')}</button>
        </div>
        ${trackRows(a.tracks, { showArtist: a.tracks.some((x) => x.artist !== a.artist) })}`,
      tracks: a.tracks,
      after() {
        const act = {
          play: () => player.start(queue.play(ids)),
          shuffle: () => player.start(queue.play(shuffle(ids))),
          next: () => queue.add(ids, 'next'),
          append: () => queue.add(ids),
        };
        $$('[data-all]', view).forEach((b) => b.addEventListener('click', () => act[b.dataset.all]().then(() => flash(b))));
      },
    };
  },

  async search(q) {
    const r = await api(`/search?q=${enc(q)}`);
    if (!r.artists.length && !r.albums.length && !r.tracks.length) return `<p class="empty">${t('search.none', { q })}</p>`;
    return {
      html: `
        <h1>${t('search.title', { q })}</h1>
        ${r.artists.length ? `<h2>${t('nav.artists')}</h2>${artistChips(r.artists)}` : ''}
        ${r.albums.length ? `<h2>${t('nav.albums')}</h2>${albumCards(r.albums)}` : ''}
        ${r.tracks.length ? `<h2>${t('nav.tracks')}</h2>${trackRows(r.tracks, { thumbs: true })}` : ''}`,
      tracks: r.tracks,
    };
  },

  async speakers() {
    const a = await api('/airplay');
    return { html: speakersHtml(a), after: bindSpeakers };
  },

  async channels(arg) {
    if (arg) return channelForm(arg);
    const [list, suggestions] = await Promise.all([api('/channels'), api('/channels/suggestions')]);
    return { html: channelsHtml(list, suggestions), after: () => bindChannels(suggestions) };
  },

  async radio() {
    const stations = await api('/radio');
    return { html: radioHtml(stations), after: bindRadio };
  },

  async dj() {
    const [s, genres, address, stats] = await Promise.all([api('/queue'), api('/genres'), api('/address'), api('/stats')]);
    setState(s);
    return { html: djHtml(s, genres, address, stats.analysis), after: () => bindDj(genres), live: true };
  },

  async party() {
    const [s, address] = await Promise.all([api('/queue'), api('/address')]);
    setState(s);
    return { html: partyHtml(s, address), live: true };
  },

  async settings() {
    const [a, stats, v] = await Promise.all([api('/address'), api('/stats'), api('/version')]);
    const link = `<a class="link" href="/playlist.m3u">${esc(a.baseUrl)}/playlist.m3u</a>`;
    return {
      html: `
        <h1>${t('settings.title')}</h1>
        <h2>${t('settings.language')}</h2>
        <div class="chips">${Object.entries(LANGUAGES).map(([code, name]) => `<button class="chip${code === lang ? ' active' : ''}" data-lang="${code}">${name}</button>`).join('')}</div>
        <h2>${t('settings.crossfade')}</h2>
        <p class="muted">${t(canFade ? 'settings.crossfadeHint' : 'settings.crossfadeUnsupported')}</p>
        ${canFade ? `<div class="chips">${FADE_CHOICES.map((sec) => `<button class="chip${sec === crossfadeSeconds() ? ' active' : ''}" data-fade="${sec}">${sec ? t('settings.crossfadeSeconds', { n: sec }) : t('settings.crossfadeOff')}</button>`).join('')}</div>` : ''}
        <h2>${t('settings.address')}</h2>
        <p class="muted">${t('settings.addressHint')}</p>
        <p>${t('settings.current')}: <b>${esc(a.baseUrl)}</b> <span class="muted">(${t(`settings.source.${a.source}`)})</span></p>
        ${a.loopback ? `<p class="warn">${t('settings.loopback')}</p>` : ''}
        ${a.fromEnv ? `<p class="muted">${t('settings.envWins')}</p>` : ''}
        <form class="field" id="address-form">
          <input type="text" id="address" inputmode="url" placeholder="http://192.168.1.10:8420" value="${esc(a.saved)}" aria-label="${esc(tText('settings.address'))}">
          <button class="btn primary" type="submit">${t('settings.save')}</button>
        </form>
        <p id="address-msg" class="muted" role="status"></p>
        <h2>${t('settings.playlist')}</h2>
        <p class="muted">${t('settings.playlistHint', { link: raw(link) })}</p>
        <h2>${t('settings.library')}</h2>
        <p class="muted">${t('settings.lastScan', { tracks: stats.tracks, when: stats.scan.lastRun ? new Date(stats.scan.lastRun).toLocaleString(lang) : tText('settings.never') })}</p>
        <button class="btn" data-action="scan">${t('library.rescan')}</button>
        <h2>${t('settings.about')}</h2>
        <p class="muted">${t('settings.version', { version: v.version })}</p>`,
      after() {
        $$('[data-lang]', view).forEach((b) => b.addEventListener('click', () => setLanguage(b.dataset.lang)));
        $$('[data-fade]', view).forEach((b) => b.addEventListener('click', () => {
          localStorage.setItem(FADE_KEY, b.dataset.fade);
          $$('[data-fade]', view).forEach((x) => x.classList.toggle('active', x === b));
        }));
        $('#address-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          try {
            await api('/address', { method: 'PUT', body: { baseUrl: $('#address').value } });
            route();
          } catch (err) {
            $('#address-msg').textContent = err.message;
          }
        });
      },
    };
  },
};

// ---------- DJ panel ----------
function sourceBadge(item) {
  if (item.source === 'auto') return `<span class="badge">${t('source.auto')}</span>`;
  if (item.source === 'wish') return `<span class="badge wish">${t('source.wish', { name: item.requestedBy })}</span>`;
  return '';
}

function queueRow(item, i, total) {
  const tr = item.track;
  return `<li class="track" data-item="${item.id}">
    <button class="row" data-jump="${item.id}" title="${esc(tText('dj.playNow'))}">
      ${art(tr.albumId, tr.hasCover, tr.album, 'thumb art')}
      <span class="main"><div>${esc(tr.title)}</div><div class="sub">${esc(artistName(tr.artist))} · ${esc(tr.album)} ${sourceBadge(item)}</div></span>
      <span class="dur">${tr.duration ? fmtTime(tr.duration) : ''}</span>
    </button>
    <span class="row-actions">
      ${iconBtn('up', 'dj.up', `data-move="${item.id}" data-to="${i - 1}" ${i === 0 ? 'disabled' : ''}`)}
      ${iconBtn('down', 'dj.down', `data-move="${item.id}" data-to="${i + 1}" ${i === total - 1 ? 'disabled' : ''}`)}
      ${iconBtn('remove', 'dj.remove', `data-remove="${item.id}"`)}
    </span>
  </li>`;
}

function djQueueHtml(s) {
  const cur = s.current;
  return `
    <h2>${t('dj.nowPlaying')}</h2>
    ${cur ? `<div class="now">${art(cur.track.albumId, cur.track.hasCover, cur.track.album, 'thumb art')}
      <div class="main"><div><b>${esc(cur.track.title)}</b></div><div class="sub">${esc(artistName(cur.track.artist))} · ${esc(cur.track.album)} ${sourceBadge(cur)}</div></div></div>`
    : `<p class="muted">${t('dj.nothing')}</p>`}
    ${s.pending.length ? `<h2>${t('dj.wishes')}</h2><ul class="list">${s.pending.map((w) => `
      <li class="track"><span class="row static">${art(w.track.albumId, w.track.hasCover, w.track.album, 'thumb art')}
        <span class="main"><div>${esc(w.track.title)}</div><div class="sub">${esc(artistName(w.track.artist))} ${sourceBadge(w)}</div></span></span>
        <span class="row-actions">${iconBtn('ok', 'dj.approve', `data-approve="${w.id}"`)}${iconBtn('remove', 'dj.reject', `data-reject="${w.id}"`)}</span>
      </li>`).join('')}</ul>` : ''}
    <div class="section-head"><h2>${t('dj.upcoming')}</h2>${s.upcoming.length ? `<button class="btn" data-clear>${t('dj.clear')}</button>` : ''}</div>
    ${s.upcoming.length ? `<ul class="list">${s.upcoming.map((it, i) => queueRow(it, i, s.upcoming.length)).join('')}</ul>` : `<p class="muted">${t('dj.emptyQueue')}</p>`}
    ${s.history.length ? `<h2>${t('dj.history')}</h2>${trackRows(s.history.map((h) => h.track), { thumbs: true })}` : ''}`;
}

function djHtml(s, genres, address, analysis) {
  const a = s.auto;
  const num = (key, field, min, max) => `<label class="num"><span>${t(key)}</span><input type="number" name="${field}" min="${min}" max="${max}" value="${a[field]}"></label>`;
  const partyUrl = `${address.baseUrl}/wish`;
  return `
    <h1>${t('dj.title')}</h1>
    <div class="dj">
      <section id="dj-queue">${djQueueHtml(s)}</section>
      <aside>
        <form id="auto-form" class="panel">
          <h2>${t('auto.title')}</h2>
          <p class="muted">${t('auto.hint')}</p>
          <label class="sel"><span>${t('auto.mode')}</span>
            <select name="mode">${['off', 'track', 'album', 'top', 'genre'].map((m) => `<option value="${m}"${a.mode === m ? ' selected' : ''}>${t(`auto.mode.${m}`)}</option>`).join('')}</select>
          </label>
          <label class="sel"><span>${t('auto.transitions')}</span>
            <select name="transitions">${['off', 'normal', 'mix'].map((m) => `<option value="${m}"${a.transitions === m ? ' selected' : ''}>${t(`auto.transitions.${m}`)}</option>`).join('')}</select>
          </label>
          <p class="muted small">${analysis?.available === false ? t('auto.analysisOff')
            : analysis ? `${t('auto.analysis', { done: analysis.done, total: analysis.total })}${analysis.running ? ` · ${t('auto.analysisRunning')}` : ''}` : ''}</p>
          ${num('auto.queueLength', 'queueLength', 1, 20)}
          ${num('auto.tracksToAdd', 'tracksToAdd', 1, 20)}
          ${num('auto.historyHours', 'historyHours', 0, 720)}
          ${num('auto.artistGap', 'artistGap', 0, 50)}
          <fieldset><legend>${t('auto.genres')}</legend>
            ${genres.length > 8 ? `<input type="search" id="genre-filter" class="filter" placeholder="${esc(tText('auto.genreFilter'))}" aria-label="${esc(tText('auto.genreFilter'))}" autocomplete="off">` : ''}
            <div class="chips" id="genre-chips">
            ${genres.map((g) => `<label class="chip check" data-genre="${esc(genreName(g.name))} ${esc(g.name)}"><input type="checkbox" name="genres" value="${esc(g.name)}"${a.genres.some((x) => x.toLowerCase() === g.name.toLowerCase()) ? ' checked' : ''}> ${esc(genreName(g.name))}</label>`).join('')}
            </div>
            <p class="muted small" id="genre-none" hidden>${t('auto.genreNone')}</p>
          </fieldset>
          <label class="check"><input type="checkbox" name="singleAlbum"${a.singleAlbum ? ' checked' : ''}> ${t('auto.singleAlbum')}</label>
          <div class="actions"><button class="btn primary" type="submit">${t('auto.save')}</button><span class="muted" id="auto-msg" role="status"></span></div>
        </form>
        <form id="party-form" class="panel">
          <h2>${t('party.settings')}</h2>
          <label class="check"><input type="checkbox" name="enabled"${s.party.enabled ? ' checked' : ''}> ${t('party.enabled')}</label>
          <label class="check"><input type="checkbox" name="approval"${s.party.approval ? ' checked' : ''}> ${t('party.approval')}</label>
          <label class="num"><span>${t('party.max')}</span><input type="number" name="maxWishesPerGuest" min="1" max="50" value="${s.party.maxWishesPerGuest}"></label>
          <p class="muted">${t('party.link', { url: raw(`<a class="link" href="/wish">${esc(partyUrl)}</a>`) })}</p>
          ${s.party.enabled ? qrHtml(address) : ''}
        </form>
      </aside>
    </div>`;
}

function bindDjQueue() {
  const box = $('#dj-queue');
  if (!box) return;
  const call = (path, method = 'POST', body) => api(path, { method, body }).then(setState).catch((e) => console.warn(e));
  $$('[data-jump]', box).forEach((b) => b.addEventListener('click', () => player.start(call(`/queue/${b.dataset.jump}/play`))));
  $$('[data-move]', box).forEach((b) => b.addEventListener('click', () => call(`/queue/${b.dataset.move}/move`, 'POST', { index: Number(b.dataset.to) })));
  $$('[data-remove]', box).forEach((b) => b.addEventListener('click', () => call(`/queue/${b.dataset.remove}`, 'DELETE')));
  $$('[data-approve]', box).forEach((b) => b.addEventListener('click', () => call(`/queue/${b.dataset.approve}/approve`)));
  $$('[data-reject]', box).forEach((b) => b.addEventListener('click', () => call(`/queue/${b.dataset.reject}/reject`)));
  $('[data-clear]', box)?.addEventListener('click', () => call('/queue/clear'));
  const history = queue.state?.history.map((h) => h.track) ?? [];
  $$('[data-play-index]', box).forEach((el) => el.addEventListener('click', () => player.start(queue.play([history[Number(el.dataset.playIndex)].id]))));
  $$('[data-next]', box).forEach((el) => el.addEventListener('click', () => queue.add([Number(el.dataset.next)], 'next')));
  $$('[data-append]', box).forEach((el) => el.addEventListener('click', () => queue.add([Number(el.dataset.append)])));
}

/** Narrows the genre chips with the typo-tolerant search; chosen genres always stay visible. */
function bindGenreFilter() {
  const input = $('#genre-filter');
  if (!input) return;
  const box = $('#genre-chips');
  const original = $$('[data-genre]', box);
  input.addEventListener('input', () => {
    const q = input.value.trim();
    const scored = original.map((el) => ({ el, score: q ? matchScore(q, el.dataset.genre) : 1, on: $('input', el).checked }));
    for (const c of scored) c.el.hidden = !c.score && !c.on;
    // best matches first while filtering, the usual order otherwise
    const order = q ? [...scored].sort((x, y) => y.score - x.score) : scored;
    for (const c of order) box.append(c.el);
    $('#genre-none').hidden = scored.some((c) => c.score);
  });
  // Enter in the filter must not save the form
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
}

function bindDj() {
  bindDjQueue();
  bindGenreFilter();
  $('#auto-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = Object.fromEntries(['mode', 'transitions', 'queueLength', 'tracksToAdd', 'historyHours', 'artistGap'].map((k) => [k, f.get(k)]));
    body.genres = f.getAll('genres');
    body.singleAlbum = f.has('singleAlbum');
    await api('/queue/auto', { method: 'PUT', body });
    $('#auto-msg').textContent = tText('auto.saved');
  });
  $('#party-form').addEventListener('change', (e) => {
    const f = new FormData(e.currentTarget);
    const wasEnabled = queue.state?.party.enabled;
    api('/party', { method: 'PUT', body: { enabled: f.has('enabled'), approval: f.has('approval'), maxWishesPerGuest: Number(f.get('maxWishesPerGuest')) } })
      .then(() => { if (wasEnabled !== f.has('enabled')) route(); });
  });
}

// ---------- party page ----------

function partyNowHtml(s) {
  const cur = s.current;
  const next = s.upcoming.slice(0, 5);
  return `
    ${cur ? `<div class="party-now">${art(cur.track.albumId, cur.track.hasCover, cur.track.album, 'party-cover art')}
      <div><div class="party-title">${esc(cur.track.title)}</div><div class="party-artist">${esc(artistName(cur.track.artist))}</div>
      ${cur.source === 'wish' ? `<div class="badge wish">${t('source.wish', { name: cur.requestedBy })}</div>` : ''}</div></div>`
    : `<p class="muted">${t('dj.nothing')}</p>`}
    ${next.length ? `<h2>${t('party.next')}</h2><ol class="party-next">${next.map((it) => `<li><b>${esc(it.track.title)}</b> · ${esc(artistName(it.track.artist))} ${it.source === 'wish' ? sourceBadge(it) : ''}</li>`).join('')}</ol>` : ''}`;
}

function qrHtml(address) {
  const url = `${address.baseUrl}/wish`;
  return `<figure class="qr">
    <img src="/api/party/qr.svg" alt="${esc(tText('party.qrAlt'))}" width="220" height="220">
    <figcaption>${t('party.scan')}<br><a class="link" href="/wish">${esc(url)}</a></figcaption>
  </figure>`;
}

function partyHtml(s, address) {
  return `
    <div class="party-layout">
      <div id="party-now">${partyNowHtml(s)}</div>
      ${s.party.enabled ? qrHtml(address) : `<p class="muted">${t('party.off')}</p>`}
    </div>`;
}

/** Re-renders only the live parts of the DJ and party pages, keeping form input intact. */
function refreshLiveView() {
  const s = queue.state;
  if (!s) return;
  if ($('#dj-queue')) { $('#dj-queue').innerHTML = djQueueHtml(s); bindDjQueue(); }
  if ($('#party-now')) $('#party-now').innerHTML = partyNowHtml(s);
}

// ---------- router ----------
const currentRoute = () => location.hash.replace(/^#\/?/, '').split('/')[0] || 'home';

async function route() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [name, ...rest] = hash.split('/');
  const arg = rest.length ? decodeURIComponent(rest.join('/')) : undefined;
  const key = views[name] ? name : 'home';
  const tab = { genre: 'genres', artist: 'artists', album: 'albums', search: '' }[key] ?? key;
  $$('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  document.body.classList.toggle('party-mode', key === 'party');

  try {
    const out = await views[key](arg);
    const r = typeof out === 'string' ? { html: out } : out;
    view.innerHTML = r.html;
    if (r.tracks) bindTrackRows(r.tracks);
    bindCommon();
    r.after?.();
  } catch (e) {
    if (e.status === 401) return showLogin();
    view.innerHTML = `<div class="empty"><h1>${t('error.server')}</h1><p>${esc(e.message)}</p></div>`;
  }
}

function showLogin() {
  view.innerHTML = `<form class="empty login" id="login-form">
    <h1>${t('login.title')}</h1>
    <p class="muted">${t('login.hint')}</p>
    <input type="password" id="pin" inputmode="numeric" autocomplete="current-password" aria-label="${esc(tText('login.pin'))}" placeholder="${esc(tText('login.pin'))}">
    <button class="btn primary" type="submit">${t('login.submit')}</button>
    <p id="login-msg" class="warn" hidden></p>
    ${cfg?.party ? `<p class="muted">${t('login.guest')}</p><a class="btn" href="/wish">${t('login.toWish')}</a>` : ''}
  </form>`;
  $('#pin').focus();
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/login', { method: 'POST', body: { pin: $('#pin').value } });
      location.reload();
    } catch {
      $('#login-msg').hidden = false;
      $('#login-msg').textContent = tText('login.wrong');
    }
  });
}

// ---------- search ----------
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(() => { if (q.length >= 2) location.hash = `#/search/${enc(q)}`; }, 300);
});
$('#search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#search').value.trim();
  if (q) location.hash = `#/search/${enc(q)}`;
});

// ---------- start ----------
await initI18n();
applyI18n(document);
window.addEventListener('hashchange', () => { route(); window.scrollTo(0, 0); });
cfg = await fetch('/api/config').then((r) => r.json()).catch(() => ({ dj: true }));
if (cfg.dj) connectEvents();
outEl.hidden = !cfg.airplay;
route();
if (chan.tuned && cfg.dj) { channelChanged(); chan.peek(); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
