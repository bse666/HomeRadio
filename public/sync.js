// Keeping devices in step on a channel: pure logic, no DOM, tested in test/sync.test.js.
// Positions are compared with the server's clock. Every change of speed and every jump can be audible
// (Safari on iPhone drops out briefly), so both are rare: get in step once when a track starts, then let it
// run and only step in when it is far off. A correction keeps one constant speed until the error is gone.

export const START_ABOVE = 0.02; // s: smaller errors are left alone when a track starts
export const DRIFT_ABOVE = 0.1;  // s: and this is tolerated while it runs
export const STOP_BELOW = 0.004; // s: a running correction ends here
export const FAST_ABOVE = 0.1;   // s: use the higher speed
export const SLOW_RATE = 0.005;  // 0.5 % faster or slower
export const FAST_RATE = 0.01;
export const SEEK_ABOVE = 0.5;   // s: jump instead of creeping up
export const SEEK_ABOVE_NEW = 0.1; // right after tuning in, while nobody listens closely yet
export const NEW_JUMPS = 2;      // that many jumps count as tuning in
export const JUMP_GAP_MS = 30_000; // after that, at least this long between two jumps

/** Best clock sample: { offset, error }, both in ms; the true offset is at most `error` away. */
export function clockOffset(samples) {
  const best = samples.reduce((a, b) => (b.received - b.sent < a.received - a.sent ? b : a));
  return { offset: best.server - (best.sent + best.received) / 2, error: (best.received - best.sent) / 2 };
}

/** The offset to go on with: the old one unless the new measurement proves it wrong, so network jitter moves nothing. */
export const steadyOffset = (old, { offset, error }) => (old != null && Math.abs(offset - old) <= error ? old : offset);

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

/**
 * What to do about an error (s, positive = this device is ahead): { seek } or { rate }.
 * settled: this track was in step once. rate is the current speed, jumps how often it jumped since tuning in, sinceJump the ms since the last one.
 */
export function correction(error, { settled = false, rate = 1, jumps = 0, sinceJump = Infinity } = {}) {
  const abs = Math.abs(error);
  if (jumps < NEW_JUMPS ? abs > SEEK_ABOVE_NEW : abs > SEEK_ABOVE && sinceJump >= JUMP_GAP_MS) return { seek: true, rate: 1 };
  const direction = error > 0 ? -1 : 1;
  const running = Math.sign(rate - 1) === direction;
  if (abs <= (running ? STOP_BELOW : settled ? DRIFT_ABOVE : START_ABOVE)) return { seek: false, rate: 1 };
  if (abs > FAST_ABOVE) return { seek: false, rate: 1 + direction * FAST_RATE };
  return { seek: false, rate: running ? rate : 1 + direction * SLOW_RATE };
}
