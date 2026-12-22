// Keeping devices in step on a channel: pure logic, no DOM, tested in test/sync.test.js.
// Positions are compared with the server's clock; small errors are corrected by playing slightly
// faster or slower (inaudible), large ones by jumping.

export const DEAD_BAND = 0.005;  // s: close enough, play at normal speed
export const MAX_RATE = 0.01;    // at most 1 % faster or slower
export const SEEK_ABOVE = 0.25;  // s: jump instead of creeping up
export const SEEK_ABOVE_NEW = 0.06; // right after tuning in or a jump, while nobody listens closely yet

/** Offset between this device's clock and the server's: the sample with the shortest round trip wins. */
export function clockOffset(samples) {
  const best = samples.reduce((a, b) => (b.received - b.sent < a.received - a.sent ? b : a));
  return best.server - (best.sent + best.received) / 2;
}

export const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/** Slot on air at a server time (ms), or null. */
export function slotAt(program, now) {
  return [program?.current, ...(program?.upcoming ?? [])].find((s) => s && s.startsAt <= now && now < s.startsAt + s.duration) ?? null;
}

/** Slot after the given one, or null. */
export function slotAfter(program, slot) {
  const all = [program?.current, ...(program?.upcoming ?? [])].filter(Boolean);
  const i = all.findIndex((s) => s.id === slot?.id);
  return i >= 0 ? all[i + 1] ?? null : null;
}

/** Where the file should be (s) at a server time (ms). */
export const targetPosition = (slot, now) => slot.startSec + (now - slot.startsAt) / 1000;

/** What to do about an error (s, positive = this device is ahead): { seek } or { rate }. */
export function correction(error, { jumps = 0 } = {}) {
  const abs = Math.abs(error);
  if (abs > (jumps < 3 ? SEEK_ABOVE_NEW : SEEK_ABOVE)) return { seek: true, rate: 1 };
  if (abs <= DEAD_BAND) return { seek: false, rate: 1 };
  return { seek: false, rate: 1 - Math.max(-MAX_RATE, Math.min(MAX_RATE, error * 0.2)) };
}
