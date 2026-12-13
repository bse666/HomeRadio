// Optional DJ PIN (HOMERADIO_DJ_PIN). When set, everything except the guest wish page and
// its API needs a cookie that is handed out after entering the PIN once per device.
import crypto from 'node:crypto';

export const COOKIE = 'homeradio_dj';

// Reachable without the PIN: the wish page and what it needs.
const PUBLIC_API = [
  /^\/api\/health$/,
  /^\/api\/version$/,
  // OwnTone fetches the zone stream; the random token in the path is the protection
  /^\/api\/airplay\/stream\/[0-9a-f]+\.mp3$/,
  /^\/api\/config$/,
  /^\/api\/login$/,
  /^\/api\/guest\//,
  /^\/api\/albums\/\d+\/cover$/,
  /^\/api\/artwork\/[0-9a-f]+\.\w+$/,
  /^\/api\/party\/qr\.svg$/,
];

export class DjAuth {
  constructor(pin = '') {
    this.pin = String(pin || '');
    this.token = this.pin ? crypto.createHmac('sha256', this.pin).update('homeradio-dj').digest('hex') : '';
  }

  get enabled() { return !!this.pin; }

  isPublic(pathname) {
    return !pathname.startsWith('/api/') && pathname !== '/playlist.m3u' ? true : PUBLIC_API.some((re) => re.test(pathname));
  }

  /** True when the request may use DJ functions. */
  allowed(req) {
    if (!this.enabled) return true;
    const cookie = String(req.headers.cookie || '').split(';').map((c) => c.trim().split('='))
      .find(([k]) => k === COOKIE)?.[1] || '';
    return cookie.length === this.token.length && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(this.token));
  }

  check(pin) {
    const a = Buffer.from(String(pin ?? ''));
    const b = Buffer.from(this.pin);
    return this.enabled && a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  cookieHeader() {
    return `${COOKIE}=${this.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`;
  }
}
