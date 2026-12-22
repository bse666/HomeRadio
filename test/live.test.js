import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveConnection } from '../public/live.js';

function fakes() {
  const listeners = {};
  const doc = {
    visibilityState: 'visible',
    addEventListener: (t, fn) => { listeners[t] = fn; },
    removeEventListener: (t) => { delete listeners[t]; },
    set(state) { this.visibilityState = state; listeners.visibilitychange?.(); },
  };
  const sources = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; this.handlers = {}; sources.push(this); }
    addEventListener(t, fn) { this.handlers[t] = fn; }
    close() { this.closed = true; }
  }
  const timers = [];
  return {
    doc, sources, timers,
    EventSourceImpl: FakeEventSource,
    setIntervalImpl: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; },
    clearIntervalImpl: (id) => { timers[id].cleared = true; },
    open: () => sources.filter((s) => !s.closed),
  };
}

test('a hidden tab gives its event stream back so it cannot starve audio requests', () => {
  const f = fakes();
  const states = [];
  const live = createLiveConnection({ ...f, onState: (s) => states.push(s) });
  assert.equal(f.open().length, 1, 'visible tab listens');
  f.sources[0].handlers.queue({ data: '{"version":3}' });
  assert.deepEqual(states, [{ version: 3 }]);

  f.doc.set('hidden');
  assert.equal(f.open().length, 0, 'hidden tab holds no connection');
  assert.ok(live.polling);

  f.doc.set('visible');
  assert.equal(f.open().length, 1, 'reconnects when visible again');
  assert.equal(f.sources.length, 2);
  assert.ok(!live.polling);
  assert.ok(f.timers[0].cleared);
  live.stop();
  assert.equal(f.open().length, 0);
});

test('hidden tabs only poll while they play the audio', async () => {
  const f = fakes();
  let playing = false;
  const states = [];
  let fetches = 0;
  createLiveConnection({
    ...f, onState: (s, how) => states.push(how), shouldPoll: () => playing,
    fetchImpl: async () => { fetches++; return { json: async () => ({ version: 1 }) }; },
  });
  f.doc.set('hidden');
  await f.timers[0].fn();
  assert.equal(fetches, 0, 'a silent background tab stays quiet');
  playing = true;
  await f.timers[0].fn();
  assert.equal(fetches, 1);
  assert.deepEqual(states, ['poll']);
});

test('a hidden tab that plays a channel keeps its stream and gets named events', () => {
  const f = fakes();
  let playing = true;
  const programs = [];
  createLiveConnection({ ...f, onState: () => {}, events: { program: (p) => programs.push(p.id) }, keepOpen: () => playing });
  f.doc.set('hidden');
  assert.equal(f.open().length, 1);
  f.sources[0].handlers.program({ data: '{"id":7}' });
  assert.deepEqual(programs, [7]);
  playing = false;
  f.doc.set('hidden');
  assert.equal(f.open().length, 0);
});
