// How well track B follows track A: tempo, key and energy at the seam. Returns 0..1 or null
// when nothing is known. Used by the auto queue next to the mpd-sima-style similarity.

const NOTES = { c: 0, 'c#': 1, db: 1, d: 2, 'd#': 3, eb: 3, e: 4, f: 5, 'f#': 6, gb: 6, g: 7, 'g#': 8, ab: 8, a: 9, 'a#': 10, bb: 10, b: 11 };
// Camelot number for each pitch class: major (B) and minor (A)
const MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

/** Parses "8A", "Am", "A minor", "F#", "Bb major", "C#m" into { n: 1..12, l: 'A'|'B' }. */
export function camelot(key) {
  if (!key) return null;
  const k = String(key).trim().toLowerCase().replace('♯', '#').replace('♭', 'b');
  const cam = k.match(/^(\d{1,2})\s*([ab])$/);
  if (cam) {
    const n = Number(cam[1]);
    return n >= 1 && n <= 12 ? { n, l: cam[2].toUpperCase() } : null;
  }
  const m = k.match(/^([a-g])([#b]?)\s*(m|min|minor|moll|maj|major|dur)?$/);
  if (!m) return null;
  const pc = NOTES[m[1] + m[2]];
  if (pc === undefined) return null;
  const minor = m[3] && /^m(in(or)?)?$|^moll$/.test(m[3]);
  return minor ? { n: MINOR[pc], l: 'A' } : { n: MAJOR[pc], l: 'B' };
}

export function keyFit(a, b) {
  const x = camelot(a);
  const y = camelot(b);
  if (!x || !y) return null;
  const step = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  if (step === 0) return 1;                           // same key or relative major/minor
  if (step === 1 && x.l === y.l) return 0.8;          // neighbour on the wheel
  if (step === 2 && x.l === y.l) return 0.4;
  return 0.15;
}

export function tempoFit(a, b) {
  if (!(a > 0) || !(b > 0)) return null;
  let r = b / a;
  while (r > 1.5) r /= 2;                             // half or double time mixes fine
  while (r < 0.75) r *= 2;
  return Math.max(0, 1 - Math.abs(r - 1) / 0.12);     // 0 % → 1, 6 % → 0.5, 12 % → 0
}

export function energyFit(outroDb, introDb) {
  if (outroDb == null || introDb == null || outroDb <= -100 || introDb <= -100) return null;
  return Math.max(0, 1 - Math.abs(introDb - outroDb) / 12);
}

/** a and b: { bpm, key, introDb, outroDb } */
export function transitionFit(a, b) {
  const parts = [
    [tempoFit(a?.bpm, b?.bpm), 0.4],
    [keyFit(a?.key, b?.key), 0.3],
    [energyFit(a?.outroDb, b?.introDb), 0.3],
  ].filter(([v]) => v != null);
  if (!parts.length) return null;
  const w = parts.reduce((s, [, x]) => s + x, 0);
  return parts.reduce((s, [v, x]) => s + v * x, 0) / w;
}

/** Weight of the transition score per setting; the rest is similarity. */
export const TRANSITION_WEIGHT = { off: 0, normal: 0.4, mix: 0.7 };
