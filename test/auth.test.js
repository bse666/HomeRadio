import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Scanner } from '../src/scanner.js';
import { createServer } from '../src/server.js';
import { DjAuth } from '../src/auth.js';
import { AddressBook } from '../src/address.js';
import { writeMp3, tmpDir } from './helpers.js';

let server;
let base;

before(async () => {
  const root = tmpDir();
  const musicDir = path.join(root, 'music');
  writeMp3(path.join(musicDir, '1.mp3'), { title: 'Tune', artist: 'X', album: 'Y' });
  const db = openDb(':memory:');
  const scanner = new Scanner(db, { musicDir, coverDir: path.join(root, 'covers') });
  await scanner.scan();
  server = createServer({
    db, scanner, coverDir: path.join(root, 'covers'), auth: new DjAuth('4711'),
    addresses: new AddressBook(path.join(root, 'settings.json')),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const req = (p, { method = 'GET', body, cookie } = {}) => fetch(base + p, {
  method,
  headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

test('with a DJ PIN only the guest page and its API are open', async () => {
  for (const p of ['/', '/wish', '/app.js', '/api/health', '/api/version', '/api/guest/state', '/api/guest/search?q=tu', '/api/party/qr.svg']) {
    assert.equal((await req(p)).status, 200, p);
  }
  assert.deepEqual(await (await req('/api/config')).json(), { language: 'de', pin: true, dj: false, airplay: false, party: false });
  for (const p of ['/api/queue', '/api/stats', '/api/tracks', '/api/address', '/api/events', '/playlist.m3u', '/api/tracks/1/stream']) {
    assert.equal((await req(p)).status, 401, p);
  }
  assert.equal((await req('/api/party', { method: 'PUT', body: { enabled: true } })).status, 401);
  assert.equal((await req('/api/queue/clear', { method: 'POST' })).status, 401);
});

test('login with the right PIN sets a cookie that unlocks the DJ functions', async () => {
  assert.equal((await req('/api/login', { method: 'POST', body: { pin: '0000' } })).status, 401);
  const ok = await req('/api/login', { method: 'POST', body: { pin: '4711' } });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
  assert.equal((await req('/api/queue', { cookie })).status, 200);
  assert.equal((await req('/api/queue', { cookie: 'homeradio_dj=forged' })).status, 401);
  assert.deepEqual(await (await req('/api/config', { cookie })).json(), { language: 'de', pin: true, dj: true, airplay: false, party: false });
});
