import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Scanner } from '../src/scanner.js';
import { createServer } from '../src/server.js';
import { writeMp3, tmpDir, PNG_1PX } from './helpers.js';
import { AddressBook } from '../src/address.js';

let server;
let base;

before(async () => {
  const root = tmpDir();
  const musicDir = path.join(root, 'music');
  const coverDir = path.join(root, 'covers');
  writeMp3(path.join(musicDir, '1.mp3'), { title: 'Song One', artist: 'Alpha', album: 'Debut', genre: 'Rock', track: 1 }, { cover: PNG_1PX });
  writeMp3(path.join(musicDir, '2.mp3'), { title: 'Song Two', artist: 'Alpha', album: 'Debut', genre: 'Rock', track: 2 });
  writeMp3(path.join(musicDir, '3.mp3'), { title: 'Blue_Note 100%', artist: 'Beta', album: 'Night', genre: 'jazz' });
  const db = openDb(':memory:');
  const scanner = new Scanner(db, { musicDir, coverDir });
  await scanner.scan();
  server = createServer({ db, scanner, coverDir, addresses: new AddressBook(path.join(root, 'settings.json')) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const get = async (p, init) => {
  const r = await fetch(base + p, init);
  return { status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
};

test('stats', async () => {
  const { body } = await get('/api/stats');
  assert.equal(body.tracks, 3);
  assert.equal(body.albums, 2);
  assert.equal(body.artists, 2);
  assert.equal(body.genres, 2);
});

test('genres, artists and albums with filters', async () => {
  const genres = (await get('/api/genres')).body;
  assert.deepEqual(genres.map((g) => [g.name, g.trackCount]), [['Jazz', 1], ['Rock', 2]]);
  assert.ok(genres.find((g) => g.name === 'Rock').coverAlbumId);

  const artists = (await get('/api/artists?genre=rock')).body;
  assert.deepEqual(artists.map((a) => a.name), ['Alpha']);

  const albums = (await get('/api/albums?artist=alpha')).body;
  assert.equal(albums.length, 1);
  assert.equal(albums[0].trackCount, 2);
  assert.equal(albums[0].hasCover, true);

  const album = (await get(`/api/albums/${albums[0].id}`)).body;
  assert.deepEqual(album.tracks.map((t) => t.title), ['Song One', 'Song Two']);
  assert.equal((await get('/api/albums/9999')).status, 404);
});

test('tracks, shuffle and search (special characters are not wildcards)', async () => {
  assert.equal((await get('/api/tracks?genre=Rock&shuffle=1')).body.length, 2);
  assert.equal((await get('/api/tracks?limit=1')).body.length, 1);
  const s = (await get('/api/search?q=100%25')).body;
  assert.deepEqual(s.tracks.map((t) => t.title), ['Blue_Note 100%']);
  assert.equal((await get('/api/search?q=_')).body.tracks.length, 0);
  assert.deepEqual((await get('/api/search?q=alp')).body.artists.map((a) => a.name), ['Alpha']);
});

test('stream with range requests', async () => {
  const [t] = (await get('/api/tracks?limit=1')).body;
  const full = await get(`/api/tracks/${t.id}/stream`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/mpeg');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');

  const part = await get(`/api/tracks/${t.id}/stream`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal(part.body.length, 10);
  assert.equal(part.body.subarray(0, 3).toString(), 'ID3');
  assert.match(part.headers.get('content-range'), /^bytes 0-9\/\d+$/);

  const bad = await get(`/api/tracks/${t.id}/stream`, { headers: { Range: 'bytes=99999999-' } });
  assert.equal(bad.status, 416);
});

test('covers and static files', async () => {
  const [album] = (await get('/api/albums?artist=Alpha')).body;
  const cover = await get(`/api/albums/${album.id}/cover`);
  assert.equal(cover.status, 200);
  assert.equal(cover.headers.get('content-type'), 'image/png');

  const index = await get('/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.equal((await get('/%2e%2e/package.json')).status, 404);
  assert.equal((await get('/api/unbekannt')).status, 404);
});

test('start a scan through the API', async () => {
  const r = await get('/api/scan', { method: 'POST' });
  assert.equal(r.status, 202);
});

test('read and save the address and use it in the playlist', async () => {
  let a = (await get('/api/address')).body;
  assert.equal(a.source, 'request');
  assert.equal(a.loopback, true);

  const proxied = (await get('/api/address', { headers: { 'X-Forwarded-Host': 'radio.home', 'X-Forwarded-Proto': 'https' } })).body;
  assert.equal(proxied.baseUrl, 'https://radio.home');

  const put = (body) => fetch(`${base}/api/address`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await put({ baseUrl: 'http://' })).status, 400);
  a = await (await put({ baseUrl: '192.168.1.10:8420' })).json();
  assert.deepEqual([a.baseUrl, a.source, a.loopback, a.saved], ['http://192.168.1.10:8420', 'saved', false, 'http://192.168.1.10:8420']);

  const m3u = (await (await fetch(`${base}/playlist.m3u?genre=Rock`)).text()).trim().split('\n');
  assert.equal(m3u[0], '#EXTM3U');
  assert.equal(m3u.length, 5);
  assert.match(m3u[1], /^#EXTINF:\d+,Alpha - Song One$/);
  assert.match(m3u[2], /^http:\/\/192\.168\.1\.10:8420\/api\/tracks\/\d+\/stream$/);

  await put({ baseUrl: '' });
  assert.equal((await get('/api/address')).body.source, 'request');
});

test('queue API, event stream and party wishes', async () => {
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const put = (p, body) => fetch(`${base}${p}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual((await get('/api/config')).body, { language: 'de', pin: false, dj: true, airplay: false, party: false });
  assert.match((await get('/api/version')).body.version, /^\d+\.\d+\.\d+/);

  await put('/api/queue/auto', { mode: 'off' });
  const tracks = (await get('/api/tracks')).body;
  let s = await (await post('/api/queue/play', { trackIds: tracks.map((t) => t.id) })).json();
  assert.equal(s.current.track.id, tracks[0].id);
  assert.equal(s.upcoming.length, 2);

  // event stream sends the current state right away and again after a change
  const ctrl = new AbortController();
  const es = await fetch(`${base}/api/events`, { signal: ctrl.signal });
  assert.equal(es.headers.get('content-type'), 'text/event-stream');
  const reader = es.body.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await read(), /^event: queue\ndata: \{/);
  await post('/api/queue/next', { from: s.current.id });
  assert.match(await read(), new RegExp(`"title":"${tracks[1].title}"`));
  ctrl.abort();

  assert.equal((await post('/api/guest/wish', { trackId: tracks[0].id, guest: 'Ann' })).status, 403);
  await put('/api/party', { enabled: true, approval: true });
  const wish = await post('/api/guest/wish', { trackId: tracks[0].id, guest: 'Ann' });
  assert.equal(wish.status, 201);
  const { id } = await wish.json();
  s = await (await post(`/api/queue/${id}/approve`)).json();
  assert.ok(s.upcoming.some((i) => i.id === id && i.requestedBy === 'Ann'));
  assert.equal((await fetch(`${base}/api/queue/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${base}/api/queue/99999`, { method: 'DELETE' })).status, 404);
  await put('/api/party', { enabled: false });
});

test('guest page, guest API and QR code', async () => {
  const page = await get('/wish');
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body.toString(), /href="#\/|href="\/#/, 'no links into the app');
  const put = (p, body) => fetch(`${base}${p}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  await put('/api/party', { enabled: false });
  assert.deepEqual((await get('/api/guest/search?q=song')).body, [], 'no search while party mode is off');
  await put('/api/party', { enabled: true, approval: false });
  const found = (await get('/api/guest/search?q=song')).body;
  assert.deepEqual(found.map((x) => x.title).sort(), ['Song One', 'Song Two']);
  assert.deepEqual(Object.keys(found[0]).sort(), ['albumId', 'artist', 'hasCover', 'id', 'title']);

  const state = (await get('/api/guest/state')).body;
  assert.equal(state.party.enabled, true);
  assert.ok(!('auto' in state) && !('pending' in state), 'guests see no settings');

  const qr = await get('/api/party/qr.svg');
  assert.equal(qr.headers.get('content-type'), 'image/svg+xml');
  assert.match(qr.body.toString(), /^<svg/);
  await put('/api/party', { enabled: false });
});
