import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAST_RATE, SLOW_RATE, clockOffset, correction, median, slotAfter, slotAt, steadyOffset, targetPosition } from '../public/sync.js';

test('the clock sample with the shortest round trip wins', () => {
  assert.deepEqual(clockOffset([
    { sent: 0, received: 100, server: 5090 },
    { sent: 200, received: 204, server: 5202 },
  ]), { offset: 5000, error: 2 });
});

test('slots by time', () => {
  const p = { current: { id: 1, startsAt: 1000, duration: 500, startSec: 2 }, upcoming: [{ id: 2, startsAt: 1500, duration: 500, startSec: 0 }] };
  assert.equal(slotAt(p, 1499).id, 1);
  assert.equal(slotAt(p, 1500).id, 2);
  assert.equal(slotAt(p, 2000), null);
  assert.equal(slotAt(null, 0), null);
  assert.equal(slotAfter(p, p.current).id, 2);
  assert.equal(slotAfter(p, p.upcoming[0]), null);
  assert.equal(targetPosition(p.current, 1250), 2.25);
});

test('network jitter does not move the clock, a real difference does', () => {
  assert.equal(steadyOffset(null, { offset: 5000, error: 2 }), 5000);
  assert.equal(steadyOffset(5000, { offset: 5030, error: 40 }), 5000, 'within the uncertainty');
  assert.equal(steadyOffset(5000, { offset: 5030, error: 3 }), 5030);
});

test('small errors are left alone, a correction keeps one speed until it is done', () => {
  const tuned = { jumps: 2 };
  assert.deepEqual(correction(0.015, tuned), { seek: false, rate: 1 });
  assert.equal(correction(0.03, tuned).rate, 1 - SLOW_RATE, 'ahead: slower');
  assert.equal(correction(-0.03, tuned).rate, 1 + SLOW_RATE, 'behind: faster');
  assert.equal(correction(-0.01, { ...tuned, rate: 1 + SLOW_RATE }).rate, 1 + SLOW_RATE, 'goes on below the start limit');
  assert.equal(correction(-0.003, { ...tuned, rate: 1 + SLOW_RATE }).rate, 1);
  assert.equal(correction(0.01, { ...tuned, rate: 1 + SLOW_RATE }).rate, 1, 'overshot: stop, do not swing back');
  assert.equal(correction(-0.2, tuned).rate, 1 + FAST_RATE);
  assert.equal(correction(0.08, { ...tuned, settled: true }).rate, 1, 'once in step the track just runs');
  assert.equal(correction(0.12, { ...tuned, settled: true }).rate, 1 - FAST_RATE, 'unless it is far off');
  assert.equal(correction(-0.05, { ...tuned, rate: 1 + FAST_RATE }).rate, 1 + FAST_RATE);
});

test('jumps are for tuning in and for large errors, and never follow each other quickly', () => {
  assert.equal(correction(0.15, { jumps: 0 }).seek, true, 'stricter right after tuning in');
  assert.equal(correction(0.3, { jumps: 2 }).seek, false);
  assert.equal(correction(0.8, { jumps: 2, sinceJump: 60_000 }).seek, true);
  assert.deepEqual(correction(0.8, { jumps: 2, sinceJump: 3000 }), { seek: false, rate: 1 - FAST_RATE });
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 100]), 2.5);
});
