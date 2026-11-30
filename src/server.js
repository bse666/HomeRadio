import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Scanner } from './scanner.js';
import { createApi, sendFile } from './api.js';
import { AddressBook } from './address.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createServer({ db, scanner, coverDir, addresses = new AddressBook(null), publicDir = PUBLIC_DIR }) {
  const api = createApi({ db, scanner, coverDir, addresses });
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
    const file = path.join(publicDir, path.normalize(rel === '/' ? '/index.html' : rel));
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
  const addresses = new AddressBook(config.settingsFile, config.baseUrl);
  const server = createServer({ db, scanner, coverDir: config.coverDir, addresses });
  server.listen(config.port, config.host, () => {
    console.log(`HomeRadio läuft auf ${config.host}:${config.port} (Musik: ${config.musicDir})`);
  });
  scanner.scan().catch((e) => console.error(e));
  if (config.scanIntervalMin > 0) {
    setInterval(() => scanner.scan().catch((e) => console.error(e)), config.scanIntervalMin * 60_000).unref();
  }
  const stop = () => server.close(() => { db.close(); process.exit(0); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
