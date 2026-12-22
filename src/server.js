import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Scanner } from './scanner.js';
import { createApi, sendFile } from './api.js';
import { AddressBook } from './address.js';
import { PlayQueue } from './queue.js';
import { DjAuth } from './auth.js';
import { Analyzer } from './analyzer.js';
import { appVersion } from './version.js';
import { OwnTone } from './owntone.js';
import { AirPlayZone } from './airplay.js';
import { Radio } from './radio.js';
import { RadioArtwork } from './artwork.js';
import { Channels } from './channels.js';
import { MediaCache } from './media-cache.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createServer({
  db, scanner, coverDir, addresses = new AddressBook(null), queue = new PlayQueue(db), language = 'de',
  auth = new DjAuth(), analyzer = null, publicDir = PUBLIC_DIR, radio, airplay = null, artwork = null,
  media = new MediaCache(db), channels = new Channels(db, { media }),
}) {
  if (artwork) queue.artwork = artwork;
  if (airplay) {
    queue.airplayState = () => airplay.state();
    airplay.on('state', () => queue.touch());
  }
  const api = createApi({ db, scanner, analyzer, coverDir, addresses, queue, language, auth, airplay, artwork, media, channels, ...(radio ? { radio } : {}) });
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400);
      return res.end();
    }
    if (api(req, res, url)) return;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const page = { '/': '/index.html', '/wish': '/wish.html', '/wish/': '/wish.html' }[rel] ?? rel;
    const file = path.join(publicDir, path.normalize(page));
    if (!file.startsWith(publicDir + path.sep)) {
      res.writeHead(403);
      return res.end();
    }
    const cache = /\/icons\//.test(file) ? 'public, max-age=86400' : 'no-cache';
    sendFile(req, res, file, { cache });
  });
}

export function main() {
  const config = loadConfig();
  const db = openDb(config.dbFile);
  const scanner = new Scanner(db, { ...config, log: (m) => console.log(`[scan] ${m}`) });
  const analyzer = new Analyzer(db, { ffmpeg: config.ffmpeg, enabled: config.analysis, load: config.analysisLoad, log: (m) => console.log(`[analysis] ${m}`) });
  const addresses = new AddressBook(config.settingsFile, config.baseUrl);
  const queue = new PlayQueue(db);
  const radio = new Radio(db, { userAgent: `HomeRadio/${appVersion()}` });
  const artwork = new RadioArtwork(db, {
    dir: config.artworkDir, online: config.radioArtwork,
    userAgent: `HomeRadio/${appVersion()} ( https://github.com/bse666/homeradio )`,
    log: (m) => console.log(`[artwork] ${m}`),
  });
  const media = new MediaCache(db, { dir: config.cacheDir, maxBytes: config.cacheBytes, ffmpeg: config.ffmpeg, log: (m) => console.log(`[cache] ${m}`) });
  let airplay = null;
  if (config.owntoneUrl) {
    const saved = (() => { try { return JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'airplay'").get()?.value ?? '{}'); } catch { return {}; } })();
    airplay = new AirPlayZone({
      queue, radio, owntone: new OwnTone(config.owntoneUrl), ffmpeg: config.ffmpeg, streamBase: config.airplayStreamBase, settings: saved,
      pathOf: (id) => db.prepare('SELECT path FROM tracks WHERE id = ?').get(id)?.path,
      log: (m) => console.log(`[airplay] ${m}`),
    });
    console.log(`[airplay] OwnTone at ${config.owntoneUrl}, stream for OwnTone at ${config.airplayStreamBase}`);
  }
  const server = createServer({
    db, scanner, analyzer, coverDir: config.coverDir, addresses, language: config.language, auth: new DjAuth(config.djPin),
    queue, radio, airplay, artwork, media,
  });
  server.listen(config.port, config.host, () => {
    console.log(`HomeRadio ${appVersion()} listening on ${config.host}:${config.port} (music: ${config.musicDir})`);
  });
  // analysis runs after each scan, in the background, one file at a time
  const scanAndAnalyze = () => scanner.scan().then(() => analyzer.run()).catch((e) => console.error(e));
  scanAndAnalyze();
  if (config.scanIntervalMin > 0) setInterval(scanAndAnalyze, config.scanIntervalMin * 60_000).unref();
  const stop = () => {
    airplay?.stop();
    server.close(() => { db.close(); process.exit(0); });
    server.closeAllConnections(); // open event streams would keep close() waiting
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
