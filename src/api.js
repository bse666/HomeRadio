import fs from 'node:fs';
import path from 'node:path';

const TRACK_COLS = `t.id, t.title, t.artist, t.album_id AS albumId, a.title AS album, a.artist AS albumArtist,
  t.genre, t.year, t.track_no AS trackNo, t.disc_no AS discNo, t.duration, (a.cover IS NOT NULL) AS hasCover`;
const ALBUM_COLS = `a.id, a.title, a.artist, a.year, (a.cover IS NOT NULL) AS hasCover, COUNT(t.id) AS trackCount`;
const NOCASE = 'COLLATE NOCASE';

const toBool = (rows) => rows.map((r) => ('hasCover' in r ? { ...r, hasCover: !!r.hasCover } : r));

function filters(params, { genre = 't.genre', artist = 'a.artist' } = {}) {
  const where = [];
  const args = [];
  if (params.get('genre')) { where.push(`${genre} = ? ${NOCASE}`); args.push(params.get('genre')); }
  if (params.get('artist')) { where.push(`${artist} = ? ${NOCASE}`); args.push(params.get('artist')); }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

function likeArg(q) {
  return `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

/** Liefert eine Funktion (req, res, url) => boolean, die /api/* beantwortet. */
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Zu groß'), { status: 413 })); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Ungültiges JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const m3uSafe = (v) => String(v ?? '').replace(/[\r\n]/g, ' ');

export function createApi({ db, scanner, coverDir, addresses }) {
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const routes = [
    ['GET', /^\/api\/health$/, (req, res) => json(res, 200, { ok: true })],

    ['GET', /^\/api\/address$/, (req, res) => json(res, 200, addressInfo(req))],
    ['PUT', /^\/api\/address$/, async (req, res) => {
      const body = await readJson(req);
      try {
        addresses.save(body.baseUrl ?? '');
      } catch {
        return json(res, 400, { error: 'Ungültige Adresse, z. B. http://192.168.1.10:8420' });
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
      json(res, 200, { ...row, scan: scanner.status });
    }],

    ['GET', /^\/api\/scan$/, (req, res) => json(res, 200, scanner.status)],
    ['POST', /^\/api\/scan$/, (req, res) => {
      scanner.scan().catch(() => {});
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
      if (!album) return json(res, 404, { error: 'Album nicht gefunden' });
      const tracks = db.prepare(`SELECT ${TRACK_COLS} FROM tracks t JOIN albums a ON a.id = t.album_id
        WHERE a.id = ? ORDER BY t.disc_no, t.track_no, t.title ${NOCASE}`).all(id);
      json(res, 200, { ...toBool([album])[0], tracks: toBool(tracks) });
    }],

    ['GET', /^\/api\/albums\/(\d+)\/cover$/, (req, res, url, [, id]) => {
      const row = db.prepare('SELECT cover FROM albums WHERE id = ?').get(id);
      if (!row?.cover) return json(res, 404, { error: 'Kein Cover' });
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
      const like = likeArg(q);
      json(res, 200, {
        artists: db.prepare(`SELECT artist AS name, COUNT(*) AS albumCount FROM albums
          WHERE artist LIKE ? ESCAPE '\\' GROUP BY artist ${NOCASE} ORDER BY artist ${NOCASE} LIMIT 20`).all(like),
        albums: toBool(db.prepare(`SELECT ${ALBUM_COLS} FROM albums a JOIN tracks t ON t.album_id = a.id
          WHERE a.title LIKE ? ESCAPE '\\' GROUP BY a.id ORDER BY a.title ${NOCASE} LIMIT 30`).all(like)),
        tracks: toBool(db.prepare(`SELECT ${TRACK_COLS} FROM tracks t JOIN albums a ON a.id = t.album_id
          WHERE t.title LIKE ? ESCAPE '\\' OR t.artist LIKE ? ESCAPE '\\'
          ORDER BY t.title ${NOCASE} LIMIT 50`).all(like, like)),
      });
    }],

    ['GET', /^\/api\/tracks\/(\d+)\/stream$/, (req, res, url, [, id]) => {
      const row = db.prepare('SELECT path, mime FROM tracks WHERE id = ?').get(id);
      if (!row) return json(res, 404, { error: 'Titel nicht gefunden' });
      sendFile(req, res, row.path, { type: row.mime || 'application/octet-stream', cache: 'private, max-age=3600' });
    }],
  ];

  const addressInfo = (req) => ({
    ...addresses.resolve(req.headers),
    saved: addresses.saved,
    fromEnv: !!addresses.env,
  });

  return (req, res, url) => {
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/playlist.m3u') return false;
    for (const [method, re, handler] of routes) {
      const m = url.pathname.match(re);
      if (!m) continue;
      if (req.method !== method && !(method === 'GET' && req.method === 'HEAD')) continue;
      const fail = (err) => {
        if (!err.status) console.error(err);
        if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Interner Fehler' });
      };
      try {
        Promise.resolve(handler(req, res, url, m)).catch(fail);
      } catch (err) {
        fail(err);
      }
      return true;
    }
    json(res, 404, { error: 'Nicht gefunden' });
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

/** Datei ausliefern, mit Range-Unterstützung (nötig für Spulen und iOS-Safari). */
export function sendFile(req, res, file, { type, cache = 'no-cache' } = {}) {
  let st;
  try {
    st = fs.statSync(file);
    if (!st.isFile()) throw new Error('keine Datei');
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Nicht gefunden');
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
