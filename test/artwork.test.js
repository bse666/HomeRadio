import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Scanner } from '../src/scanner.js';
import { PlayQueue } from '../src/queue.js';
import { createServer } from '../src/server.js';
import { DjAuth } from '../src/auth.js';
import { RadioArtwork, parseStreamTitle, normalize, sameName } from '../src/artwork.js';
import { writeMp3, tmpDir, PNG_1PX } from './helpers.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

/** Fake fetch: answers iTunes, MusicBrainz, Cover Art Archive and image downloads from a table. */
function fakeFetch({ itunes = [], recordings = [], caa = new Set(), failItunes = false } = {}) {
  const calls = [];
  const res = (body, { status = 200, type = 'application/json' } = {}) => ({
    ok: status < 400, status,
    headers: new Headers({ 'content-type': type }),
    json: async () => body,
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length),
  });
  const impl = async (url, opts = {}) => {
    calls.push(url);
    const u = new URL(url);
    if (u.host === 'itunes.apple.com') {
      if (failItunes) throw new Error('offline');
      return res({ results: itunes });
    }
    if (u.host === 'musicbrainz.org') return res({ recordings });
    if (u.host === 'coverartarchive.org') {
      const id = u.pathname.split('/')[2];
      if (opts.method === 'HEAD') return res(null, { status: caa.has(id) ? 200 : 404 });
      return res(JPEG, { type: 'image/jpeg' });
    }
    if (u.host === 'img.example') return res(JPEG, { type: 'image/jpeg' });
    return res(null, { status: 404 });
  };
  return { impl, calls };
}

function setup(fetchOpts, extra = {}) {
  const root = tmpDir();
  const db = openDb(':memory:');
  const { impl, calls } = fakeFetch(fetchOpts);
  let clock = 1_000_000;
  const artwork = new RadioArtwork(db, { dir: path.join(root, 'artwork'), fetchImpl: impl, now: () => clock, ...extra });
  return { root, db, artwork, calls, tick: (ms) => { clock += ms; } };
}

test('stream titles are split and names compared loosely', () => {
  assert.deepEqual(parseStreamTitle('Daft Punk - One More Time'), { artist: 'Daft Punk', title: 'One More Time' });
  assert.deepEqual(parseStreamTitle('A – B – C'), { artist: 'A', title: 'B – C' });
  assert.equal(parseStreamTitle('Werbung'), null);
  assert.equal(parseStreamTitle(''), null);
  assert.equal(normalize('Beyoncé feat. Jay-Z'), 'beyonce');
  assert.equal(normalize('Song (Radio Edit) [2011 Remaster]'), 'song');
  assert.ok(sameName('The Beatles', 'Beatles'));
  assert.ok(sameName('Simon & Garfunkel', 'Simon and Garfunkel'));
  assert.ok(!sameName('Muse', 'Museum'));
});

test('iTunes hit is downloaded, cached and served; only artist and title are sent', async () => {
  const { artwork, calls, root } = setup({
    itunes: [
      { artistName: 'Someone Else', trackName: 'Hello', artworkUrl100: 'https://img.example/wrong/100x100bb.jpg' },
      { artistName: 'Adele', trackName: 'Hello', artworkUrl100: 'https://img.example/a/100x100bb.jpg' },
    ],
  });
  const url = await artwork.find('Adele - Hello (Radio Edit)');
  assert.match(url, /^\/api\/artwork\/[0-9a-f]{40}\.jpg$/);
  const search = new URL(calls[0]);
  assert.equal(search.searchParams.get('term'), 'adele hello');
  assert.equal(calls[1], 'https://img.example/a/600x600bb.jpg');
  const file = artwork.file(url.split('/').pop());
  assert.deepEqual(fs.readFileSync(file), JPEG);
  assert.ok(file.startsWith(path.join(root, 'artwork')));
  // second time: from the cache, no request
  const before = calls.length;
  assert.equal(await artwork.find('Adele - Hello'), url);
  assert.equal(calls.length, before);
  assert.equal(artwork.file('../etc/passwd'), null);
});

test('MusicBrainz and the Cover Art Archive are the fallback', async () => {
  const { artwork, calls } = setup({
    itunes: [],
    recordings: [
      { score: 100, title: 'Obscure Song', 'artist-credit': [{ name: 'Tiny Band' }], releases: [{ id: 'r-none' }, { id: 'r-art' }] },
    ],
    caa: new Set(['r-art']),
  });
  const url = await artwork.find('Tiny Band - Obscure Song');
  assert.match(url, /^\/api\/artwork\//);
  assert.ok(calls.some((c) => c.includes('musicbrainz.org/ws/2/recording')));
  assert.ok(calls.includes('https://coverartarchive.org/release/r-art/front-500'));
});

test('misses are remembered for a week, errors for an hour', async () => {
  const miss = setup({ itunes: [], recordings: [] });
  assert.equal(await miss.artwork.find('Nobody - Nothing'), null);
  const n = miss.calls.length;
  assert.equal(await miss.artwork.find('Nobody - Nothing'), null);
  assert.equal(miss.calls.length, n);
  miss.tick(8 * 24 * 3600_000);
  await miss.artwork.find('Nobody - Nothing');
  assert.ok(miss.calls.length > n);

  const down = setup({ failItunes: true, recordings: [] });
  assert.equal(await down.artwork.find('A - B'), null);
  const m = down.calls.length;
  down.tick(30 * 60_000);
  await down.artwork.find('A - B');
  assert.equal(down.calls.length, m);
  down.tick(31 * 60_000);
  await down.artwork.find('A - B');
  assert.ok(down.calls.length > m);
});

test('own library first; offline mode never asks the internet', async () => {
  const { root, db, artwork, calls } = setup({ itunes: [] }, { online: false });
  const musicDir = path.join(root, 'music');
  writeMp3(path.join(musicDir, 'a.mp3'), { title: 'Local Song', artist: 'Home Band', album: 'Home', track: 1 }, { cover: PNG_1PX });
  await new Scanner(db, { musicDir, coverDir: path.join(root, 'covers') }).scan();
  const albumId = db.prepare('SELECT id FROM albums').get().id;
  assert.equal(await artwork.find('home band - local song'), `/api/albums/${albumId}/cover`);
  assert.equal(await artwork.find('Other - Song'), null);
  assert.equal(await artwork.find('Station jingle'), null);
  assert.equal(calls.length, 0);
});

test('queue: the cover follows the title and is dropped when the title changes', async () => {
  const db = openDb(':memory:');
  const queue = new PlayQueue(db);
  let release;
  queue.artwork = { find: (t) => (t === 'A - Slow' ? new Promise((r) => { release = () => r('/api/artwork/slow.jpg'); }) : Promise.resolve(t === 'A - B' ? '/api/artwork/x.jpg' : null)) };
  queue.playRadio({ id: 1, name: 'FM', favicon: null });
  queue.setRadioTitle(1, 'A - B');
  assert.equal(queue.radio.cover, null);
  await new Promise((r) => setImmediate(r));
  assert.equal(queue.snapshot().radio.cover, '/api/artwork/x.jpg');
  queue.setRadioTitle(1, 'A - Slow');
  assert.equal(queue.radio.cover, null);
  queue.setRadioTitle(1, 'C - D'); // title moved on before the slow lookup finished
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(queue.radio.cover, null);
});

test('artwork route is public and serves only cached files', async () => {
  const { root, db, artwork } = setup({ itunes: [{ artistName: 'Adele', trackName: 'Hello', artworkUrl100: 'https://img.example/a/100x100bb.jpg' }] });
  const url = await artwork.find('Adele - Hello');
  const server = createServer({ db, scanner: { scan: async () => {} }, coverDir: path.join(root, 'covers'), auth: new DjAuth('1234'), artwork });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await fetch(base + url);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), JPEG);
    assert.equal((await fetch(`${base}/api/artwork/${'0'.repeat(40)}.jpg`)).status, 404);
  } finally {
    server.close();
  }
});
