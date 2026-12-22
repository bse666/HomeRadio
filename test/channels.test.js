import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Channels, SKIP_LEAD_MS, normalizeChannel } from '../src/channels.js';
import { MediaCache } from '../src/media-cache.js';
import { Scanner } from '../src/scanner.js';
import { createServer } from '../src/server.js';
import { tmpDir, writeMp3 } from './helpers.js';

const MIN = 60_000;

/** Library of n tracks, 3 min each: artists A..E in turn, genre Rock for even and Jazz for odd ones. */
function library(n = 20) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO albums (id, key, title, artist) VALUES (1, 'k', 'Album', 'Various')").run();
  const ins = db.prepare(`INSERT INTO tracks (id, path, mtime, size, title, artist, album_id, genre, year, track_no, duration, mime)
    VALUES (?, ?, 1, 1, ?, ?, 1, ?, ?, ?, 180, 'audio/mpeg')`);
  for (let i = 1; i <= n; i++) ins.run(i, `/m/${i}.mp3`, `Song ${i}`, 'ABCDE'[i % 5], i % 2 ? 'Jazz' : 'Rock', 1980 + i, i);
  return db;
}

function setup(n, config = {}) {
  const db = library(n);
  const clock = { t: 1_700_000_000_000 };
  const channels = new Channels(db, { now: () => clock.t });
  const c = channels.create({ name: 'Test', config });
  return { db, clock, channels, id: c.id };
}

const ends = (s) => s.startsAt + s.duration;

test('everybody who tunes in gets the same program, without gaps', () => {
  const { channels, clock, id } = setup();
  const a = channels.program(id);
  assert.ok(a.current.startsAt <= clock.t && ends(a.current) > clock.t);
  let end = ends(a.current);
  for (const s of a.upcoming) { assert.equal(s.startsAt, end); end = ends(s); }
  clock.t += 20_000;
  const b = channels.program(id);
  assert.equal(b.current.id, a.current.id);
  assert.equal(b.current.startsAt, a.current.startsAt);
});

test('the clock goes on while nobody listens', () => {
  const { channels, clock, id, db } = setup();
  const a = channels.program(id);
  const planned = db.prepare('SELECT COUNT(*) AS n FROM channel_slots').get().n;
  const next = a.upcoming[1];
  clock.t = next.startsAt + 5000;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_slots').get().n, planned, 'no work in between');
  assert.equal(channels.program(id).current.id, next.id);
  clock.t += 5 * 24 * 60 * MIN; // days later: something is on, in the middle of the day
  const later = channels.program(id);
  assert.ok(later.current.startsAt <= clock.t && ends(later.current) > clock.t);
});

test('a sequential channel moves on by the time that passed', () => {
  const { channels, clock, id } = setup(20, { order: 'sequential' });
  const last = channels.program(id, { count: 100 }).upcoming.at(-1);
  const hours = 5 * 60 * MIN; // 100 tracks of 3 min = 5 rounds, plus 30 s
  clock.t = ends(last) + hours + 30_000;
  const p = channels.program(id);
  assert.equal(p.current.track.id, (last.track.id % 20) + 1);
  assert.equal(clock.t - p.current.startsAt, 30_000);
});

test('a skip counts for all, a moment later, and only once', () => {
  const { channels, clock, id } = setup();
  const changed = [];
  channels.on('change', (cid) => changed.push(cid));
  const before = channels.program(id);
  assert.equal(channels.skip(id, before.current.id), true);
  const p = channels.program(id);
  assert.equal(p.current.id, before.current.id, 'still on air during the lead time');
  assert.equal(ends(p.current), clock.t + SKIP_LEAD_MS);
  assert.equal(p.upcoming[0].startsAt, clock.t + SKIP_LEAD_MS);
  assert.equal(p.upcoming[1].startsAt, ends(p.upcoming[0]), 'the rest follows');
  assert.equal(channels.skip(id, before.current.id), false, 'second tap');
  clock.t += SKIP_LEAD_MS;
  assert.equal(channels.program(id).current.id, before.upcoming[0].id);
  assert.equal(channels.skip(id, before.current.id), false, 'a device that lags behind');
  assert.deepEqual(changed, [id]);
});

test('skipping can be turned off per channel', () => {
  const { channels, id } = setup(20, { skip: 'off' });
  assert.throws(() => channels.skip(id, null), { status: 403 });
});

test('rules pick the tracks; no repeats and no artist twice in a row', () => {
  const { channels, id } = setup(20, { genres: ['rock'], yearTo: 1998, noRepeatHours: 8, artistGap: 2 });
  const p = channels.program(id, { count: 7 });
  const all = [p.current, ...p.upcoming].map((s) => s.track);
  assert.ok(all.every((x) => x.genre === 'Rock' && x.year <= 1998));
  assert.equal(new Set(all.map((x) => x.id)).size, all.length);
  for (let i = 1; i < all.length; i++) assert.notEqual(all[i].artist, all[i - 1].artist);
});

test('a tiny channel repeats instead of falling silent, an empty one says so', () => {
  const one = setup(1);
  assert.ok(one.channels.program(one.id).upcoming.length >= 3);
  const none = setup(5, { genres: ['Polka'] });
  const p = none.channels.program(none.id);
  assert.equal(p.current, null);
  assert.deepEqual(p.upcoming, []);
});

test('new settings keep the running track and replace what follows', () => {
  const { channels, id } = setup();
  const before = channels.program(id);
  channels.update(id, { config: { genres: ['Jazz'] } });
  const p = channels.program(id);
  assert.equal(p.current.id, before.current.id);
  assert.ok(p.upcoming.every((s) => s.track.genre === 'Jazz'));
  assert.equal(p.upcoming[0].startsAt, ends(p.current));
});

test('a deleted track leaves no hole', () => {
  const { channels, id, db, clock } = setup();
  const p = channels.program(id);
  db.prepare('DELETE FROM tracks WHERE id IN (?, ?)').run(p.current.track.id, p.upcoming[1].track.id);
  const q = channels.program(id);
  assert.equal(q.current.startsAt, clock.t);
  assert.equal(q.upcoming[0].startsAt, ends(q.current));
});

test('an exact length corrects the plan', () => {
  const { channels, id } = setup();
  const p = channels.program(id);
  channels.setDuration(p.upcoming[0].track.id, 170);
  const q = channels.program(id);
  assert.equal(q.upcoming[0].duration, 170_000);
  assert.equal(q.upcoming[1].startsAt, q.upcoming[0].startsAt + 170_000);
});

test('channel numbers, listeners and suggestions', () => {
  const { channels, id, clock } = setup();
  assert.equal(channels.get(id).number, 1);
  assert.equal(channels.create({ name: 'Two' }).number, 2);
  assert.throws(() => channels.create({ name: 'X', number: 2 }), { status: 409 });
  assert.throws(() => channels.create({ name: ' ' }), { status: 400 });
  channels.tuneIn(id, 'a');
  channels.tuneIn(id, 'b');
  assert.equal(channels.listeners(id), 2);
  channels.tuneOut(id, 'b');
  assert.equal(channels.listeners(id), 1);
  clock.t += MIN;
  assert.equal(channels.listeners(id), 0, 'a device that vanished no longer counts');
  assert.deepEqual(channels.suggestions({ min: 10 }).map((s) => s.value), ['Jazz', 'Rock', 1990]);
  channels.create({ name: 'Jazz', config: { genres: ['jazz'] } });
  assert.ok(!channels.suggestions({ min: 10 }).some((s) => s.value === 'Jazz'));
  assert.equal(normalizeChannel({ yearFrom: '', noRepeatHours: 'x' }).yearFrom, null);
});

test('files are made once, reported with their length, and the oldest are removed', async () => {
  const db = library(3);
  const dir = path.join(tmpDir(), 'cache');
  const src = path.join(tmpDir(), 'a.mp3');
  writeMp3(src, { title: 'A' });
  let runs = 0;
  const lengths = [];
  const media = new MediaCache(db, {
    dir, maxBytes: 1, onDuration: (id, s) => lengths.push([id, s > 0]),
    run: async ({ out }) => { runs++; fs.copyFileSync(src, out); },
  });
  const [x, y] = await Promise.all([media.get(1), media.get(1)]);
  assert.equal(x.path, y.path);
  assert.equal(x.type, 'audio/mp4');
  assert.equal(runs, 1);
  assert.deepEqual(lengths, [[1, true]]);
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(x.path, old, old);
  const z = await media.get(2);
  assert.ok(!fs.existsSync(x.path), 'unused file removed');
  assert.ok(fs.existsSync(z.path), 'fresh file stays even above the limit');
  assert.equal(await media.get(99), null);

  db.prepare("UPDATE tracks SET mime = 'audio/flac' WHERE id = 3").run();
  assert.equal((await media.get(3)).path, '/m/3.mp3', 'exact formats are served as they are');
  const failing = new MediaCache(db, { dir, run: async () => { throw new Error('no ffmpeg'); } });
  assert.equal((await failing.get(3, 'aac')).path, '/m/3.mp3', 'without ffmpeg the original plays');
});

let server;
let base;
before(async () => {
  const root = tmpDir();
  for (let i = 1; i <= 4; i++) writeMp3(path.join(root, 'music', `${i}.mp3`), { title: `T${i}`, artist: `A${i}`, album: 'X', genre: 'Rock' });
  const db = openDb(':memory:');
  const scanner = new Scanner(db, { musicDir: path.join(root, 'music'), coverDir: path.join(root, 'covers') });
  await scanner.scan();
  db.exec('UPDATE tracks SET duration = 200');
  server = createServer({ db, scanner, coverDir: path.join(root, 'covers') });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); server.closeAllConnections(); });

test('API: create, tune in, skip reaches other devices, now playing', async () => {
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  assert.ok(Math.abs((await call('GET', '/api/time')).body.now - Date.now()) < 1000);
  assert.equal((await call('POST', '/api/channels/preview', { genres: ['Rock'] })).body.tracks, 4);
  const c = (await call('POST', '/api/channels', { name: 'Rock', config: { genres: ['Rock'] } })).body;
  const p = (await call('GET', `/api/channels/${c.id}/program?client=one`)).body;
  assert.equal(p.listeners, 1);
  const list = (await call('GET', '/api/channels')).body;
  assert.equal(list[0].current.id, p.current.id);

  const abort = new AbortController();
  const reader = (await fetch(`${base}/api/events`, { signal: abort.signal })).body.getReader();
  await reader.read(); // the queue snapshot
  assert.equal((await call('POST', `/api/channels/${c.id}/skip`, { from: p.current.id })).body.skipped, true);
  const event = new TextDecoder().decode((await reader.read()).value);
  assert.match(event, /^event: program\n/);
  assert.equal(JSON.parse(event.split('data: ')[1]).upcoming[0].id, p.upcoming[0].id);
  abort.abort();

  const now = (await call('GET', `/api/channels/${c.id}/now`)).body;
  assert.equal(now.title, p.current.track.title);
  assert.equal(now.channel.name, 'Rock');
  assert.equal(now.next.title, p.upcoming[0].track.title);
  assert.equal((await fetch(`${base}/api/tracks/${p.current.track.id}/exact`, { headers: { Range: 'bytes=0-9' } })).status, 206);
  assert.equal((await call('GET', '/api/channels/99/program')).status, 404);
  assert.equal((await call('DELETE', `/api/channels/${c.id}`)).status, 200);
});
