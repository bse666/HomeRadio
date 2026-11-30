// Adresse, unter der Player und andere Geräte HomeRadio erreichen (für Playlists,
// Sperrbildschirm-Cover und später AirPlay). Reihenfolge wie bei HomeTV:
//   1. HOMERADIO_BASE_URL (Umgebung)
//   2. auf der Webseite gespeicherte Adresse (/data/settings.json)
//   3. X-Forwarded-Host / -Proto / -Prefix eines Reverse-Proxys
//   4. Host-Header der Anfrage
// localhost/127.0.0.1 wird nur genommen, wenn nichts anderes da ist, und dann gemeldet.
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK = /^(localhost|127(?:\.\d+){3}|\[?::1\]?|0\.0\.0\.0)$/i;

export function normalizeBaseUrl(value) {
  const v = String(value ?? '').trim();
  if (!v) return '';
  const url = new URL(/^https?:\/\//i.test(v) ? v : `http://${v}`);
  if (!/^https?:$/.test(url.protocol)) throw new Error('Nur http oder https');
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
    } catch { /* noch nichts gespeichert */ }
  }

  /** Speichert die Adresse von der Webseite; leerer Wert löscht sie. */
  save(value) {
    const baseUrl = normalizeBaseUrl(value);
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* neu */ }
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
