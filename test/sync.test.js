import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RATE, clockOffset, correction, median, slotAfter, slotAt, targetPosition } from '../public/sync.js';

test('the clock sample with the shortest round trip wins', () => {
  assert.equal(clockOffset([
    { sent: 0, received: 100, server: 5090 },
    { sent: 200, received: 204, server: 5202 },
  ]), 5000);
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

test('small errors change the speed a little, large ones jump', () => {
  assert.deepEqual(correction(0.004, { jumps: 3 }), { seek: false, rate: 1 });
  assert.ok(correction(0.03, { jumps: 3 }).rate < 1, 'ahead: slower');
  assert.ok(correction(-0.03, { jumps: 3 }).rate > 1, 'behind: faster');
  assert.equal(correction(-0.2, { jumps: 3 }).rate, 1 + MAX_RATE);
  assert.equal(correction(0.3, { jumps: 9 }).seek, true);
  assert.equal(correction(0.1, { jumps: 0 }).seek, true, 'stricter right after tuning in');
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 100]), 2.5);
});
