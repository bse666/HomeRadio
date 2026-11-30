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
  writeMp3(path.join(musicDir, '1.mp3'), { title: 'Song Eins', artist: 'Alpha', album: 'Erstling', genre: 'Rock', track: 1 }, { cover: PNG_1PX });
  writeMp3(path.join(musicDir, '2.mp3'), { title: 'Song Zwei', artist: 'Alpha', album: 'Erstling', genre: 'Rock', track: 2 });
  writeMp3(path.join(musicDir, '3.mp3'), { title: 'Blue_Note 100%', artist: 'Beta', album: 'Nacht', genre: 'jazz' });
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

test('Statistik', async () => {
  const { body } = await get('/api/stats');
  assert.equal(body.tracks, 3);
  assert.equal(body.albums, 2);
  assert.equal(body.artists, 2);
  assert.equal(body.genres, 2);
});

test('Genres, Künstler und Alben mit Filter', async () => {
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
  assert.deepEqual(album.tracks.map((t) => t.title), ['Song Eins', 'Song Zwei']);
  assert.equal((await get('/api/albums/9999')).status, 404);
});

test('Titel, Shuffle und Suche (Sonderzeichen werden nicht als Platzhalter gewertet)', async () => {
  assert.equal((await get('/api/tracks?genre=Rock&shuffle=1')).body.length, 2);
  assert.equal((await get('/api/tracks?limit=1')).body.length, 1);
  const s = (await get('/api/search?q=100%25')).body;
  assert.deepEqual(s.tracks.map((t) => t.title), ['Blue_Note 100%']);
  assert.equal((await get('/api/search?q=_')).body.tracks.length, 0);
  assert.deepEqual((await get('/api/search?q=alp')).body.artists.map((a) => a.name), ['Alpha']);
});

test('Stream mit Range-Anfragen', async () => {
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

test('Cover und statische Dateien', async () => {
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

test('Scan per API anstoßen', async () => {
  const r = await get('/api/scan', { method: 'POST' });
  assert.equal(r.status, 202);
});

test('Adresse lesen, speichern und in der Playlist verwenden', async () => {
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
  assert.match(m3u[1], /^#EXTINF:\d+,Alpha - Song Eins$/);
  assert.match(m3u[2], /^http:\/\/192\.168\.1\.10:8420\/api\/tracks\/\d+\/stream$/);

  await put({ baseUrl: '' });
  assert.equal((await get('/api/address')).body.source, 'request');
});
