// The address other devices use to reach HomeRadio (playlists, lock-screen artwork,
// later AirPlay). Same precedence as HomeTV:
//   1. HOMERADIO_BASE_URL (environment)
//   2. the address saved on the web page (/data/settings.json)
//   3. a reverse proxy's X-Forwarded-Host / -Proto / -Prefix
//   4. the request's Host header
// A loopback address is only used when nothing else is available, and is reported as such.
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK = /^(localhost|127(?:\.\d+){3}|\[?::1\]?|0\.0\.0\.0)$/i;

export function normalizeBaseUrl(value) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  const url = new URL(/^https?:\/\//i.test(v) ? v : `http://${v}`);
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http or https');
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

export function isLoopback(baseUrl) {
  try {
    return LOOPBACK.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

const first = (h) => String(h ?? '').split(',')[0].trim();

export class AddressBook {
  constructor(settingsFile, envBaseUrl = '') {
    this.file = settingsFile;
    this.env = envBaseUrl ? normalizeBaseUrl(envBaseUrl) : '';
    this.saved = '';
    try {
      this.saved = normalizeBaseUrl(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).baseUrl);
    } catch { /* nothing saved yet */ }
  }

  /** Saves the address entered on the web page; an empty value clears it. */
  save(value) {
    const baseUrl = normalizeBaseUrl(value);
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* new file */ }
    settings.baseUrl = baseUrl;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(settings, null, 2));
    this.saved = baseUrl;
    return baseUrl;
  }

  /** @returns {{ baseUrl: string, source: 'env'|'saved'|'proxy'|'request', loopback: boolean }} */
  resolve(headers = {}) {
    let baseUrl;
    let source;
    if (this.env) {
      [baseUrl, source] = [this.env, 'env'];
    } else if (this.saved) {
      [baseUrl, source] = [this.saved, 'saved'];
    } else if (first(headers['x-forwarded-host'])) {
      const proto = first(headers['x-forwarded-proto']) || 'http';
      const prefix = first(headers['x-forwarded-prefix']).replace(/\/+$/, '');
      baseUrl = `${proto}://${first(headers['x-forwarded-host'])}${prefix ? `/${prefix.replace(/^\/+/, '')}` : ''}`;
      source = 'proxy';
    } else {
      baseUrl = `http://${headers.host || 'localhost'}`;
      source = 'request';
    }
    return { baseUrl, source, loopback: isLoopback(baseUrl) };
  }
}
