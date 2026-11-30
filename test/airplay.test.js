import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { openDb } from '../src/db.js';
import { PlayQueue } from '../src/queue.js';
import { AirPlayZone, BYTES_PER_SEC, PcmSource, crossfadeInto } from '../src/airplay.js';
import { OwnTone } from '../src/owntone.js';
import { createServer } from '../src/server.js';
import { DjAuth } from '../src/auth.js';

const flush = () => new Promise((r) => setImmediate(r));

/** Tracks with known durations; each decodes to a constant sample value (track id * 1000). */
function setup({ durations = [2, 2, 2], crossfade = 0 } = {}) {
  const db = openDb(':memory:');
  const album = Number(db.prepare("INSERT INTO albums (key, title, artist) VALUES ('a', 'A', 'X')").run().lastInsertRowid);
  const ids = durations.map((d, i) => Number(db.prepare(`INSERT INTO tracks (path, mtime, size, title, artist, album_id, duration, genre)
    VALUES (?, 0, 0, ?, 'X', ?, ?, 'Pop')`).run(`/m/${i}.mp3`, `T${i + 1}`, album, d).lastInsertRowid));
  const queue = new PlayQueue(db);
  queue.setAuto({ mode: 'off' });
  const decoded = [];
  const decode = ({ file, durationSec, input }) => {
    const out = new PassThrough();
    if (input) { input.pipe(out); return out; }
    const id = Number(/(\d+)\.mp3$/.exec(file)[1]) + 1;
    decoded.push(id);
    const buf = Buffer.alloc(Math.round(durationSec * BYTES_PER_SEC));
    for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(id * 1000, i);
    Readable.from([buf]).pipe(out);
    return out;
  };
  const pcm = [];
  const encode = () => {
    const input = new PassThrough();
    input.on('data', (c) => pcm.push(c));
    return { input, output: new PassThrough(), contentType: 'audio/mpeg', close: () => input.end() };
  };
  let clock = 0;
  const calls = [];
  const owntone = { configured: true, playUrl: async (u) => calls.push(['play', u]), stop: async () => calls.push(['stop']) };
  const zone = new AirPlayZone({
    queue, owntone, pathOf: (id) => db.prepare('SELECT path FROM tracks WHERE id = ?').get(id).path, decode, encode,
    now: () => clock, setIntervalImpl: () => 0, clearIntervalImpl: () => {}, streamBase: 'http://127.0.0.1:8420', token: 'abc123',
    settings: { crossfade },
  });
  const advance = async (sec) => {
    for (let i = 0; i < sec * 10; i++) {
      clock += 100;
      await flush();
      zone.tick();
    }
  };
  /** Sample value at second t of the produced output. */
  const at = (t) => {
    const all = Buffer.concat(pcm);
    const i = Math.floor(t * BYTES_PER_SEC / 4) * 4;
    return i + 2 <= all.length ? all.readInt16LE(i) : null;
  };
  return { db, ids, queue, zone, advance, at, calls, decoded, pcm };
}

test('crossfade math and PCM buffering', () => {
  const a = Buffer.alloc(8);
  a.writeInt16LE(1000, 0); a.writeInt16LE(1000, 2); a.writeInt16LE(1000, 4); a.writeInt16LE(1000, 6);
  const b = Buffer.alloc(8);
  b.writeInt16LE(3000, 0); b.writeInt16LE(3000, 2); b.writeInt16LE(3000, 4); b.writeInt16LE(3000, 6);
  crossfadeInto(a, b, 0, 1);
  assert.equal(a.readInt16LE(0), 1000); // first frame: all a
  assert.equal(a.readInt16LE(4), 2000); // half way

  const s = new PassThrough();
  const src = new PcmSource(s, { key: 'x', lengthBytes: 10 });
  s.write(Buffer.from([1, 2, 3, 4, 5, 6]));
  return flush().then(() => {
    assert.deepEqual([...src.read(5)], [1, 2, 3, 4]); // whole frames only
    assert.equal(src.remaining, 6);
  });
});

test('gapless: the zone plays the queue, moves it on and starts OwnTone', async () => {
  const { ids, queue, zone, advance, at, calls } = setup({ durations: [8, 8, 8] });
  queue.playNow(ids);
  await zone.start();
  assert.deepEqual(calls, [['play', 'http://127.0.0.1:8420/api/airplay/stream/abc123.mp3']]);
  assert.equal(queue.snapshot().airplay, null, 'queue only knows the zone through the server wiring');
  await advance(17);
  assert.equal(at(0.5), 1000);
  assert.equal(at(7.99), 1000);
  assert.equal(at(8.01), 2000, 'second track follows without a gap');
  assert.equal(at(16.01), 3000);
  assert.equal(queue.snapshot().current.track.title, 'T3');
  zone.pause();
  const before = Buffer.concat(zone.encoder ? [] : []).length;
  await advance(1);
  assert.equal(at(19.5), 0, 'paused: silence keeps the stream alive');
  assert.equal(before, 0);
  zone.stop();
  assert.deepEqual(calls.at(-1), ['stop']);
});

test('crossfade on the server and skipping from a remote', async () => {
  const { ids, queue, zone, advance, at, decoded } = setup({ durations: [8, 8, 8], crossfade: 2 });
  queue.playNow(ids);
  await zone.start();
  await advance(7);
  // the fade starts 2 s before the end of track 1 (at 6 s) and the queue moves on with it
  assert.equal(at(5.9), 1000);
  const mid = at(7);
  assert.ok(mid > 1300 && mid < 1700, `mixed value ${mid}`);
  assert.equal(queue.snapshot().current.track.title, 'T2');
  await advance(2);
  assert.equal(at(8.5), 2000);
  // another device presses next: the zone follows at once
  queue.next(queue.snapshot().current.id);
  await advance(1);
  assert.equal(queue.snapshot().current.track.title, 'T3');
  assert.deepEqual(decoded, [1, 2, 3]);
  zone.stop();
});

test('OwnTone client maps outputs and sends the right calls', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push([init.method, url.replace('http://nas:3689', ''), init.body ?? null]);
    if (url.endsWith('/api/config')) return new Response(JSON.stringify({ version: '29.4', library_name: 'HomeRadio' }), { status: 200 });
    if (url.endsWith('/api/outputs')) {
      return new Response(JSON.stringify({ outputs: [
        { id: 123, name: 'Wohnzimmer', type: 'AirPlay', selected: true, volume: 40, needs_auth_key: false, requires_auth: false },
        { id: 7, name: 'Küche', type: 'AirPlay', selected: false, volume: 0, needs_auth_key: true },
        { id: 0, name: 'Computer', type: 'ALSA', selected: false, volume: 50 },
      ] }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
  const o = new OwnTone('http://nas:3689/', { fetchImpl });
  assert.deepEqual(await o.outputs(), [
    { id: '123', name: 'Wohnzimmer', selected: true, volume: 40, needsPin: false, hasPassword: false },
    { id: '7', name: 'Küche', selected: false, volume: 0, needsPin: true, hasPassword: false },
  ]);
  assert.deepEqual(await o.info(), { version: '29.4' });
  sent.pop();
  await o.setOutput('7', { pin: '12 34', selected: true, volume: 130 });
  await o.playUrl('http://127.0.0.1:8420/api/airplay/stream/x.mp3');
  await o.stop();
  assert.deepEqual(sent.slice(1), [
    ['PUT', '/api/outputs/7', JSON.stringify({ selected: true, volume: 100, pin: '1234' })],
    ['POST', '/api/queue/items/add?uris=http%3A%2F%2F127.0.0.1%3A8420%2Fapi%2Fairplay%2Fstream%2Fx.mp3&clear=true&playback=start', null],
    ['PUT', '/api/player/stop', null],
    ['PUT', '/api/queue/clear', null],
  ]);
  await assert.rejects(new OwnTone('').outputs(), /not set up/);
});

test('API: speakers page data, zone state in the snapshot, stream open to OwnTone only by token', async () => {
  const { db, ids, queue, zone } = setup();
  const outputs = [{ id: '1', name: 'HomePod', selected: true, volume: 30, needsPin: false, hasPassword: false }];
  let down = false;
  zone.owntone = { configured: true, baseUrl: 'http://nas:3689', info: async () => { if (down) throw new Error('OwnTone not reachable: fetch failed'); return { version: '29.4' }; }, outputs: async () => outputs, setOutput: async (id, b) => Object.assign(outputs[0], b), playUrl: async () => {}, stop: async () => {} };
  const auth = new DjAuth('1234');
  const server = createServer({ db, scanner: null, coverDir: '/tmp', queue, airplay: zone, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = auth.cookieHeader().split(';')[0];
  const call = (method, p, body) => fetch(base + p, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  try {
    const cfg = await (await call('GET', '/api/config')).json();
    assert.deepEqual([cfg.airplay, cfg.party], [true, false]);
    queue.setParty({ enabled: true });
    assert.equal((await (await fetch(`${base}/api/config`)).json()).party, true, 'the login page offers the wish list without a PIN');
    queue.setParty({ enabled: false });
    const a = await (await call('GET', '/api/airplay')).json();
    assert.deepEqual(a, { available: true, active: false, playing: false, crossfade: 0, speakers: outputs, error: null, owntone: { url: 'http://nas:3689', version: '29.4' } });
    // the speakers page shows OwnTone's state and the reason when it is down
    down = true;
    const d = await (await call('GET', '/api/airplay')).json();
    assert.deepEqual([d.error, d.owntone, d.speakers], ['OwnTone not reachable: fetch failed', { url: 'http://nas:3689', version: null }, []]);
    down = false;
    await call('PUT', '/api/airplay/speakers/1', { volume: 55 });
    assert.equal(outputs[0].volume, 55);
    queue.playNow(ids);
    await call('POST', '/api/airplay/start');
    assert.deepEqual((await (await call('GET', '/api/queue')).json()).airplay, { available: true, active: true, playing: true, crossfade: 0 });
    await call('POST', '/api/airplay/pause');
    assert.equal(queue.snapshot().airplay.playing, false);
    // OwnTone has no PIN cookie: the stream is public, but only with the right token
    assert.equal((await fetch(`${base}/api/airplay/stream/ffff.mp3`)).status, 404);
    const res = await fetch(`${base}/api/airplay/stream/abc123.mp3`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    await res.body.cancel();
    assert.equal((await fetch(`${base}/api/airplay`)).status, 401, 'speaker control needs the PIN');
    await call('PUT', '/api/airplay/settings', { crossfade: 6 });
    assert.equal(zone.settings.crossfade, 6);
    await call('POST', '/api/airplay/stop');
    assert.equal(queue.snapshot().airplay.active, false);
  } finally {
    zone.stop();
    server.closeAllConnections();
    server.close();
  }
});
