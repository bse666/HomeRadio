// Shared play queue kept on the server, so a DJ panel, a party screen and the
// playing device all see and change the same list. Changes are announced through
// the 'change' event (sent to browsers as server-sent events).
import { EventEmitter } from 'node:events';
import { AutoQueue, normalizeAutoSettings } from './autoqueue.js';

export const PARTY_DEFAULTS = { enabled: false, approval: true, maxWishesPerGuest: 3 };

export const TRACK_COLS = `t.id, t.title, t.artist, t.album_id AS albumId, a.title AS album, a.artist AS albumArtist,
  t.genre, t.year, t.track_no AS trackNo, t.disc_no AS discNo, t.duration, (a.cover IS NOT NULL) AS hasCover`;

export function normalizeParty(input = {}) {
  const s = { ...PARTY_DEFAULTS, ...input };
  const max = Number(s.maxWishesPerGuest);
  return {
    enabled: !!s.enabled,
    approval: s.approval !== false,
    maxWishesPerGuest: Number.isFinite(max) ? Math.min(50, Math.max(1, Math.round(max))) : PARTY_DEFAULTS.maxWishesPerGuest,
  };
}

export class QueueError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class PlayQueue extends EventEmitter {
  constructor(db, { now = () => Date.now(), random = Math.random } = {}) {
    super();
    this.setMaxListeners(0); // one listener per open browser
    this.db = db;
    this.now = now;
    this.auto = new AutoQueue(db, { now, random });
    this.version = 0;
    this.autoSettings = normalizeAutoSettings(this.#kvGet('auto'));
    this.party = normalizeParty(this.#kvGet('party'));
    // a live station playing instead of the queue: { id, name, favicon, title, cover }; the queue waits meanwhile
    const radio = this.#kvGet('radio');
    this.radio = radio?.id ? { ...radio, title: null, cover: null } : null;
    // optional cover lookup for radio titles: { find(title) → Promise<url|null> } (src/artwork.js)
    this.artwork = null;
  }

  #kvGet(key) {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
    try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
  }

  #kvSet(key, value) {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  #items(status, order = 'position') {
    return this.db.prepare(`SELECT id, track_id AS trackId, source, status, requested_by AS requestedBy
      FROM queue_items WHERE status = ? ORDER BY ${order}`).all(status);
  }

  #current() {
    return this.db.prepare(`SELECT id, track_id AS trackId, source, requested_by AS requestedBy
      FROM queue_items WHERE status = 'current'`).get();
  }

  /** Rewrites positions of upcoming items in the given order. */
  #writeOrder(ids) {
    const upd = this.db.prepare('UPDATE queue_items SET position = ? WHERE id = ?');
    ids.forEach((id, i) => upd.run(i + 1, id));
  }

  #insert(trackIds, { source = 'dj', status = 'queued', requestedBy = null } = {}) {
    const exists = this.db.prepare('SELECT 1 FROM tracks WHERE id = ?');
    const ins = this.db.prepare('INSERT INTO queue_items (track_id, position, source, status, requested_by) VALUES (?, 0, ?, ?, ?)');
    const ids = [];
    for (const tid of trackIds) {
      if (!exists.get(tid)) continue;
      ids.push(Number(ins.run(tid, source, status, requestedBy).lastInsertRowid));
    }
    return ids;
  }

  #makeCurrent(itemId) {
    const cur = this.#current();
    if (cur) this.db.prepare("UPDATE queue_items SET status = 'played', position = ? WHERE id = ?").run(this.now(), cur.id);
    if (itemId == null) return;
    this.db.prepare("UPDATE queue_items SET status = 'current' WHERE id = ?").run(itemId);
    const { trackId } = this.db.prepare('SELECT track_id AS trackId FROM queue_items WHERE id = ?').get(itemId);
    this.db.prepare('INSERT INTO history (track_id, played_at) VALUES (?, ?)').run(trackId, this.now());
    // keep the played list short
    this.db.prepare(`DELETE FROM queue_items WHERE status = 'played' AND id NOT IN
      (SELECT id FROM queue_items WHERE status = 'played' ORDER BY position DESC LIMIT 50)`).run();
  }

  #leaveRadio() {
    if (!this.radio) return;
    this.radio = null;
    this.#kvSet('radio', {});
  }

  /** Announces a change that lives outside the queue tables (e.g. the AirPlay zone state). */
  touch() {
    this.#changed();
  }

  #changed() {
    this.version++;
    this.emit('change', this.version);
  }

  #tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Appends auto-queue suggestions when the upcoming list is shorter than queueLength. */
  refill() {
    const s = this.autoSettings;
    if (s.mode === 'off') return 0;
    const upcoming = this.#items('queued');
    if (upcoming.length >= s.queueLength) return 0;
    const cur = this.#current();
    const recent = this.db.prepare('SELECT track_id FROM history ORDER BY played_at DESC, id DESC LIMIT 50').all()
      .map((r) => r.track_id).reverse();
    const recentIds = [...recent, ...(cur ? [cur.trackId] : []), ...upcoming.map((i) => i.trackId)];
    const seed = upcoming.at(-1)?.trackId ?? cur?.trackId ?? recent.at(-1) ?? null;
    const ids = this.auto.suggest(s, seed, recentIds);
    if (!ids.length) return 0;
    const added = this.#insert(ids, { source: 'auto' });
    this.#writeOrder([...upcoming.map((i) => i.id), ...added]);
    return added.length;
  }

  /** Replaces the upcoming list and starts playing trackIds[start]. Pending wishes stay. */
  playNow(trackIds, start = 0) {
    if (!trackIds?.length) throw new QueueError('No tracks');
    this.#tx(() => {
      this.db.prepare("DELETE FROM queue_items WHERE status = 'queued'").run();
      const ids = this.#insert(trackIds.slice(Math.max(0, start)));
      if (!ids.length) throw new QueueError('Unknown tracks', 404);
      this.#makeCurrent(ids[0]);
      this.#writeOrder(ids.slice(1));
      this.refill();
    });
    this.#leaveRadio();
    this.#changed();
  }

  /**
   * Adds tracks. where: 'next' (right after the current track), 'end', or 'beforeAuto'
   * (behind DJ picks and wishes, ahead of auto suggestions; used for wishes).
   */
  add(trackIds, { where = 'end', source = 'dj', requestedBy = null, status = 'queued' } = {}) {
    if (!trackIds?.length) throw new QueueError('No tracks');
    let added;
    this.#tx(() => {
      added = this.#insert(trackIds, { source, requestedBy, status });
      if (status !== 'queued') return;
      const order = this.#items('queued').map((i) => i.id).filter((id) => !added.includes(id));
      if (where === 'next') order.unshift(...added);
      else if (where === 'beforeAuto') {
        const items = this.#items('queued').filter((i) => !added.includes(i.id));
        const firstAuto = items.findIndex((i) => i.source === 'auto');
        order.splice(firstAuto < 0 ? order.length : firstAuto, 0, ...added);
      } else order.push(...added);
      this.#writeOrder(order);
      if (!this.#current()) this.#advance();
    });
    this.#changed();
    return added;
  }

  /** Moves an upcoming item to index (0 = next). */
  move(itemId, index) {
    const order = this.#items('queued').map((i) => i.id);
    const from = order.indexOf(Number(itemId));
    if (from < 0) throw new QueueError('Not in queue', 404);
    order.splice(from, 1);
    order.splice(Math.max(0, Math.min(order.length, Number(index) || 0)), 0, Number(itemId));
    this.#writeOrder(order);
    this.#changed();
  }

  remove(itemId) {
    const r = this.db.prepare("DELETE FROM queue_items WHERE id = ? AND status IN ('queued', 'pending')").run(itemId);
    if (!r.changes) throw new QueueError('Not in queue', 404);
    this.refill();
    this.#changed();
  }

  /** Removes all upcoming items (DJ "clear"); the auto queue refills right away if enabled. */
  clear() {
    this.db.prepare("DELETE FROM queue_items WHERE status = 'queued'").run();
    this.refill();
    this.#changed();
  }

  #advance() {
    if (!this.#items('queued').length) this.refill();
    const next = this.#items('queued')[0];
    this.#makeCurrent(next ? next.id : null);
    this.refill();
  }

  /**
   * Skips to the next item. `from` is the item the caller is playing; if the queue has
   * already moved on (another device skipped), nothing happens. Keeps devices in step.
   */
  next(from) {
    const cur = this.#current();
    if (from != null && cur && cur.id !== Number(from)) return false;
    this.#tx(() => this.#advance());
    this.#leaveRadio();
    this.#changed();
    return true;
  }

  prev(from) {
    const cur = this.#current();
    if (from != null && cur && cur.id !== Number(from)) return false;
    const last = this.db.prepare("SELECT id FROM queue_items WHERE status = 'played' ORDER BY position DESC LIMIT 1").get();
    if (!last) return false;
    this.#tx(() => {
      const order = this.#items('queued').map((i) => i.id);
      if (cur) {
        this.db.prepare("UPDATE queue_items SET status = 'queued' WHERE id = ?").run(cur.id);
        order.unshift(cur.id);
      }
      this.db.prepare("UPDATE queue_items SET status = 'current' WHERE id = ?").run(last.id);
      this.#writeOrder(order);
    });
    this.#leaveRadio();
    this.#changed();
    return true;
  }

  /** Plays an upcoming item right away; items before it stay queued. */
  jump(itemId) {
    const item = this.#items('queued').find((i) => i.id === Number(itemId));
    if (!item) throw new QueueError('Not in queue', 404);
    this.#tx(() => {
      this.#makeCurrent(item.id);
      this.refill();
    });
    this.#leaveRadio();
    this.#changed();
  }

  // ---------- radio ----------

  /** Plays a station on the output device; the queue keeps its place and resumes afterwards. */
  playRadio(station) {
    this.radio = { id: station.id, name: station.name, favicon: station.favicon ?? null, title: null, cover: null };
    this.#kvSet('radio', { id: station.id, name: station.name, favicon: station.favicon ?? null });
    this.#changed();
  }

  stopRadio() {
    if (!this.radio) return false;
    this.#leaveRadio();
    this.#changed();
    return true;
  }

  /** Now-playing text from the station's ICY metadata; looks up a cover for it in the background. */
  setRadioTitle(stationId, title) {
    title = title || null;
    if (!this.radio || this.radio.id !== stationId || this.radio.title === title) return;
    this.radio = { ...this.radio, title, cover: null };
    this.#changed();
    if (!title || !this.artwork) return;
    this.artwork.find(title).then((cover) => {
      if (!cover || this.radio?.id !== stationId || this.radio.title !== title) return;
      this.radio = { ...this.radio, cover };
      this.#changed();
    }, () => {});
  }

  // ---------- party wishes ----------

  wish(trackId, guest) {
    if (!this.party.enabled) throw new QueueError('Party mode is off', 403);
    const name = String(guest || '').trim().slice(0, 40) || 'Guest';
    const open = this.db.prepare(`SELECT COUNT(*) AS n FROM queue_items
      WHERE source = 'wish' AND requested_by = ? AND status IN ('queued', 'pending')`).get(name).n;
    if (open >= this.party.maxWishesPerGuest) throw new QueueError('Too many open wishes', 429);
    const dup = this.db.prepare(`SELECT 1 FROM queue_items WHERE track_id = ? AND status IN ('queued', 'pending', 'current')`).get(trackId);
    if (dup) throw new QueueError('Already in the queue', 409);
    const [id] = this.add([trackId], {
      where: 'beforeAuto', source: 'wish', requestedBy: name, status: this.party.approval ? 'pending' : 'queued',
    });
    if (!id) throw new QueueError('Unknown track', 404);
    return id;
  }

  approve(itemId) {
    const item = this.db.prepare("SELECT id FROM queue_items WHERE id = ? AND status = 'pending'").get(itemId);
    if (!item) throw new QueueError('No such wish', 404);
    this.#tx(() => {
      const items = this.#items('queued');
      const order = items.map((i) => i.id);
      const firstAuto = items.findIndex((i) => i.source === 'auto');
      order.splice(firstAuto < 0 ? order.length : firstAuto, 0, item.id);
      this.db.prepare("UPDATE queue_items SET status = 'queued' WHERE id = ?").run(item.id);
      this.#writeOrder(order);
      if (!this.#current()) this.#advance();
    });
    this.#changed();
  }

  reject(itemId) {
    const r = this.db.prepare("DELETE FROM queue_items WHERE id = ? AND status = 'pending'").run(itemId);
    if (!r.changes) throw new QueueError('No such wish', 404);
    this.#changed();
  }

  // ---------- settings ----------

  setAuto(input) {
    this.autoSettings = normalizeAutoSettings({ ...this.autoSettings, ...input });
    this.#kvSet('auto', this.autoSettings);
    this.refill();
    this.#changed();
    return this.autoSettings;
  }

  setParty(input) {
    this.party = normalizeParty({ ...this.party, ...input });
    this.#kvSet('party', this.party);
    this.#changed();
    return this.party;
  }

  // ---------- reading ----------

  #withTracks(items) {
    if (!items.length) return [];
    const ids = [...new Set(items.map((i) => i.trackId))];
    // startSec/endSec: audible part found by the analysis, so players can skip silence at the edges;
    // bpm drives the simulated visualizer on devices without an audio signal
    const rows = this.db.prepare(`SELECT ${TRACK_COLS}, an.start_sec AS startSec, an.end_sec AS endSec, an.bpm AS bpm
      FROM tracks t JOIN albums a ON a.id = t.album_id
      LEFT JOIN analysis an ON an.track_id = t.id AND an.mtime = t.mtime AND an.error IS NULL
      WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const byId = new Map(rows.map((r) => [r.id, { ...r, hasCover: !!r.hasCover, startSec: r.startSec ?? 0, endSec: r.endSec ?? 0, bpm: r.bpm ?? null }]));
    return items.filter((i) => byId.has(i.trackId)).map(({ trackId, status, ...rest }) => ({ ...rest, track: byId.get(trackId) }));
  }

  snapshot() {
    const cur = this.#current();
    return {
      version: this.version,
      current: cur ? this.#withTracks([cur])[0] ?? null : null,
      upcoming: this.#withTracks(this.#items('queued')),
      pending: this.#withTracks(this.#items('pending', 'id')),
      history: this.#withTracks(this.#items('played', 'position DESC').slice(0, 20)),
      auto: this.autoSettings,
      party: this.party,
      radio: this.radio,
      airplay: this.airplayState?.() ?? null,
    };
  }
}
