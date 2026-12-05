// Pure helpers for the visualizer (no DOM): colour palettes, text fitting for generated covers and
// simulated audio levels. Shared by the browser (visual.js) and the tests.

/** FNV-1a hash of a string, as an unsigned 32-bit integer. */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (const ch of String(str ?? '')) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Small deterministic random generator (mulberry32) for repeatable artwork. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- colour ----------

/** [r, g, b] 0..255 → [h 0..360, s 0..1, l 0..1] */
export function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

/** [h 0..360, s 0..1, l 0..1] → [r, g, b] 0..255 */
export function hslToRgb([h, s, l]) {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) { const v = Math.round(l * 255); return [v, v, v]; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((v) => Math.round(v * 255));
}

export const css = ([r, g, b], a = 1) => (a === 1 ? `rgb(${r} ${g} ${b})` : `rgb(${r} ${g} ${b} / ${a})`);

/** WCAG relative luminance of an [r, g, b] colour. */
export function luminance([r, g, b]) {
  const c = [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** WCAG contrast ratio between two colours (1..21). */
export function contrast(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

const hueDistance = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/**
 * Finds the main colours of an image from its RGBA pixels (e.g. a 48×48 canvas).
 * Colours are bucketed (4 bits per channel); each bucket is weighted by its pixel count and its
 * saturation, so a small vivid detail can beat a large grey area. Similar colours are merged.
 * Returns up to `count` [r, g, b] colours, strongest first (empty for a fully transparent image).
 */
export function extractColors(data, count = 5) {
  const buckets = new Map();
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
    let b = buckets.get(key);
    if (!b) buckets.set(key, (b = { n: 0, r: 0, g: 0, b: 0 }));
    b.n++; b.r += data[i]; b.g += data[i + 1]; b.b += data[i + 2];
  }
  const candidates = [...buckets.values()].map((b) => {
    const rgb = [b.r / b.n, b.g / b.n, b.b / b.n].map(Math.round);
    const [, s, l] = rgbToHsl(rgb);
    // vivid, mid-light colours count more; near black/white less
    const weight = b.n * (0.3 + s) * (1 - Math.abs(l - 0.5));
    return { rgb, weight, hsl: rgbToHsl(rgb), n: b.n };
  }).sort((a, b) => b.weight - a.weight);
  const picked = [];
  for (const c of candidates) {
    const similar = picked.find((p) => {
      const [h1, s1, l1] = p.hsl;
      const [h2, s2, l2] = c.hsl;
      const grey = s1 < 0.15 || s2 < 0.15;
      return Math.abs(l1 - l2) < 0.18 && (grey ? Math.abs(s1 - s2) < 0.2 : hueDistance(h1, h2) < 24);
    });
    if (similar) continue;
    picked.push(c);
    if (picked.length >= count) break;
  }
  return picked.map((p) => p.rgb);
}

/**
 * Turns raw image colours into a palette for the visualizer on a dark background:
 *  - bg / bg2: very dark tints of the main colours (light text stays readable on them)
 *  - accents: three colours bright enough to glow on bg (contrast ≥ 4.5 against bg)
 * Greyscale covers keep their mood but get a faint tint so bars do not look dull.
 */
export function paletteFromColors(colors) {
  const base = colors.length ? colors : [[90, 110, 160]];
  const hsl = base.map(rgbToHsl);
  const vivid = hsl.filter(([, s]) => s >= 0.2);
  const source = vivid.length ? vivid : hsl.map(([h, s, l], i) => [(h + i * 40) % 360, Math.max(s, 0.12), l]);
  const accents = [];
  for (let i = 0; i < 3; i++) {
    let [h, s] = source[i % source.length];
    if (i >= source.length) h = (h + (i === 1 ? 32 : -32) + 360) % 360; // too few colours: analogous shifts
    accents.push([h, Math.min(1, Math.max(s, vivid.length ? 0.55 : 0.18)), 0.62 + 0.06 * i]);
  }
  const [h0, s0] = hsl[0];
  const [h1, s1] = hsl[1] ?? [(h0 + 30) % 360, s0];
  const bg = hslToRgb([h0, Math.min(0.6, s0), 0.1]);
  const bg2 = hslToRgb([h1, Math.min(0.6, s1), 0.06]);
  const rgbAccents = accents.map((a) => {
    let rgb = hslToRgb(a);
    // lift lightness until the accent glows clearly against the background
    for (let l = a[2]; contrast(rgb, bg) < 4.5 && l < 0.92; l += 0.04) rgb = hslToRgb([a[0], a[1], l]);
    return rgb;
  });
  return { bg, bg2, accents: rgbAccents };
}

/**
 * Palette for something without a cover (radio station, album without art): a colour scheme picked
 * from the hash of its name, so the same station always looks the same.
 */
export function paletteFromSeed(seed) {
  const h = hashString(seed);
  const hue = h % 360;
  const scheme = (h >>> 9) % 3; // analogous, complementary, triad
  const offsets = [[0, 28, -28], [0, 180, 30], [0, 120, 240]][scheme];
  const colors = offsets.map((o, i) => hslToRgb([(hue + o + 360) % 360, 0.6 + ((h >>> (12 + i)) & 3) * 0.08, 0.45]));
  return paletteFromColors(colors);
}

/**
 * Gradient stops for a generated cover: deep, saturated colours from the seed so that white
 * text keeps a contrast of at least 4.5 everywhere.
 */
export function coverGradient(seed) {
  const h = hashString(seed);
  const hue = h % 360;
  const shift = 25 + ((h >>> 10) % 50);
  // yellow and green look much lighter than blue at the same HSL lightness: darken until it fits
  const deep = (h2, s2, l) => {
    let rgb = hslToRgb([h2, s2, l]);
    for (; contrast([255, 255, 255], rgb) < 6 && l > 0.08; l -= 0.02) rgb = hslToRgb([h2, s2, l]);
    return rgb;
  };
  const a = deep(hue, 0.62, 0.34);
  const b = deep((hue + shift) % 360, 0.7, 0.2);
  const glow = hslToRgb([(hue - shift / 2 + 360) % 360, 0.75, 0.5]);
  return { from: a, to: b, glow, angle: ((h >>> 4) % 8) * 45 };
}

// ---------- text ----------

/** Splits "Artist - Title" from a radio stream (ICY StreamTitle); returns null when there is no dash. */
export function splitStreamTitle(text) {
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(String(text ?? '').trim());
  return m ? { artist: m[1].trim(), title: m[2].trim() } : null;
}

/**
 * Wraps text into at most maxLines lines no wider than maxWidth. measure(text) returns a width.
 * Returns null if a single word does not fit or the text needs more lines.
 */
export function wrapText(text, measure, maxWidth, maxLines) {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let line = '';
  for (const w of words) {
    if (measure(w) > maxWidth) return null;
    const next = line ? `${line} ${w}` : w;
    if (measure(next) <= maxWidth) { line = next; continue; }
    lines.push(line);
    line = w;
    if (lines.length >= maxLines) return null;
  }
  lines.push(line);
  return lines.length <= maxLines ? lines : null;
}

/**
 * Picks the largest font size (step 2) between max and min at which the text wraps into maxLines.
 * measureAt(text, size) returns the width. Falls back to min size with an ellipsis on the last line.
 */
export function fitText(text, measureAt, maxWidth, { maxLines = 3, max = 96, min = 28 } = {}) {
  for (let size = max; size >= min; size -= 2) {
    const lines = wrapText(text, (s) => measureAt(s, size), maxWidth, maxLines);
    if (lines) return { size, lines };
  }
  // too long even at the smallest size: fill the lines, cut the rest with an ellipsis
  const measure = (s) => measureAt(s, min);
  const lines = [];
  let line = '';
  for (const w of String(text).trim().split(/\s+/)) {
    const next = line ? `${line} ${w}` : w;
    if (measure(next) <= maxWidth || !line) { line = next; continue; }
    lines.push(line);
    line = w;
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines) lines.push(line);
  let last = lines[maxLines - 1] ?? lines[lines.length - 1];
  if (lines.join(' ').length < String(text).trim().length) {
    while (last.length > 1 && measure(`${last}…`) > maxWidth) last = last.slice(0, -1);
    last = `${last.trimEnd()}…`;
  }
  while (last.length > 1 && measure(last) > maxWidth) last = `${last.slice(0, -2)}…`; // one very long word
  lines[lines.length - 1] = last;
  return { size: min, lines };
}

// ---------- audio levels ----------

/**
 * Groups FFT bins (byte values 0..255) into `bands` logarithmic bands between fMin and fMax.
 * Returns values 0..1.
 */
export function logBands(freq, bands, sampleRate, { fMin = 40, fMax = 16000 } = {}) {
  const out = new Float32Array(bands);
  const binHz = sampleRate / 2 / freq.length;
  const ratio = fMax / fMin;
  for (let i = 0; i < bands; i++) {
    const lo = fMin * ratio ** (i / bands);
    const hi = fMin * ratio ** ((i + 1) / bands);
    const a = Math.max(0, Math.floor(lo / binHz));
    const b = Math.min(freq.length - 1, Math.max(a, Math.ceil(hi / binHz) - 1));
    let peak = 0;
    for (let k = a; k <= b; k++) peak = Math.max(peak, freq[k]);
    // treble is quieter in music: tilt slightly so the right side is not empty
    out[i] = Math.min(1, (peak / 255) * (0.85 + 0.35 * (i / bands)));
  }
  return out;
}

/** Beat phase envelope (1 right on the beat, decaying until the next one). */
export function beatPulse(t, bpm) {
  const period = 60 / (bpm > 0 ? bpm : 110);
  const phase = (t % period) / period;
  return Math.exp(-phase * 6);
}

/**
 * Plausible spectrum for devices without an audio signal: smooth noise per band, a falling
 * curve towards the treble and a kick on every beat. Deterministic in t (seconds) and seed.
 */
export function simulatedBands(t, bands, { bpm = 110, seed = 1, energy = 1 } = {}) {
  const out = new Float32Array(bands);
  const pulse = beatPulse(t, bpm);
  const offbeat = beatPulse(t + 30 / (bpm > 0 ? bpm : 110), bpm);
  const s = (seed % 997) / 97;
  for (let i = 0; i < bands; i++) {
    const x = i / bands;
    const slope = 0.85 - 0.5 * x;
    const n = 0.5 + 0.25 * Math.sin(t * (1.3 + x * 3.1) + i * 0.7 + s)
      + 0.15 * Math.sin(t * (2.9 + x * 5.3) + i * 1.9 + s * 2)
      + 0.1 * Math.sin(t * 7.1 + i * 0.37);
    const kick = x < 0.2 ? pulse * (1 - x * 4) * 0.5 : 0;
    const hat = x > 0.6 ? offbeat * 0.25 : 0;
    out[i] = Math.max(0, Math.min(1, energy * (slope * n * 0.8 + kick + hat)));
  }
  return out;
}

/** Simulated waveform (-1..1) with `points` samples, swinging with the beat. */
export function simulatedWave(t, points, { bpm = 110, seed = 1, energy = 1 } = {}) {
  const out = new Float32Array(points);
  const pulse = beatPulse(t, bpm);
  const s = (seed % 997) / 113;
  const amp = energy * (0.25 + 0.45 * pulse);
  for (let i = 0; i < points; i++) {
    const x = i / points;
    out[i] = amp * (0.6 * Math.sin(x * Math.PI * 2 * (3 + Math.sin(t * 0.3 + s)) + t * 4)
      + 0.3 * Math.sin(x * Math.PI * 2 * 9 + t * 7 + s)
      + 0.1 * Math.sin(x * Math.PI * 2 * 23 - t * 11));
  }
  return out;
}
