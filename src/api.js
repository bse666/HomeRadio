import fs from 'node:fs';
import path from 'node:path';

import { renderSVG } from 'uqr';
import { TRACK_COLS } from './queue.js';
import { DjAuth } from './auth.js';
import { appVersion } from './version.js';
import { Radio } from './radio.js';
import { LibrarySearch } from './search.js';
import { fsPath } from './paths.js';
const ALBUM_COLS = `a.id, a.title, a.artist, a.year, (a.cover IS NOT NULL) AS hasCover, COUNT(t.id) AS trackCount`;
const NOCASE = 'COLLATE NOCASE';

/** "?, ?, ?" for an IN list (NULL when empty, so the query stays valid and finds nothing). */
const marks = (list) => (list.length ? list.map(() => '?').join(', ') : 'NULL');
const byKey = (rows, key) => new Map(rows.map((r) => [r[key], r]));
/** Rows in the order of the given ids (the search ranking). */
const inOrder = (ids, rows) => { const m = byKey(rows, 'id'); return ids.map((id) => m.get(id)).filter(Boolean); };

const toBool = (rows) => rows.map((r) => ('hasCover' in r ? { ...r, hasCover: !!r.hasCover } : r));

function filters(params, { genre = 't.genre', artist = 'a.artist' } = {}) {
  const where = [];
  const args = [];
  if (params.get('genre')) { where.push(`${genre} = ? ${NOCASE}`); args.push(params.get('genre')); }
  if (params.get('artist')) { where.push(`${artist} = ? ${NOCASE}`); args.push(params.get('artist')); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

/** Returns a handler (req, res, url) => boolean that answers /api/* and /playlist.m3u. */
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const ids = (v) => (Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : []);
const m3uSafe = (v) => String(v ?? '').replace(/[\r\n]/g, ' ');

export function createApi({ db, scanner, analyzer = null, coverDir, addresses, queue, language = 'de', auth = new DjAuth(), version = appVersion(),
  radio = new Radio(db, { userAgent: `HomeRadio/${version}` }), airplay = null, search = new LibrarySearch(db), artwork = null, media, channels }) {
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  // What each station sent last through the proxy, for clients that play it on their own.
  // Kept only while somebody listens.
  const heard = new Map(); // station id → { listeners, title, cover }
  const hear = (id, title) => {
    const entry = heard.get(id);
    if (!entry || entry.title === (title || null)) return;
    entry.title = title || null;
    entry.cover = null;
    if (!entry.title || !artwork) return;
    artwork.find(title).then((cover) => { if (entry.title === title) entry.cover = cover || null; }, () => {});
  };

  const routes = [
    ['GET', /^\/api\/health$/, (req, res) => json(res, 200, { ok: true })],
    ['GET', /^\/api\/version$/, (req, res) => json(res, 200, { version })],

    ['GET', /^\/api\/config$/, (req, res) => json(res, 200, { language, pin: auth.enabled, dj: auth.allowed(req), airplay: !!airplay?.available, party: !!queue.party.enabled })],
    ['POST', /^\/api\/login$/, async (req, res) => {
      const b = await readJson(req, 1024);
      if (!auth.check(b.pin)) {
        await new Promise((r) => setTimeout(r, 600)); // slow down guessing
        return json(res, 401, { error: 'Wrong PIN' });
      }
      res.setHeader('Set-Cookie', auth.cookieHeader());
      json(res, 200, { ok: true });
    }],

    // ----- guest wish page: read the party state, search, wish -----
    ['GET', /^\/api\/guest\/state$/, (req, res) => {
      const s = queue.snapshot();
      const slim = (i) => i && { title: i.track.title, artist: i.track.artist, albumId: i.track.albumId, hasCover: i.track.hasCover, requestedBy: i.source === 'wish' ? i.requestedBy : null };
      json(res, 200, {
        party: { enabled: s.party.enabled, approval: s.party.approval },
        current: slim(s.current),
        upcoming: s.upcoming.slice(0, 5).map(slim),
      });
    }],
    ['GET', /^\/api\/guest\/search$/, (req, res, url) => {
      const q = (url.searchParams.get('q') || '').trim();
      if (!queue.party.enabled || q.length < 2) return json(res, 200, []);
      const ids = search.search(q, { artists: 0, albums: 0, tracks: 30 }).tracks;
      json(res, 200, inOrder(ids, toBool(db.prepare(`SELECT t.id, t.title, t.artist, t.album_id AS albumId, (a.cover IS NOT NULL) AS hasCover
        FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.id IN (${marks(ids)})`).all(...ids))));
    }],
    ['POST', /^\/api\/guest\/wish$/, async (req, res) => {
      const b = await readJson(req, 4096);
      const id = queue.wish(Number(b.trackId), b.guest);
      json(res, 201, { id, pending: queue.party.approval });
    }],
    ['GET', /^\/api\/party\/qr\.svg$/, (req, res) => {
      const url = `${addresses.resolve(req.headers).baseUrl}/wish`;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
      res.end(renderSVG(url, { border: 2 }));
    }],

    // ----- shared queue -----
    ['GET', /^\/api\/queue$/, (req, res) => json(res, 200, queue.snapshot())],
    ['GET', /^\/api\/events$/, (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = () => res.write(`event: queue\ndata: ${JSON.stringify(queue.snapshot())}\n\n`);
      send();
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      queue.on('change', send);
      // a channel's program changed (skip, new settings): every device on it needs to know at once
      const sendProgram = (id) => res.write(`event: program\ndata: ${JSON.stringify(channels.program(id))}\n\n`);
      channels.on('change', sendProgram);
      req.on('close', () => { clearInterval(ping); queue.off('change', send); channels.off('change', sendProgram); });
    }],
    ['POST', /^\/api\/queue\/play$/, async (req, res) => {
      const b = await readJson(req);
      queue.playNow(ids(b.trackIds), Number(b.start) || 0);
      json(res, 200, queue.snapshot());
    }],
    ['POST', /^\/api\/queue\/add$/, async (req, res) => {
      const b = await readJson(req);
      queue.add(ids(b.trackIds), { where: b.where === 'next' ? 'next' : 'end' });
      json(res, 200, queue.snapshot());
    }],
    ['POST', /^\/api\/queue\/next$/, async (req, res) => {
      const b = await readJson(req);
      queue.next(b.from ?? null);
      json(res, 200, queue.snapshot());
    }],
    ['POST', /^\/api\/queue\/prev$/, async (req, res) => {
      const b = await readJson(req);
      queue.prev(b.from ?? null);
      json(res, 200, queue.snapshot());
    }],
    ['POST', /^\/api\/queue\/clear$/, (req, res) => { queue.clear(); json(res, 200, queue.snapshot()); }],
    ['POST', /^\/api\/queue\/(\d+)\/move$/, async (req, res, url, [, id]) => {
      const b = await readJson(req);
      queue.move(Number(id), Number(b.index));
      json(res, 200, queue.snapshot());
    }],
    ['POST', /^\/api\/queue\/(\d+)\/play$/, (req, res, url, [, id]) => { queue.jump(Number(id)); json(res, 200, queue.snapshot()); }],
    ['POST', /^\/api\/queue\/(\d+)\/approve$/, (req, res, url, [, id]) => { queue.approve(Number(id)); json(res, 200, queue.snapshot()); }],
    ['POST', /^\/api\/queue\/(\d+)\/reject$/, (req, res, url, [, id]) => { queue.reject(Number(id)); json(res, 200, queue.snapshot()); }],
    ['DELETE', /^\/api\/queue\/(\d+)$/, (req, res, url, [, id]) => { queue.remove(Number(id)); json(res, 200, queue.snapshot()); }],
    // ----- channels: one shared program for all devices -----
    ['GET', /^\/api\/time$/, (req, res) => json(res, 200, { now: Date.now() })],
    ['GET', /^\/api\/channels$/, (req, res) => json(res, 200, channels.overview())],
    ['POST', /^\/api\/channels$/, async (req, res) => json(res, 201, channels.create(await readJson(req)))],
    ['GET', /^\/api\/channels\/suggestions$/, (req, res) => json(res, 200, channels.suggestions())],
    ['POST', /^\/api\/channels\/preview$/, async (req, res) => json(res, 200, channels.preview(await readJson(req)))],
    ['PUT', /^\/api\/channels\/(\d+)$/, async (req, res, url, [, id]) => json(res, 200, channels.update(id, await readJson(req)))],
    ['DELETE', /^\/api\/channels\/(\d+)$/, (req, res, url, [, id]) => { channels.remove(id); json(res, 200, channels.overview()); }],
    // asked by playing devices now and then; counts them as listeners and prepares the next files
    ['GET', /^\/api\/channels\/(\d+)\/program$/, (req, res, url, [, id]) => {
      json(res, 200, channels.tuneIn(id, url.searchParams.get('client'), url.searchParams.get('format') || ''));
    }],
    ['POST', /^\/api\/channels\/(\d+)\/leave$/, async (req, res, url, [, id]) => {
      channels.tuneOut(id, (await readJson(req, 1024)).client);
      json(res, 200, { ok: true });
    }],
    ['POST', /^\/api\/channels\/(\d+)\/skip$/, async (req, res, url, [, id]) => {
      const skipped = channels.skip(id, (await readJson(req, 1024)).from ?? null);
      json(res, 200, { skipped, program: channels.program(id) });
    }],
    // what is on, for other clients such as HomeTV: full cover addresses, like /api/radio/:id/now
    ['GET', /^\/api\/channels\/(\d+)\/now$/, (req, res, url, [, id]) => {
      const p = channels.program(id);
      const { baseUrl } = addresses.resolve(req.headers);
      const show = (s) => s && {
        title: s.track.title, artist: s.track.artist, album: s.track.album,
        cover: s.track.hasCover ? `${baseUrl}/api/albums/${s.track.albumId}/cover` : null,
        startedAt: s.startsAt, endsAt: s.startsAt + s.duration,
      };
      json(res, 200, { channel: { id: p.id, number: p.number, name: p.name }, ...(show(p.current) ?? { title: null, cover: null }), next: show(p.upcoming[0]) ?? null });
    }],
    ['GET', /^\/api\/tracks\/(\d+)\/exact$/, async (req, res, url, [, id]) => {
      const f = await media.get(id, url.searchParams.get('format') || '');
      if (!f) return json(res, 404, { error: 'Track not found' });
      sendFile(req, res, f.path, { type: f.type, cache: 'private, max-age=3600' });
    }],

    // ----- internet radio -----
    ['GET', /^\/api\/radio$/, (req, res) => json(res, 200, radio.list())],
    ['POST', /^\/api\/radio$/, async (req, res) => json(res, 201, await radio.add(await readJson(req, 8192)))],
    ['GET', /^\/api\/radio\/search$/, async (req, res, url) => {
      const p = url.searchParams;
      json(res, 200, await radio.search({ q: p.get('q') || '', tag: p.get('tag') || '', country: p.get('country') || '' }));
    }],
    ['DELETE', /^\/api\/radio\/(\d+)$/, (req, res, url, [, id]) => {
      radio.remove(Number(id));
      if (queue.radio?.id === Number(id)) queue.stopRadio();
      json(res, 200, radio.list());
    }],
    ['POST', /^\/api\/radio\/(\d+)\/play$/, (req, res, url, [, id]) => {
      queue.playRadio(radio.get(Number(id)));
      json(res, 200, queue.snapshot());
    }],
    ['POST', /^\/api\/radio\/stop$/, (req, res) => { queue.stopRadio(); json(res, 200, queue.snapshot()); }],
    ['GET', /^\/api\/artwork\/([0-9a-f]{40}\.(?:jpg|png|webp))$/, (req, res, url, [, name]) => {
      const file = artwork?.file(name);
      if (!file) return json(res, 404, { error: 'No cover' });
      sendFile(req, res, file, { type: mimeFor(file), cache: 'public, max-age=604800, immutable' });
    }],
    ['GET', /^\/api\/radio\/(\d+)\/stream$/, async (req, res, url, [, id]) => {
      const sid = Number(id);
      const s = await radio.stream(sid, { onTitle: (title) => { queue.setRadioTitle(sid, title); hear(sid, title); } });
      // browsers know audio/aac, not the Shoutcast name audio/aacp
      const type = s.contentType.replace(/aacp/i, 'aac').split(';')[0];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      if (req.method === 'HEAD') { s.close(); return res.end(); }
      const entry = heard.get(sid) ?? { listeners: 0, title: null, cover: null };
      entry.listeners++;
      heard.set(sid, entry);
      res.on('close', () => {
        s.close();
        if (--entry.listeners === 0) heard.delete(sid);
      });
      s.body.on('error', () => res.destroy());
      s.body.pipe(res);
    }],

    // title and cover of a station somebody is listening to; reading changes nothing
    ['GET', /^\/api\/radio\/(\d+)\/now$/, (req, res, url, [, id]) => {
      const entry = heard.get(Number(id));
      json(res, 200, { title: entry?.title ?? null, cover: entry?.cover ?? null });
    }],

    // ----- AirPlay zone (server plays, OwnTone sends to the speakers) -----
    ['GET', /^\/api\/airplay$/, async (req, res) => {
      if (!airplay?.available) return json(res, 200, { available: false, active: false, speakers: [] });
      let speakers = [];
      let error = null;
      let version = null;
      try {
        ({ version } = await airplay.owntone.info());
        speakers = await airplay.owntone.outputs();
      } catch (e) { error = e.message; }
      json(res, 200, { ...airplay.state(), speakers, error, owntone: { url: airplay.owntone.baseUrl, version } });
    }],
    ['POST', /^\/api\/airplay\/(start|stop|play|pause)$/, async (req, res, url, [, action]) => {
      if (!airplay?.available) return json(res, 503, { error: 'AirPlay is not set up' });
      json(res, 200, await airplay[action]());
    }],
    ['PUT', /^\/api\/airplay\/settings$/, async (req, res) => {
      if (!airplay) return json(res, 503, { error: 'AirPlay is not set up' });
      const b = await readJson(req, 1024);
      const s = airplay.setCrossfade(b.crossfade);
      db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('airplay', JSON.stringify(s));
      json(res, 200, airplay.state());
    }],
    ['PUT', /^\/api\/airplay\/speakers\/([\w.:-]+)$/, async (req, res, url, [, id]) => {
      if (!airplay?.available) return json(res, 503, { error: 'AirPlay is not set up' });
      const b = await readJson(req, 1024);
      await airplay.owntone.setOutput(id, { selected: b.selected, volume: b.volume, pin: b.pin });
      json(res, 200, { speakers: await airplay.owntone.outputs() });
    }],
    ['GET', /^\/api\/airplay\/stream\/([0-9a-f]+)\.mp3$/, (req, res, url, [, token]) => {
      if (!airplay || token !== airplay.token) return json(res, 404, { error: 'Not found' });
      airplay.addClient(res);
    }],

    ['PUT', /^\/api\/queue\/auto$/, async (req, res) => json(res, 200, queue.setAuto(await readJson(req)))],
    ['PUT', /^\/api\/party$/, async (req, res) => json(res, 200, queue.setParty(await readJson(req)))],

    ['GET', /^\/api\/address$/, (req, res) => json(res, 200, addressInfo(req))],
    ['PUT', /^\/api\/address$/, async (req, res) => {
      const body = await readJson(req);
      try {
        addresses.save(body.baseUrl ?? '');
      } catch {
        return json(res, 400, { error: 'Invalid address, e.g. http://192.168.1.10:8420' });
      }
      json(res, 200, addressInfo(req));
    }],

    ['GET', /^\/(?:api\/)?playlist\.m3u$/, (req, res, url) => {
      const p = url.searchParams;
      const f = filters(p);
      const order = p.get('shuffle') ? 'RANDOM()' : `a.artist ${NOCASE}, a.year, a.title ${NOCASE}, t.disc_no, t.track_no`;
      const rows = db.prepare(`SELECT t.id, t.title, t.artist, t.duration FROM tracks t JOIN albums a ON a.id = t.album_id
        ${f.sql} ORDER BY ${order}`).all(...f.args);
      const base = addresses.resolve(req.headers).baseUrl;
      const lines = ['#EXTM3U'];
      for (const t of rows) {
        lines.push(`#EXTINF:${Math.round(t.duration || -1)},${m3uSafe(t.artist)} - ${m3uSafe(t.title)}`);
        lines.push(`${base}/api/tracks/${t.id}/stream`);
      }
      res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`${lines.join('\n')}\n`);
    }],

    ['GET', /^\/api\/stats$/, (req, res) => {
      const row = db.prepare(`SELECT
        (SELECT COUNT(*) FROM tracks) AS tracks,
        (SELECT COUNT(*) FROM albums) AS albums,
        (SELECT COUNT(DISTINCT artist ${NOCASE}) FROM albums) AS artists,
        (SELECT COUNT(DISTINCT genre ${NOCASE}) FROM tracks) AS genres`).get();
      json(res, 200, { ...row, scan: scanner.status, analysis: analyzer?.status ?? null });
    }],

    ['GET', /^\/api\/scan$/, (req, res) => json(res, 200, scanner.status)],
    ['POST', /^\/api\/scan$/, (req, res) => {
      scanner.scan().then(() => analyzer?.run()).catch(() => {});
      json(res, 202, scanner.status);
    }],

    ['GET', /^\/api\/genres$/, (req, res) => {
      json(res, 200, db.prepare(`SELECT t.genre AS name, COUNT(*) AS trackCount,
        COUNT(DISTINCT t.album_id) AS albumCount,
        (SELECT a2.id FROM tracks t2 JOIN albums a2 ON a2.id = t2.album_id
          WHERE t2.genre = t.genre COLLATE NOCASE AND a2.cover IS NOT NULL LIMIT 1) AS coverAlbumId
        FROM tracks t GROUP BY t.genre ${NOCASE} ORDER BY t.genre ${NOCASE}`).all());
    }],

    ['GET', /^\/api\/artists$/, (req, res, url) => {
      const f = filters(url.searchParams);
      json(res, 200, db.prepare(`SELECT a.artist AS name, COUNT(DISTINCT a.id) AS albumCount,
        COUNT(t.id) AS trackCount, MAX(CASE WHEN a.cover IS NOT NULL THEN a.id END) AS coverAlbumId
        FROM albums a JOIN tracks t ON t.album_id = a.id ${f.sql}
        GROUP BY a.artist ${NOCASE} ORDER BY a.artist ${NOCASE}`).all(...f.args));
    }],

    ['GET', /^\/api\/albums$/, (req, res, url) => {
      const f = filters(url.searchParams);
      json(res, 200, toBool(db.prepare(`SELECT ${ALBUM_COLS}
        FROM albums a JOIN tracks t ON t.album_id = a.id ${f.sql}
        GROUP BY a.id ORDER BY a.artist ${NOCASE}, a.year, a.title ${NOCASE}`).all(...f.args)));
    }],

    ['GET', /^\/api\/albums\/(\d+)$/, (req, res, url, [, id]) => {
      const album = db.prepare(`SELECT ${ALBUM_COLS} FROM albums a JOIN tracks t ON t.album_id = a.id
        WHERE a.id = ? GROUP BY a.id`).get(id);
      if (!album) return json(res, 404, { error: 'Album not found' });
      const tracks = db.prepare(`SELECT ${TRACK_COLS} FROM tracks t JOIN albums a ON a.id = t.album_id
        WHERE a.id = ? ORDER BY t.disc_no, t.track_no, t.title ${NOCASE}`).all(id);
      json(res, 200, { ...toBool([album])[0], tracks: toBool(tracks) });
    }],

    ['GET', /^\/api\/albums\/(\d+)\/cover$/, (req, res, url, [, id]) => {
      const row = db.prepare('SELECT cover FROM albums WHERE id = ?').get(id);
      if (!row?.cover) return json(res, 404, { error: 'No cover' });
      sendFile(req, res, path.join(coverDir, row.cover), {
        type: mimeFor(row.cover), cache: 'public, max-age=604800, immutable',
      });
    }],

    ['GET', /^\/api\/tracks$/, (req, res, url) => {
      const p = url.searchParams;
      const f = filters(p);
      const limit = Math.min(Number(p.get('limit')) || 500, 5000);
      const order = p.get('shuffle') ? 'RANDOM()' : `a.artist ${NOCASE}, a.year, a.title ${NOCASE}, t.disc_no, t.track_no`;
      json(res, 200, toBool(db.prepare(`SELECT ${TRACK_COLS} FROM tracks t JOIN albums a ON a.id = t.album_id
        ${f.sql} ORDER BY ${order} LIMIT ?`).all(...f.args, limit)));
    }],

    ['GET', /^\/api\/search$/, (req, res, url) => {
      const q = (url.searchParams.get('q') || '').trim();
      if (q.length < 2) return json(res, 200, { artists: [], albums: [], tracks: [] });
      const hits = search.search(q);
      const counts = byKey(db.prepare(`SELECT artist AS name, COUNT(*) AS albumCount FROM albums
        WHERE artist IN (${marks(hits.artists)}) GROUP BY artist`).all(...hits.artists), 'name');
      json(res, 200, {
        artists: hits.artists.map((name) => ({ name, albumCount: counts.get(name)?.albumCount ?? 0 })),
        albums: inOrder(hits.albums, toBool(db.prepare(`SELECT ${ALBUM_COLS} FROM albums a JOIN tracks t ON t.album_id = a.id
          WHERE a.id IN (${marks(hits.albums)}) GROUP BY a.id`).all(...hits.albums))),
        tracks: inOrder(hits.tracks, toBool(db.prepare(`SELECT ${TRACK_COLS} FROM tracks t JOIN albums a ON a.id = t.album_id
          WHERE t.id IN (${marks(hits.tracks)})`).all(...hits.tracks))),
      });
    }],

    ['GET', /^\/api\/tracks\/(\d+)\/stream$/, (req, res, url, [, id]) => {
      const row = db.prepare('SELECT path, mime FROM tracks WHERE id = ?').get(id);
      if (!row) return json(res, 404, { error: 'Track not found' });
      sendFile(req, res, fsPath(row.path), { type: row.mime || 'application/octet-stream', cache: 'private, max-age=3600' });
    }],
  ];

  const addressInfo = (req) => ({
    ...addresses.resolve(req.headers),
    saved: addresses.saved,
    fromEnv: !!addresses.env,
  });

  return (req, res, url) => {
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/playlist.m3u') return false;
    if (!auth.isPublic(url.pathname) && !auth.allowed(req)) {
      json(res, 401, { error: 'DJ PIN required' });
      return true;
    }
    for (const [method, re, handler] of routes) {
      const m = url.pathname.match(re);
      if (!m) continue;
      if (req.method !== method && !(method === 'GET' && req.method === 'HEAD')) continue;
      const fail = (err) => {
        if (!err.status) console.error(err);
        if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Internal error' });
      };
      try {
        Promise.resolve(handler(req, res, url, m)).catch(fail);
      } catch (err) {
        fail(err);
      }
      return true;
    }
    json(res, 404, { error: 'Not found' });
    return true;
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon',
};
export const mimeFor = (file) => MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

/** Sends a file with Range support (needed for seeking and iOS Safari). */
export function sendFile(req, res, file, { type, cache = 'no-cache' } = {}) {
  let st;
  try {
    st = fs.statSync(file);
    if (!st.isFile()) throw new Error('not a file');
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const headers = {
    'Content-Type': type || mimeFor(file),
    'Accept-Ranges': 'bytes',
    'Cache-Control': cache,
    'Last-Modified': st.mtime.toUTCString(),
  };
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = st.size - 1;
  let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), end);
    } else {
      start = Math.max(0, st.size - Number(range[2]));
    }
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  fs.createReadStream(file, { start, end }).pipe(res);
}
