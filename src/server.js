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

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createServer({
  db, scanner, coverDir, addresses = new AddressBook(null), queue = new PlayQueue(db), language = 'de',
  auth = new DjAuth(), analyzer = null, publicDir = PUBLIC_DIR, radio,
}) {
  const api = createApi({ db, scanner, analyzer, coverDir, addresses, queue, language, auth, ...(radio ? { radio } : {}) });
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
  const analyzer = new Analyzer(db, { ffmpeg: config.ffmpeg, enabled: config.analysis, log: (m) => console.log(`[analysis] ${m}`) });
  const addresses = new AddressBook(config.settingsFile, config.baseUrl);
  const server = createServer({
    db, scanner, analyzer, coverDir: config.coverDir, addresses, language: config.language, auth: new DjAuth(config.djPin),
  });
  server.listen(config.port, config.host, () => {
    console.log(`HomeRadio ${appVersion()} listening on ${config.host}:${config.port} (music: ${config.musicDir})`);
  });
  // analysis runs after each scan, in the background, one file at a time
  const scanAndAnalyze = () => scanner.scan().then(() => analyzer.run()).catch((e) => console.error(e));
  scanAndAnalyze();
  if (config.scanIntervalMin > 0) setInterval(scanAndAnalyze, config.scanIntervalMin * 60_000).unref();
  const stop = () => {
    server.close(() => { db.close(); process.exit(0); });
    server.closeAllConnections(); // open event streams would keep close() waiting
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
