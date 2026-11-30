// Internet radio: saved stations, search in the radio-browser.info catalogue and a stream proxy.
// The proxy lets the page play http:// stations from an https:// HomeRadio, and reads the ICY
// "StreamTitle" so every device sees what the station is playing.
import net from 'node:net';
import tls from 'node:tls';
import { PassThrough, Transform } from 'node:stream';

export const RADIO_BROWSER_HOSTS = ['de1.api.radio-browser.info', 'de2.api.radio-browser.info', 'fi1.api.radio-browser.info', 'nl1.api.radio-browser.info'];

export class RadioError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const STATION_COLS = `id, name, url, homepage, favicon, tags, country, codec, bitrate, uuid`;

/** Checks a stream or playlist URL: only http(s), no credentials. */
export function checkUrl(value) {
  let u;
  try { u = new URL(String(value ?? '').trim()); } catch { throw new RadioError('Invalid URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new RadioError('Only http and https streams are supported');
  if (u.username || u.password) throw new RadioError('URLs with credentials are not supported');
  return u.href;
}

/** First stream URL in a .pls or .m3u playlist, or null. */
export function parsePlaylist(text) {
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const pls = /^File\d+\s*=\s*(\S+)/i.exec(line);
    const url = pls ? pls[1] : (/^https?:\/\//i.test(line) ? line : null);
    if (url) return url;
  }
  return null;
}

const isPlaylist = (url, type = '') => /\.(pls|m3u)(\?|$)/i.test(url) || /mpegurl|scpls|x-scpls/i.test(type);

/**
 * Removes ICY metadata blocks from a stream and reports StreamTitle changes.
 * Layout: metaint audio bytes, one length byte (n * 16), n * 16 metadata bytes, repeat.
 */
export class IcyStripper extends Transform {
  constructor(metaint, onTitle) {
    super();
    this.metaint = metaint;
    this.onTitle = onTitle;
    this.left = metaint; // audio bytes until the next length byte
    this.metaLeft = -1;  // metadata bytes still to read, -1 = reading audio
    this.meta = [];
  }

  _transform(chunk, enc, done) {
    let i = 0;
    const out = [];
    while (i < chunk.length) {
      if (this.metaLeft < 0 && this.left > 0) {
        const n = Math.min(this.left, chunk.length - i);
        out.push(chunk.subarray(i, i + n));
        i += n;
        this.left -= n;
      } else if (this.metaLeft < 0) {
        this.metaLeft = chunk[i++] * 16;
        this.meta = [];
        if (!this.metaLeft) { this.metaLeft = -1; this.left = this.metaint; }
      } else {
        const n = Math.min(this.metaLeft, chunk.length - i);
        this.meta.push(chunk.subarray(i, i + n));
        i += n;
        this.metaLeft -= n;
        if (!this.metaLeft) {
          const text = Buffer.concat(this.meta).toString('utf8').replace(/\0+$/, '');
          const m = /StreamTitle='(.*?)';/s.exec(text);
          if (m) this.onTitle(m[1].trim());
          this.metaLeft = -1;
          this.left = this.metaint;
        }
      }
    }
    done(null, out.length ? Buffer.concat(out) : undefined);
  }
}

/**
 * Minimal HTTP/1.0 GET for streams. Node's HTTP parser rejects Shoutcast's "ICY 200 OK" status line,
 * so we read the header ourselves; HTTP/1.0 also keeps servers from sending chunked bodies.
 * Resolves with a readable body carrying statusCode and lower-case headers; follows redirects.
 */
export function openUrl(url, { headers = {}, timeoutMs = 10_000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === 'https:';
    const port = Number(u.port) || (secure ? 443 : 80);
    const sock = secure
      ? tls.connect({ host: u.hostname, port, servername: net.isIP(u.hostname) ? undefined : u.hostname })
      : net.connect({ host: u.hostname, port });
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(e instanceof RadioError ? e : new RadioError(`Station not reachable: ${e.message}`, 502));
    };
    sock.setTimeout(timeoutMs, () => fail(new RadioError('Station did not answer', 504)));
    sock.on('error', fail);
    sock.once(secure ? 'secureConnect' : 'connect', () => {
      const lines = [`GET ${u.pathname}${u.search} HTTP/1.0`, `Host: ${u.host}`, 'Connection: close',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const endAt = head.indexOf('\r\n\r\n');
      if (endAt < 0) {
        if (head.length > 16 * 1024) fail(new RadioError('Invalid answer from the station', 502));
        return;
      }
      sock.off('data', onData);
      sock.pause();
      const [statusLine, ...headerLines] = head.subarray(0, endAt).toString('latin1').split('\r\n');
      const m = /^(?:HTTP\/\d(?:\.\d)?|ICY)\s+(\d{3})/i.exec(statusLine);
      if (!m) return fail(new RadioError('Invalid answer from the station', 502));
      const statusCode = Number(m[1]);
      const hdrs = {};
      for (const line of headerLines) {
        const i = line.indexOf(':');
        if (i > 0) hdrs[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      if (statusCode >= 300 && statusCode < 400 && hdrs.location && redirects > 0) {
        settled = true;
        sock.destroy();
        let next;
        try { next = checkUrl(new URL(hdrs.location, url).href); } catch (e) { return reject(e); }
        return openUrl(next, { headers, timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
      }
      if (statusCode !== 200) return fail(new RadioError(`Station answered ${statusCode}`, 502));
      settled = true;
      sock.setTimeout(0); // a stream may idle briefly; the listener closes when it gives up
      const body = new PassThrough();
      body.statusCode = statusCode;
      body.headers = hdrs;
      const rest = head.subarray(endAt + 4);
      if (rest.length) body.write(rest);
      sock.on('error', (e) => body.destroy(e));
      body.on('close', () => sock.destroy());
      sock.pipe(body);
      resolve(body);
    };
    sock.on('data', onData);
  });
}

export class Radio {
  constructor(db, { userAgent = 'HomeRadio', fetchImpl = (...a) => globalThis.fetch(...a), hosts = RADIO_BROWSER_HOSTS, open = openUrl } = {}) {
    this.db = db;
    this.userAgent = userAgent;
    this.fetch = fetchImpl;
    this.hosts = hosts;
    this.open = open;
  }

  list() {
    return this.db.prepare(`SELECT ${STATION_COLS} FROM stations ORDER BY name COLLATE NOCASE`).all();
  }

  get(id) {
    const s = this.db.prepare(`SELECT ${STATION_COLS} FROM stations WHERE id = ?`).get(Number(id));
    if (!s) throw new RadioError('Station not found', 404);
    return s;
  }

  /** Saves a station; a playlist URL (.pls/.m3u) is replaced by the stream it points to. */
  async add(input = {}) {
    const name = String(input.name ?? '').trim().slice(0, 200);
    if (!name) throw new RadioError('Name missing');
    let url = checkUrl(input.url);
    if (isPlaylist(url)) url = await this.#resolvePlaylist(url);
    const uuid = input.uuid ? String(input.uuid).slice(0, 64) : null;
    if (uuid) {
      const existing = this.db.prepare('SELECT id FROM stations WHERE uuid = ?').get(uuid);
      if (existing) return this.get(existing.id);
    }
    const opt = (v, max = 500) => (v == null || v === '' ? null : String(v).slice(0, max));
    const favicon = input.favicon ? (() => { try { return checkUrl(input.favicon); } catch { return null; } })() : null;
    const homepage = input.homepage ? (() => { try { return checkUrl(input.homepage); } catch { return null; } })() : null;
    const r = this.db.prepare(`INSERT INTO stations (name, url, homepage, favicon, tags, country, codec, bitrate, uuid, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(name, url, homepage, favicon, opt(input.tags), opt(input.country, 100),
      opt(input.codec, 30), Number.isFinite(Number(input.bitrate)) ? Number(input.bitrate) : null, uuid, Date.now());
    return this.get(Number(r.lastInsertRowid));
  }

  remove(id) {
    const r = this.db.prepare('DELETE FROM stations WHERE id = ?').run(Number(id));
    if (!r.changes) throw new RadioError('Station not found', 404);
  }

  async #resolvePlaylist(url) {
    const res = await this.open(url, { headers: { 'User-Agent': this.userAgent } });
    const chunks = [];
    let size = 0;
    for await (const c of res) {
      chunks.push(c);
      size += c.length;
      if (size > 64 * 1024) break; // a playlist is small; this is a stream after all
    }
    res.destroy();
    const type = res.headers['content-type'] || '';
    if (!isPlaylist(url, type) && !/^\s*(\[playlist\]|#EXTM3U|https?:\/\/)/i.test(Buffer.concat(chunks).toString('utf8', 0, 200))) return url;
    const found = parsePlaylist(Buffer.concat(chunks).toString('utf8'));
    if (!found) throw new RadioError('No stream found in the playlist');
    return checkUrl(found);
  }

  /** Searches radio-browser.info by name (or tag), most popular first. Tries the mirrors in turn. */
  async search({ q = '', tag = '', country = '', limit = 30 } = {}) {
    const params = new URLSearchParams({ hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: String(Math.min(100, Math.max(1, Number(limit) || 30))) });
    if (q) params.set('name', String(q).slice(0, 100));
    if (tag) params.set('tag', String(tag).slice(0, 50));
    if (country) params.set('countrycode', String(country).slice(0, 2).toUpperCase());
    let lastError;
    for (const host of this.hosts) {
      try {
        const res = await this.fetch(`https://${host}/json/stations/search?${params}`, {
          headers: { 'User-Agent': this.userAgent }, signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const list = await res.json();
        return list.filter((s) => s.url_resolved || s.url).map((s) => ({
          uuid: s.stationuuid, name: String(s.name ?? '').trim(), url: s.url_resolved || s.url, homepage: s.homepage || null,
          favicon: s.favicon || null, tags: s.tags || null, country: s.countrycode || s.country || null,
          codec: s.codec || null, bitrate: s.bitrate || null,
        }));
      } catch (e) {
        lastError = e;
      }
    }
    throw new RadioError(`Station catalogue not reachable (${lastError?.message ?? 'no server'})`, 502);
  }

  /** Opens the station stream for the proxy. onTitle gets ICY titles when the station sends them. */
  async stream(id, { onTitle = () => {} } = {}) {
    const station = this.get(id);
    const res = await this.open(station.url, { headers: { 'User-Agent': this.userAgent, 'Icy-MetaData': '1', Accept: '*/*' } });
    const metaint = Number(res.headers['icy-metaint']);
    const body = metaint > 0 ? res.pipe(new IcyStripper(metaint, onTitle)) : res;
    if (body !== res) res.on('error', (e) => body.destroy(e));
    return { station, body, contentType: res.headers['content-type'] || 'audio/mpeg', close: () => { res.destroy(); body.destroy(); } };
  }
}
