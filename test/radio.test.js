import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Scanner } from '../src/scanner.js';
import { createServer } from '../src/server.js';
import { PlayQueue } from '../src/queue.js';
import { Radio, IcyStripper, parsePlaylist, checkUrl } from '../src/radio.js';
import { writeMp3, tmpDir } from './helpers.js';

const METAINT = 16;
const AUDIO = Buffer.from('0123456789abcdef'.repeat(4)); // 64 bytes of "audio"

/** Metadata block: length byte + padded text. */
function metaBlock(text) {
  const n = Math.ceil(Buffer.byteLength(text) / 16);
  const b = Buffer.alloc(1 + n * 16);
  b[0] = n;
  b.write(text, 1);
  return b;
}

/** A Shoutcast-like station: answers "ICY 200 OK" with metadata every METAINT bytes, plus a .pls file. */
let station;
let stationBase;
let server;
let base;
let queue;
let searched = [];

before(async () => {
  station = net.createServer((sock) => {
    sock.once('data', (req) => {
      const line = req.toString().split('\r\n')[0];
      if (line.startsWith('GET /list.pls')) {
        const body = `[playlist]\nNumberOfEntries=1\nFile1=${stationBase}/live\nTitle1=Test FM\n`;
        sock.end(`HTTP/1.1 200 OK\r\nContent-Type: audio/x-scpls\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      } else if (line.startsWith('GET /moved')) {
        sock.end(`HTTP/1.1 302 Found\r\nLocation: /live\r\nContent-Length: 0\r\n\r\n`);
      } else if (line.startsWith('GET /open')) { // stays on air until the client leaves
        sock.write(`ICY 200 OK\r\nContent-Type: audio/mpeg\r\nicy-metaint: ${METAINT}\r\n\r\n`);
        sock.write(Buffer.concat([AUDIO.subarray(0, METAINT), metaBlock("StreamTitle='Open - Air';")]));
      } else if (line.startsWith('GET /live')) {
        const wantsMeta = /icy-metadata:\s*1/i.test(req.toString());
        sock.write(`ICY 200 OK\r\nContent-Type: audio/aacp\r\n${wantsMeta ? `icy-metaint: ${METAINT}\r\n` : ''}\r\n`);
        const parts = [];
        for (let i = 0; i < AUDIO.length; i += METAINT) {
          parts.push(AUDIO.subarray(i, i + METAINT));
          if (wantsMeta) parts.push(i === 0 ? metaBlock("StreamTitle='Artist - Song';") : Buffer.from([0]));
        }
        sock.end(Buffer.concat(parts));
      } else {
        sock.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      }
    });
  });
  await new Promise((r) => station.listen(0, '127.0.0.1', r));
  stationBase = `http://127.0.0.1:${station.address().port}`;

  const root = tmpDir();
  const musicDir = path.join(root, 'music');
  writeMp3(path.join(musicDir, '1.mp3'), { title: 'Song One', artist: 'Alpha', album: 'Debut', genre: 'Rock', track: 1 });
  const db = openDb(':memory:');
  const scanner = new Scanner(db, { musicDir, coverDir: path.join(root, 'covers') });
  await scanner.scan();
  queue = new PlayQueue(db);
  const fetchImpl = async (url) => {
    searched.push(url);
    if (url.includes('bad1')) throw new Error('down');
    return {
      ok: true,
      json: async () => [
        { stationuuid: 'u-1', name: ' Jazz FM ', url: 'http://x/jazz.pls', url_resolved: 'http://x/jazz', favicon: 'https://x/icon.png', tags: 'jazz', countrycode: 'DE', codec: 'MP3', bitrate: 128 },
        { stationuuid: 'u-2', name: 'Broken', url: '', url_resolved: '' },
      ],
    };
  };
  const radio = new Radio(db, { userAgent: 'HomeRadio/test', fetchImpl, hosts: ['bad1.example', 'good.example'] });
  server = createServer({ db, scanner, coverDir: path.join(root, 'covers'), queue, radio });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); station.close(); });

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), headers: r.headers };
};

test('playlist parsing and URL checks', () => {
  assert.equal(parsePlaylist('[playlist]\nFile1=http://a/b\nFile2=http://c'), 'http://a/b');
  assert.equal(parsePlaylist('#EXTM3U\n#EXTINF:-1,X\nhttps://s/live.mp3\n'), 'https://s/live.mp3');
  assert.equal(parsePlaylist('nothing here'), null);
  assert.throws(() => checkUrl('file:///etc/passwd'), /http and https/);
  assert.throws(() => checkUrl('http://u:p@host/'), /credentials/);
  assert.throws(() => checkUrl('not a url'), /Invalid URL/);
});

test('ICY metadata is stripped and titles reported, across chunk borders', async () => {
  const titles = [];
  const s = new IcyStripper(4, (t) => titles.push(t));
  const out = [];
  s.on('data', (c) => out.push(c));
  const meta = metaBlock("StreamTitle='A - B';StreamUrl='';");
  const data = Buffer.concat([Buffer.from('abcd'), meta, Buffer.from('efgh'), Buffer.from([0]), Buffer.from('ij')]);
  for (let i = 0; i < data.length; i += 3) s.write(data.subarray(i, i + 3)); // awkward chunk sizes
  s.end();
  await new Promise((r) => s.on('end', r));
  assert.equal(Buffer.concat(out).toString(), 'abcdefghij');
  assert.deepEqual(titles, ['A - B']);
});

test('search uses the next mirror and maps the catalogue', async () => {
  const { status, body } = await call('GET', '/api/radio/search?q=jazz&country=de');
  assert.equal(status, 200);
  assert.equal(searched.length, 2);
  assert.match(searched[1], /^https:\/\/good\.example\/json\/stations\/search\?.*name=jazz.*countrycode=DE/);
  assert.deepEqual(body, [{ uuid: 'u-1', name: 'Jazz FM', url: 'http://x/jazz', homepage: null, favicon: 'https://x/icon.png', tags: 'jazz', country: 'DE', codec: 'MP3', bitrate: 128 }]);
});

test('stations: add (playlist resolved), list, duplicate uuid, delete', async () => {
  const bad = await call('POST', '/api/radio', { name: 'X', url: 'ftp://nope' });
  assert.equal(bad.status, 400);
  const a = await call('POST', '/api/radio', { name: 'Test FM', url: `${stationBase}/list.pls`, uuid: 'abc' });
  assert.equal(a.status, 201);
  assert.equal(a.body.url, `${stationBase}/live`);
  const again = await call('POST', '/api/radio', { name: 'Test FM', url: `${stationBase}/live`, uuid: 'abc' });
  assert.equal(again.body.id, a.body.id);
  const b = await call('POST', '/api/radio', { name: 'Another', url: `${stationBase}/moved` });
  assert.deepEqual((await call('GET', '/api/radio')).body.map((s) => s.name), ['Another', 'Test FM']);
  assert.equal((await call('DELETE', `/api/radio/${b.body.id}`)).body.length, 1);
  assert.equal((await call('DELETE', '/api/radio/9999')).status, 404);
});

test('playing a station: proxy strips metadata, title reaches the snapshot, queue resumes', async () => {
  const st = (await call('GET', '/api/radio')).body[0];
  await call('POST', '/api/queue/play', { trackIds: [1] });
  const played = await call('POST', `/api/radio/${st.id}/play`);
  assert.deepEqual(played.body.radio, { id: st.id, name: 'Test FM', favicon: null, title: null, cover: null });
  assert.equal(played.body.current.track.title, 'Song One'); // the queue keeps its place

  const stream = await call('GET', `/api/radio/${st.id}/stream`);
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), 'audio/aac');
  assert.deepEqual(stream.body, AUDIO);
  assert.equal(queue.snapshot().radio.title, 'Artist - Song');

  const stopped = await call('POST', '/api/radio/stop');
  assert.equal(stopped.body.radio, null);
  await call('POST', `/api/radio/${st.id}/play`);
  const next = await call('POST', '/api/queue/play', { trackIds: [1] });
  assert.equal(next.body.radio, null, 'playing tracks leaves the radio');
  assert.equal((await call('GET', '/api/radio/9999/stream')).status, 404);
});

test('now playing of a station somebody listens to, without selecting it', async () => {
  const added = (await call('POST', '/api/radio', { name: 'Open FM', url: `${stationBase}/open` })).body;
  const now = () => call('GET', `/api/radio/${added.id}/now`);
  assert.deepEqual((await now()).body, { title: null, cover: null });

  const before = queue.snapshot();
  const abort = new AbortController();
  const stream = await fetch(`${base}/api/radio/${added.id}/stream`, { signal: abort.signal });
  await stream.body.getReader().read();
  assert.equal((await now()).body.title, 'Open - Air');
  assert.equal(queue.snapshot().radio, before.radio, 'reading does not change what HomeRadio plays');

  abort.abort();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual((await now()).body, { title: null, cover: null });
  await call('DELETE', `/api/radio/${added.id}`);
});
