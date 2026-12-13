// Full-screen visualization of what is playing: the cover (or a generated one for radio and albums
// without art) and three audio visualizers coloured from the cover. Real audio levels come from a
// Web Audio AnalyserNode when this browser plays the sound itself; otherwise the animation is simulated.
import {
  hashString, seededRandom, css, extractColors, paletteFromColors, paletteFromSeed, coverGradient,
  splitStreamTitle, fitText, logBands, simulatedBands, simulatedWave, beatPulse,
} from './visual-core.js';

export const VIS_MODES = ['cover', 'bars', 'wave', 'particles'];
const MODE_KEY = 'homeradio.visual';
const SANS = '"Inter", "SF Pro Display", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const SERIF = '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif';
const COVER_SIZE = 640;

const $ = (s, el = document) => el.querySelector(s);

/** Last chosen mode for this device. */
export const savedMode = () => {
  const m = localStorage.getItem(MODE_KEY);
  return VIS_MODES.includes(m) ? m : 'cover';
};

// ---------- generated covers ----------

const generated = new Map(); // key → data URL

function setFont(ctx, font, spacing = 0) {
  ctx.font = font;
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${spacing}px`;
}

/**
 * Draws a cover from text: a deep gradient from the seed, a few quiet shapes and the title in large
 * type. White text only, on colours dark enough for a contrast of at least 4.5.
 */
export function generateCover({ seed, kicker, title, artist, live = false }) {
  const key = JSON.stringify([seed, kicker, title, artist, live]);
  if (generated.has(key)) return generated.get(key);
  const S = COVER_SIZE;
  const P = 56;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const g = coverGradient(seed);
  const rnd = seededRandom(hashString(seed));

  // background: angled gradient plus a soft glow
  const a = (g.angle * Math.PI) / 180;
  const lin = ctx.createLinearGradient(S / 2 - Math.cos(a) * S / 2, S / 2 - Math.sin(a) * S / 2, S / 2 + Math.cos(a) * S / 2, S / 2 + Math.sin(a) * S / 2);
  lin.addColorStop(0, css(g.from));
  lin.addColorStop(1, css(g.to));
  ctx.fillStyle = lin;
  ctx.fillRect(0, 0, S, S);
  const gx = S * (0.55 + rnd() * 0.4);
  const gy = S * (0.05 + rnd() * 0.35);
  const rad = ctx.createRadialGradient(gx, gy, 0, gx, gy, S * 0.75);
  rad.addColorStop(0, css(g.glow, 0.35));
  rad.addColorStop(1, css(g.glow, 0));
  ctx.fillStyle = rad;
  ctx.fillRect(0, 0, S, S);

  // quiet geometric shapes, never strong enough to hurt the text contrast
  ctx.strokeStyle = 'rgb(255 255 255 / .1)';
  ctx.fillStyle = 'rgb(255 255 255 / .05)';
  const style = hashString(`${seed}#style`) % 3;
  if (style === 0) {
    for (let i = 1; i <= 7; i++) { ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(gx, gy, i * 46, 0, Math.PI * 2); ctx.stroke(); }
  } else if (style === 1) {
    ctx.beginPath(); ctx.arc(S * (0.7 + rnd() * 0.2), S * (0.15 + rnd() * 0.2), S * 0.42, 0, Math.PI * 2); ctx.fill();
    ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(S * 0.15, S * 0.35, S * 0.22, 0, Math.PI * 2); ctx.stroke();
  } else {
    ctx.lineWidth = 18;
    for (let i = -2; i < 8; i++) { ctx.beginPath(); ctx.moveTo(i * 90, 0); ctx.lineTo(i * 90 + S * 0.6, S * 0.6); ctx.stroke(); }
  }

  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgb(0 0 0 / .3)';
  ctx.shadowBlur = 14;

  // kicker: small caps line at the top, with a dot for live radio
  let kx = P;
  if (live) { ctx.beginPath(); ctx.arc(P + 7, P + 1, 7, 0, Math.PI * 2); ctx.fill(); kx += 26; }
  setFont(ctx, `700 22px ${SANS}`, 3);
  const kick = fitText(String(kicker || '').toUpperCase(), (s, size) => { ctx.font = `700 ${size}px ${SANS}`; return ctx.measureText(s).width; }, S - P - kx, { maxLines: 1, max: 22, min: 16 });
  setFont(ctx, `700 ${kick.size}px ${SANS}`, 3);
  ctx.fillText(kick.lines[0] ?? '', kx, P + 8);
  ctx.fillRect(P, P + 30, 56, 4);

  // artist (serif italic) at the bottom, title (heavy sans) above it
  let y = S - P;
  if (artist) {
    const art = fitText(artist, (s, size) => { ctx.font = `italic 400 ${size}px ${SERIF}`; return ctx.measureText(s).width; }, S - 2 * P, { maxLines: 1, max: 36, min: 22 });
    setFont(ctx, `italic 400 ${art.size}px ${SERIF}`);
    ctx.fillText(art.lines[0], P, y);
    y -= art.size + 22;
  }
  const measure = (s, size) => { setFont(ctx, `800 ${size}px ${SANS}`, -size * 0.02); return ctx.measureText(s).width; };
  const fit = fitText(title || '♪', measure, S - 2 * P, { maxLines: 4, max: 96, min: 34 });
  setFont(ctx, `800 ${fit.size}px ${SANS}`, -fit.size * 0.02);
  const lh = fit.size * 1.04;
  for (let i = fit.lines.length - 1; i >= 0; i--) { ctx.fillText(fit.lines[i], P, y); y -= lh; }

  const url = c.toDataURL('image/jpeg', 0.9);
  if (generated.size > 40) generated.delete(generated.keys().next().value);
  generated.set(key, url);
  return url;
}

/** Generated-cover input for a track (or the info object of the visualizer): one cover per album. */
export function generatedCoverFor(tr, text = (k) => k) {
  return { seed: `album:${tr.album}:${tr.artist}`, kicker: tr.genre || text('vis.album'), title: tr.album || tr.title, artist: tr.artist };
}

// ---------- palettes ----------

const palettes = new Map(); // image URL → palette

async function paletteFor(url, seed) {
  if (palettes.has(url)) return palettes.get(url);
  let pal;
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = 48;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 48, 48);
    pal = paletteFromColors(extractColors(ctx.getImageData(0, 0, 48, 48).data));
  } catch {
    pal = paletteFromSeed(seed); // broken or foreign image: colours from the name instead
  }
  if (palettes.size > 60) palettes.delete(palettes.keys().next().value);
  palettes.set(url, pal);
  return pal;
}

// ---------- audio analysis ----------

/**
 * Routes both audio elements through one AnalyserNode. This cannot be undone for an element, so it
 * only happens when a visualizer is opened on a device that plays the sound itself (never on iOS,
 * where Web Audio can stop playback in the background).
 */
function createAnalysis(elements) {
  let ctx = null;
  let analyser = null;
  let failed = false;
  return {
    get active() { return !!analyser; },
    get sampleRate() { return ctx?.sampleRate ?? 44100; },
    ensure() {
      if (analyser || failed) return analyser;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        ctx = new AC();
        analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.78;
        analyser.connect(ctx.destination);
        for (const el of elements) {
          ctx.createMediaElementSource(el).connect(analyser);
          // a suspended context would silence the element: wake it on every play
          el.addEventListener('play', () => { if (ctx.state !== 'running') ctx.resume().catch(() => {}); });
        }
      } catch {
        failed = true;
        analyser = null;
      }
      if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
      return analyser;
    },
    analyser: () => analyser,
  };
}

// ---------- overlay ----------

/**
 * @param {object} o
 * @param {HTMLAudioElement[]} o.elements both player elements
 * @param {() => object|null} o.info what plays now (see app.js visualInfo)
 * @param {{toggle: Function, next: Function, prev: Function}} o.actions
 * @param {(key: string) => string} o.text translated plain text
 */
export function createVisualizer({ elements, info, actions, text }) {
  const root = $('#vis');
  const canvas = $('#vis-canvas');
  const ctx = canvas.getContext('2d');
  const coverEl = $('#vis-cover');
  const blurEl = $('#vis-blur');
  const noteEl = $('#vis-note');
  const progressEl = $('#vis-progress > div');
  const analysis = createAnalysis(elements);
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  let mode = savedMode();
  let open = false;
  let raf = 0;
  let current = null;       // info of what is shown
  let palette = paletteFromSeed('HomeRadio');
  let shownUrl = '';
  let wakeLock = null;
  let hideTimer = 0;
  let W = 0; let H = 0; let dpr = 1;
  let coverRect = null;
  let freq = null; let wave = null;
  let silentFrames = 0;
  let noSignal = false;
  let energy = 0;           // 0..1, eases to 0 when paused
  let peaks = new Float32Array(0);
  let smooth = new Float32Array(0);
  let waveHistory = [];
  let particles = [];
  let bassAvg = 0.2; let lastBeat = 0; let lastSimBeat = -1;
  let rotation = 0;
  let lastT = 0;

  // ---------- layout ----------

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = root.clientWidth; H = root.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    measureCover();
  }
  function measureCover() {
    const r = coverEl.getBoundingClientRect();
    const o = root.getBoundingClientRect();
    coverRect = { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
  }

  function setMode(m) {
    mode = VIS_MODES.includes(m) ? m : 'cover';
    localStorage.setItem(MODE_KEY, mode);
    root.dataset.mode = mode;
    root.querySelectorAll('[data-vis-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.visMode === mode)));
    peaks = new Float32Array(0); particles = []; waveHistory = [];
    if (mode !== 'cover' && open) startAnalysis();
    updateNote();
    requestAnimationFrame(measureCover);
  }

  // ---------- what plays ----------

  function startAnalysis() {
    if (current?.canAnalyse) analysis.ensure();
  }

  /** Reason why the animation is simulated, or null when it follows the real signal. */
  function simReason() {
    if (!current) return null;
    if (current.simReason) return current.simReason;
    if (!analysis.active || noSignal) return 'nosignal';
    return null;
  }

  function updateNote() {
    const reason = mode === 'cover' ? null : simReason();
    noteEl.hidden = !reason;
    if (reason) noteEl.textContent = text(`vis.sim.${reason}`);
  }

  async function update() {
    if (!open) return;
    const i = info();
    if (!i) { close(); return; }
    const changed = i.key !== current?.key || i.canAnalyse !== current?.canAnalyse;
    current = i;
    root.classList.toggle('playing', !!i.playing);
    if (i.canAnalyse && mode !== 'cover') analysis.ensure();
    if (changed) noSignal = false;
    // text next to the cover
    const radio = i.kind === 'radio';
    const split = radio ? splitStreamTitle(i.title) : null;
    const title = radio ? (split?.title ?? i.title ?? i.station) : i.title;
    const sub = radio ? (split?.artist ?? (i.title ? '' : text('radio.live'))) : i.artist;
    $('#vis-kicker').textContent = radio ? `${text('radio.liveBadge')} · ${i.station}` : (i.album || '');
    const logo = $('#vis-station');
    if (radio && i.stationLogo) {
      if (logo.dataset.src !== i.stationLogo) {
        logo.dataset.src = i.stationLogo;
        delete logo.dataset.failed;
        logo.onerror = () => { logo.dataset.failed = '1'; logo.hidden = true; };
        logo.src = i.stationLogo;
      }
      logo.hidden = !!logo.dataset.failed;
    } else logo.hidden = true;
    $('#vis-title').textContent = title;
    $('#vis-artist').textContent = sub || '';
    root.classList.toggle('live', radio);
    updateNote();
    if (!changed && shownUrl) return;
    // cover: the real one, else generated from the names
    const url = i.coverUrl || generateCover(radio
      ? { seed: `radio:${i.station}`, kicker: i.station, title: split?.title ?? i.title ?? i.station, artist: split?.artist ?? (i.title ? '' : text('radio.live')), live: true }
      : generatedCoverFor(i, text));
    if (url !== shownUrl) {
      shownUrl = url;
      coverEl.src = url;
      blurEl.style.backgroundImage = `url("${url}")`;
      const seed = radio ? `radio:${i.station}` : `album:${i.album}:${i.artist}`;
      const pal = await paletteFor(url, seed);
      if (shownUrl !== url) return;
      palette = pal;
      root.style.setProperty('--vis-bg', css(pal.bg));
      root.style.setProperty('--vis-bg2', css(pal.bg2));
      root.style.setProperty('--vis-accent', css(pal.accents[0]));
    }
  }

  // ---------- drawing ----------

  function levels(t, bands) {
    const an = analysis.analyser();
    const sim = simReason();
    if (!sim && an) {
      if (!freq || freq.length !== an.frequencyBinCount) freq = new Uint8Array(an.frequencyBinCount);
      an.getByteFrequencyData(freq);
      let sum = 0;
      for (let k = 0; k < 64; k++) sum += freq[k];
      // playing but nothing arrives (e.g. a blocked stream): switch to the simulation
      silentFrames = current?.playing && sum === 0 ? silentFrames + 1 : 0;
      if (silentFrames > 120) { noSignal = true; updateNote(); }
      return logBands(freq, bands, analysis.sampleRate);
    }
    return simulatedBands(t, bands, { bpm: current?.bpm, seed: hashString(current?.key), energy });
  }

  function waveform(t, points) {
    const an = analysis.analyser();
    if (!simReason() && an) {
      if (!wave || wave.length !== an.fftSize) wave = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(wave);
      const out = new Float32Array(points);
      const step = wave.length / points;
      for (let i = 0; i < points; i++) out[i] = wave[Math.floor(i * step)];
      return out;
    }
    return simulatedWave(t, points, { bpm: current?.bpm, seed: hashString(current?.key), energy });
  }

  function accentGradient(x0, y0, x1, y1) {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, css(palette.accents[0]));
    g.addColorStop(0.55, css(palette.accents[1]));
    g.addColorStop(1, css(palette.accents[2]));
    return g;
  }

  function drawBars(t) {
    const n = Math.max(24, Math.min(96, Math.round(W / 14)));
    const lv = levels(t, n);
    if (peaks.length !== n) { peaks = new Float32Array(n); smooth = new Float32Array(n); }
    const areaH = H * 0.34;
    const base = H;
    const slot = W / n;
    const bw = slot * 0.62;
    const fill = accentGradient(0, base, 0, base - areaH);
    ctx.save();
    for (let i = 0; i < n; i++) {
      smooth[i] += (lv[i] - smooth[i]) * 0.5;
      const v = smooth[i];
      peaks[i] = Math.max(v, peaks[i] - 0.006);
      const h = Math.max(3, v * areaH);
      const x = i * slot + (slot - bw) / 2;
      // soft glow behind each bar
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = css(palette.accents[i % 3]);
      ctx.fillRect(x - bw * 0.4, base - h - 6, bw * 1.8, h + 6);
      ctx.globalAlpha = 1;
      ctx.fillStyle = fill;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, base - h, bw, h + 4, [bw / 2, bw / 2, 0, 0]); else ctx.rect(x, base - h, bw, h);
      ctx.fill();
      ctx.fillStyle = css(palette.accents[2]);
      ctx.fillRect(x, base - peaks[i] * areaH - 8, bw, 3);
    }
    ctx.restore();
  }

  function drawWave(t) {
    const points = Math.max(64, Math.min(256, Math.round(W / 6)));
    const data = waveform(t, points);
    waveHistory.unshift(data);
    if (waveHistory.length > 3) waveHistory.length = 3;
    const mid = H * 0.8;
    const amp = H * 0.14;
    const line = (d, color, width, alpha, offset) => {
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      for (let i = 0; i < d.length; i++) {
        const x = (i / (d.length - 1)) * W;
        const y = mid + offset + d[i] * amp * (0.6 + 0.4 * Math.sin((i / d.length) * Math.PI));
        if (i === 0) ctx.moveTo(x, y);
        else {
          const px = ((i - 0.5) / (d.length - 1)) * W;
          ctx.quadraticCurveTo(px, y, x, y);
        }
      }
      ctx.stroke();
    };
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    // a filled band between the wave and its mirror
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = accentGradient(0, 0, W, 0);
    ctx.beginPath();
    for (let i = 0; i < data.length; i++) ctx.lineTo((i / (data.length - 1)) * W, mid + data[i] * amp);
    for (let i = data.length - 1; i >= 0; i--) ctx.lineTo((i / (data.length - 1)) * W, mid - data[i] * amp);
    ctx.fill();
    if (waveHistory[2]) line(waveHistory[2], css(palette.accents[2]), 2, 0.35, 14);
    if (waveHistory[1]) line(waveHistory[1], css(palette.accents[1]), 2, 0.55, -14);
    line(data, css(palette.accents[0]), 8, 0.25, 0); // glow
    line(data, accentGradient(0, 0, W, 0), 3, 1, 0);
    ctx.restore();
  }

  function drawParticles(t, dt) {
    if (!coverRect || !coverRect.w) measureCover();
    const cx = coverRect.x + coverRect.w / 2;
    const cy = coverRect.y + coverRect.h / 2;
    const r0 = coverRect.w / 2 + 10;
    const n = 96;
    const lv = levels(t, n / 2);
    let bass = 0;
    for (let i = 0; i < 4; i++) bass += lv[i] / 4;
    // beat: from the bass of the real signal, or the beat grid of the simulation
    let beat = false;
    if (simReason()) {
      const period = 60 / (current?.bpm > 0 ? current.bpm : 110);
      const k = Math.floor(t / period);
      if (k !== lastSimBeat) { lastSimBeat = k; beat = energy > 0.3; }
    } else {
      bassAvg += (bass - bassAvg) * 0.05;
      if (bass > bassAvg * 1.25 && bass > 0.35 && t - lastBeat > 0.25) { lastBeat = t; beat = true; }
    }
    // background glow pulsing with the bass
    const glow = ctx.createRadialGradient(cx, cy, r0 * 0.8, cx, cy, Math.max(W, H) * 0.7);
    glow.addColorStop(0, css(palette.accents[0], 0.12 + bass * 0.25));
    glow.addColorStop(1, css(palette.accents[0], 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
    // radial bars, mirrored left/right so the ring is symmetric
    if (!reducedMotion.matches) rotation += dt * 0.08 * energy;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rotation);
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(2, (Math.PI * 2 * r0) / n * 0.5);
    for (let i = 0; i < n; i++) {
      const band = i < n / 2 ? i : n - 1 - i;
      const v = lv[band];
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const len = 4 + v * r0 * 0.55;
      ctx.strokeStyle = css(palette.accents[Math.floor((band / (n / 2)) * 3) % 3]);
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * (r0 + len), Math.sin(a) * (r0 + len));
      ctx.stroke();
    }
    ctx.restore();
    // particles fly out on each beat
    if (beat && !reducedMotion.matches) {
      const count = Math.round(14 + bass * 26);
      for (let k = 0; k < count && particles.length < 320; k++) {
        const a = Math.random() * Math.PI * 2;
        const speed = 60 + Math.random() * 180 * (0.5 + bass);
        particles.push({ x: cx + Math.cos(a) * r0, y: cy + Math.sin(a) * r0, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, life: 1, size: 1.5 + Math.random() * 3.5, c: k % 3 });
      }
    }
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    particles = particles.filter((p) => {
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.vx *= 0.985; p.vy *= 0.985;
      p.life -= dt * 0.55;
      if (p.life <= 0) return false;
      ctx.globalAlpha = p.life * 0.9;
      ctx.fillStyle = css(palette.accents[p.c]);
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * (0.6 + p.life * 0.6), 0, Math.PI * 2);
      ctx.fill();
      return true;
    });
    ctx.restore();
    // the cover breathes a little with the beat
    const scale = reducedMotion.matches ? 1 : 1 + 0.025 * (simReason() ? beatPulse(t, current?.bpm) * energy : bass);
    coverEl.style.transform = `scale(${scale.toFixed(3)})`;
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const t = now / 1000;
    const dt = Math.min(0.1, lastT ? t - lastT : 0.016);
    lastT = t;
    energy += ((current?.playing ? 1 : 0) - energy) * Math.min(1, dt * 2.5);
    const pos = current?.position?.();
    progressEl.parentElement.hidden = !pos;
    if (pos) progressEl.style.transform = `scaleX(${Math.min(1, pos.cur / pos.dur)})`;
    ctx.clearRect(0, 0, W, H);
    if (mode === 'bars') drawBars(t);
    else if (mode === 'wave') drawWave(t);
    else if (mode === 'particles') drawParticles(t, dt);
  }

  // ---------- open / close ----------

  async function lockScreen() {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; }
  }

  function showUi() {
    root.classList.remove('idle');
    clearTimeout(hideTimer);
    // controls fade out while music plays and nobody touches the screen
    hideTimer = setTimeout(() => { if (open && current?.playing) root.classList.add('idle'); }, 3500);
  }

  function openVis() {
    if (open) return;
    if (!info()) return;
    open = true;
    root.hidden = false;
    document.body.classList.add('vis-open');
    setMode(mode);
    resize();
    current = null; shownUrl = '';
    update();
    if (mode !== 'cover') startAnalysis();
    lastT = 0;
    raf = requestAnimationFrame(frame);
    lockScreen();
    showUi();
    $('#vis-close').focus();
  }

  function close() {
    if (!open) return;
    open = false;
    root.hidden = true;
    document.body.classList.remove('vis-open');
    cancelAnimationFrame(raf);
    clearTimeout(hideTimer);
    wakeLock?.release().catch(() => {});
    wakeLock = null;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    coverEl.style.transform = '';
    $('#btn-vis')?.focus();
  }

  // ---------- events ----------

  root.querySelectorAll('[data-vis-mode]').forEach((b) => b.addEventListener('click', () => { setMode(b.dataset.visMode); showUi(); }));
  $('#vis-close').addEventListener('click', close);
  $('#vis-prev').addEventListener('click', () => actions.prev());
  $('#vis-play').addEventListener('click', () => { if (mode !== 'cover') startAnalysis(); actions.toggle(); });
  $('#vis-next').addEventListener('click', () => actions.next());
  const fsBtn = $('#vis-fullscreen');
  fsBtn.hidden = !document.fullscreenEnabled;
  fsBtn.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else root.requestFullscreen?.().catch(() => {});
  });
  root.addEventListener('pointermove', showUi);
  root.addEventListener('pointerdown', showUi);
  root.addEventListener('keydown', (e) => {
    showUi();
    if (e.key === 'Escape' && !document.fullscreenElement) close();
  });
  window.addEventListener('resize', () => { if (open) resize(); });
  coverEl.addEventListener('load', () => { if (open) measureCover(); });
  document.addEventListener('visibilitychange', () => { if (open && document.visibilityState === 'visible') lockScreen(); });

  return { open: openVis, close, update, get isOpen() { return open; } };
}
