// Channels: every device on a channel hears the same moment. The server keeps the clock and a program
// (which track starts when); the browsers play the files themselves and stay in step (public/sync.js).
// As in HomeTV the clock goes on while nobody listens, but no work is done: the program is only
// extended when a client asks for it, and files are only prepared for channels somebody plays.
import { EventEmitter } from 'node:events';
import { transitionFit } from './transitions.js';

export const SKIP_LEAD_MS = 1500;          // a skip takes effect this much later, so all devices switch together
const PLAN_AHEAD_MS = 30 * 60_000;
const MIN_UPCOMING = 3;
const RESUME_GAP_MS = 60 * 60_000;         // idle for longer: start somewhere in a new track
const LISTENER_MS = 45_000;                // a client counts as listening this long after its last request
const HOUR = 3600_000;
// best known length: exact from the prepared file, from the analysis, from the tags, or guessed from the
// size (VBR MP3s without a header have none) until the file is prepared, which happens before it airs
const DURATION = 'COALESCE(m.duration, an.duration, t.duration, t.size * 8 / 192000.0)';

export class ChannelError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const CHANNEL_DEFAULTS = {
  genres: [], artists: [], yearFrom: null, yearTo: null,
  order: 'shuffle',     // shuffle | sequential
  noRepeatHours: 8,     // shuffle: no track again within this time (best effort on small channels)
  artistGap: 3,         // shuffle: no artist again within the last N tracks
  skip: 'dj',           // dj = everybody with DJ rights may skip for all, off = nobody
};

export function normalizeChannel(input = {}) {
  const c = { ...CHANNEL_DEFAULTS, ...input };
  const list = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))].slice(0, 200) : []);
  const int = (v, min, max, d) => (v !== '' && v != null && Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : d);
  return {
    genres: list(c.genres),
    artists: list(c.artists),
    yearFrom: int(c.yearFrom, 1000, 3000, null),
    yearTo: int(c.yearTo, 1000, 3000, null),
    order: c.order === 'sequential' ? 'sequential' : 'shuffle',
    noRepeatHours: int(c.noRepeatHours, 0, 720, CHANNEL_DEFAULTS.noRepeatHours),
    artistGap: int(c.artistGap, 0, 50, CHANNEL_DEFAULTS.artistGap),
    skip: c.skip === 'off' ? 'off' : 'dj',
  };
}

const SLOT_COLS = 'id, track_id AS trackId, starts_at AS startsAt, duration, start_sec AS startSec';

/** Emits 'change' (channel id) when a running program changes, 'list' when channels were edited. */
export class Channels extends EventEmitter {
  constructor(db, { now = () => Date.now(), random = Math.random, media = null } = {}) {
    super();
    this.setMaxListeners(0); // one listener per open browser
    Object.assign(this, { db, now, random, media });
    this.listeners_ = new Map(); // channel id → Map(client id → last seen)
    if (media) media.onDuration = (id, sec) => this.setDuration(id, sec);
  }

  // ---------- channels ----------

  list() {
    return this.db.prepare('SELECT id, number, name, config FROM channels ORDER BY number, id').all()
      .map(({ config, ...c }) => ({ ...c, config: normalizeChannel(JSON.parse(config)) }));
  }

  get(id) {
    const c = this.list().find((x) => x.id === Number(id));
    if (!c) throw new ChannelError('Channel not found', 404);
    return c;
  }

  #check(input, own = null) {
    const name = String(input.name ?? '').trim().slice(0, 80);
    if (!name) throw new ChannelError('Name missing');
    const others = this.list().filter((c) => c.id !== own);
    let number = Number(input.number);
    if (!input.number) for (number = 1; others.some((c) => c.number === number);) number++;
    if (!Number.isInteger(number) || number < 1 || number > 9999) throw new ChannelError('Invalid channel number');
    if (others.some((c) => c.number === number)) throw new ChannelError('Channel number is taken', 409);
    return { name, number, config: normalizeChannel(input.config) };
  }

  create(input = {}) {
    const c = this.#check(input);
    const r = this.db.prepare('INSERT INTO channels (number, name, config) VALUES (?, ?, ?)').run(c.number, c.name, JSON.stringify(c.config));
    this.emit('list');
    return this.get(Number(r.lastInsertRowid));
  }

  /** Changes a channel. The running track plays on; what comes after it follows the new settings. */
  update(id, input = {}) {
    const old = this.get(id);
    const c = this.#check({ ...old, ...input, config: { ...old.config, ...input.config } }, old.id);
    this.db.prepare('UPDATE channels SET number = ?, name = ?, config = ? WHERE id = ?').run(c.number, c.name, JSON.stringify(c.config), old.id);
    if (JSON.stringify(c.config) !== JSON.stringify(old.config)) {
      this.db.prepare('DELETE FROM channel_slots WHERE channel_id = ? AND starts_at > ?').run(old.id, this.now());
    }
    this.emit('list');
    this.emit('change', old.id);
    return this.get(old.id);
  }

  remove(id) {
    const { id: cid } = this.get(id);
    this.db.prepare('DELETE FROM channels WHERE id = ?').run(cid);
    this.listeners_.delete(cid);
    this.emit('list');
  }

  /** Tracks that fit the settings, in library order, with what the picking needs. */
  pool(config) {
    const where = [`${DURATION} > 1`];
    const args = [];
    const any = (col, values) => {
      if (!values.length) return;
      where.push(`(${values.map(() => `${col} = ? COLLATE NOCASE`).join(' OR ')})`);
      args.push(...values);
    };
    any('t.genre', config.genres);
    any('t.artist', config.artists);
    if (config.yearFrom) { where.push('t.year >= ?'); args.push(config.yearFrom); }
    if (config.yearTo) { where.push('t.year <= ?'); args.push(config.yearTo); }
    return this.db.prepare(`SELECT t.id, t.artist, ${DURATION} AS duration,
        an.start_sec AS startSec, an.end_sec AS endSec, COALESCE(t.tag_bpm, an.bpm) AS bpm, t.tag_key AS key,
        an.intro_db AS introDb, an.outro_db AS outroDb
      FROM tracks t JOIN albums a ON a.id = t.album_id
      LEFT JOIN analysis an ON an.track_id = t.id AND an.mtime = t.mtime AND an.error IS NULL
      LEFT JOIN track_durations m ON m.track_id = t.id AND m.mtime = t.mtime
      WHERE ${where.join(' AND ')}
      ORDER BY a.artist COLLATE NOCASE, a.year, a.title COLLATE NOCASE, t.disc_no, t.track_no, t.id`).all(...args);
  }

  /** How many tracks and hours the settings give, for the form. */
  preview(config) {
    const pool = this.pool(normalizeChannel(config));
    return { tracks: pool.length, artists: new Set(pool.map((t) => t.artist.toLowerCase())).size, hours: pool.reduce((s, t) => s + t.duration, 0) / 3600 };
  }

  /** Channels the library is good for and that do not exist yet: genres first, then decades. */
  suggestions({ min = 15, limit = 8 } = {}) {
    const have = this.list().map((c) => c.config);
    const genres = this.db.prepare(`SELECT genre, COUNT(*) AS n FROM tracks WHERE genre <> 'Unknown Genre'
      GROUP BY genre COLLATE NOCASE HAVING n >= ? ORDER BY n DESC`).all(min)
      .filter((g) => !have.some((c) => c.genres.some((x) => x.toLowerCase() === g.genre.toLowerCase())))
      .map((g) => ({ kind: 'genre', value: g.genre, tracks: g.n, config: { genres: [g.genre] } }));
    const decades = this.db.prepare(`SELECT (year / 10) * 10 AS decade, COUNT(*) AS n FROM tracks WHERE year BETWEEN 1900 AND 2100
      GROUP BY decade HAVING n >= ? ORDER BY n DESC`).all(min)
      .filter((d) => !have.some((c) => c.yearFrom === d.decade && c.yearTo === d.decade + 9))
      .map((d) => ({ kind: 'decade', value: d.decade, tracks: d.n, config: { yearFrom: d.decade, yearTo: d.decade + 9 } }));
    return [...genres.slice(0, limit), ...decades.slice(0, limit / 2)];
  }

  // ---------- program ----------

  #slots(id) {
    return this.db.prepare(`SELECT ${SLOT_COLS} FROM channel_slots WHERE channel_id = ? ORDER BY starts_at, id`).all(id);
  }

  /** The part of a track that goes on air, without silence at the edges when the analysis found any. */
  #airing(t) {
    const startSec = t.startSec > 0.5 && t.startSec < t.duration ? t.startSec : 0;
    const end = t.endSec > startSec && t.duration - t.endSec > 1.5 ? t.endSec : t.duration;
    return { trackId: t.id, startSec, duration: Math.max(1000, Math.round((end - startSec) * 1000)) };
  }

  #pick(config, pool, slots) {
    const last = slots.at(-1);
    if (config.order === 'sequential') return pool[(pool.findIndex((t) => t.id === last?.trackId) + 1) % pool.length];
    const at = last ? last.startsAt + last.duration : this.now();
    const lastAired = new Map(slots.map((s) => [s.trackId, s.startsAt + s.duration]));
    const byId = new Map(pool.map((t) => [t.id, t]));
    const recent = new Set(config.artistGap ? slots.slice(-config.artistGap).map((s) => byId.get(s.trackId)?.artist.toLowerCase()) : []);
    const fresh = pool.filter((t) => t.id !== last?.trackId && !(at - (lastAired.get(t.id) ?? -Infinity) < config.noRepeatHours * HOUR));
    if (!fresh.length) return pool.reduce((a, b) => ((lastAired.get(b.id) ?? 0) < (lastAired.get(a.id) ?? 0) ? b : a)); // the one heard longest ago
    const other = fresh.filter((t) => !recent.has(t.artist.toLowerCase()));
    const before = byId.get(last?.trackId);
    // mostly random, with a bonus for tracks that follow the previous one smoothly
    let best = null;
    let bestRank = -1;
    for (const t of other.length ? other : fresh) {
      const rank = 0.7 * this.random() + 0.3 * ((before && transitionFit(before, t)) ?? 0.5);
      if (rank > bestRank) { best = t; bestRank = rank; }
    }
    return best;
  }

  /** What is on air after a long time without listeners: { airing, startsAt }. */
  #rejoin(config, pool, slots, end, now) {
    if (config.order === 'sequential' && end != null) {
      const airings = pool.map((t) => this.#airing(t));
      const cycle = airings.reduce((n, a) => n + a.duration, 0);
      let left = (now - end) % cycle;
      let i = (pool.findIndex((t) => t.id === slots.at(-1).trackId) + 1) % pool.length;
      while (left >= airings[i].duration) { left -= airings[i].duration; i = (i + 1) % pool.length; }
      return { airing: airings[i], startsAt: now - left };
    }
    const airing = this.#airing(this.#pick(config, pool, slots));
    return { airing, startsAt: Math.round(now - this.random() * 0.6 * airing.duration) };
  }

  /**
   * Brings the program up to date: something is on air now and enough is planned ahead.
   * The channel's clock never stops: tuning in lands where the program would be by now. After a short
   * break the tracks in between are filled in; after a long one a random channel simply starts in the
   * middle of a track and a sequential one is moved on by the time that passed.
   */
  #ensure(channel) {
    const now = this.now();
    const { id } = channel;
    // old entries go, except the last one: a sequential channel continues from it
    this.db.prepare(`DELETE FROM channel_slots WHERE channel_id = ? AND starts_at + duration < ?
      AND id <> (SELECT id FROM channel_slots WHERE channel_id = ? ORDER BY starts_at DESC, id DESC LIMIT 1)`)
      .run(id, now - Math.max(24, channel.config.noRepeatHours) * HOUR, id);
    let slots = this.#slots(id);
    // close gaps left by deleted tracks, so the program has no holes
    const move = this.db.prepare('UPDATE channel_slots SET starts_at = ? WHERE id = ?');
    let end = null;
    for (const s of slots) {
      if (s.startsAt > now) {
        const at = end != null && end > now ? end : now;
        if (s.startsAt !== at) { s.startsAt = at; move.run(at, s.id); }
      }
      end = s.startsAt + s.duration;
    }
    const upcoming = () => slots.filter((s) => s.startsAt > now).length;
    if (end != null && end >= now + PLAN_AHEAD_MS && upcoming() >= MIN_UPCOMING) return slots;

    const pool = this.pool(channel.config);
    if (!pool.length) return slots;
    const insert = this.db.prepare('INSERT INTO channel_slots (channel_id, track_id, starts_at, duration, start_sec) VALUES (?, ?, ?, ?, ?)');
    let first = null; // where to start when the program does not simply go on
    if (end == null || now - end > RESUME_GAP_MS) {
      first = this.#rejoin(channel.config, pool, slots, end, now);
      end = first.startsAt;
    }
    this.db.exec('BEGIN');
    try {
      while (first || end < now + PLAN_AHEAD_MS || upcoming() < MIN_UPCOMING) {
        const a = first?.airing ?? this.#airing(this.#pick(channel.config, pool, slots));
        first = null;
        const startsAt = end;
        const r = insert.run(id, a.trackId, startsAt, a.duration, a.startSec);
        slots.push({ id: Number(r.lastInsertRowid), ...a, startsAt });
        end = startsAt + a.duration;
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return slots;
  }

  #withTracks(slots) {
    if (!slots.length) return [];
    const ids = [...new Set(slots.map((s) => s.trackId))];
    const rows = this.db.prepare(`SELECT t.id, t.title, t.artist, t.album_id AS albumId, a.title AS album, t.genre, t.year,
        (a.cover IS NOT NULL) AS hasCover, COALESCE(t.tag_bpm, an.bpm) AS bpm
      FROM tracks t JOIN albums a ON a.id = t.album_id LEFT JOIN analysis an ON an.track_id = t.id
      WHERE t.id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    const byId = new Map(rows.map((r) => [r.id, { ...r, hasCover: !!r.hasCover }]));
    return slots.map(({ trackId, ...s }) => ({ ...s, track: byId.get(trackId) }));
  }

  /** Current track and the next ones; times are server time in ms. */
  program(id, { count = 4 } = {}) {
    const channel = this.get(id);
    const now = this.now();
    const slots = this.#ensure(channel).filter((s) => s.startsAt + s.duration > now).slice(0, count + 1);
    const [first, ...rest] = this.#withTracks(slots);
    const onAir = first && first.startsAt <= now;
    return {
      id: channel.id, number: channel.number, name: channel.name, skip: channel.config.skip, now,
      listeners: this.listeners(channel.id),
      current: onAir ? first : null, upcoming: onAir || !first ? rest : [first, ...rest],
    };
  }

  /** A client plays this channel; prepares the files it needs next. */
  tuneIn(id, client, format) {
    const cid = this.get(id).id;
    if (!this.listeners_.has(cid)) this.listeners_.set(cid, new Map());
    if (client) this.listeners_.get(cid).set(String(client).slice(0, 64), this.now());
    const p = this.program(cid);
    for (const s of [p.current, p.upcoming[0]]) if (s) this.media?.prepare(s.track.id, format);
    return p;
  }

  tuneOut(id, client) {
    this.listeners_.get(Number(id))?.delete(String(client));
  }

  listeners(id) {
    const seen = this.listeners_.get(id);
    if (!seen) return 0;
    for (const [client, at] of seen) if (this.now() - at > LISTENER_MS) seen.delete(client);
    return seen.size;
  }

  /** All channels with what is on right now, listened to or not. */
  overview() {
    return this.list().map((c) => ({ ...c, listeners: this.listeners(c.id), current: this.program(c.id).current }));
  }

  /** Moves everything after a slot so that it follows without a gap. */
  #follow(channelId, slotId, end) {
    const move = this.db.prepare('UPDATE channel_slots SET starts_at = ? WHERE id = ?');
    let seen = false;
    for (const s of this.#slots(channelId)) {
      if (seen) { move.run(end, s.id); end += s.duration; }
      if (s.id === slotId) seen = true;
    }
  }

  /**
   * Next track for everybody on the channel, a moment from now. `from` is the slot the caller hears;
   * when it is over or already being skipped nothing happens, so two taps do not skip twice.
   */
  skip(id, from) {
    const channel = this.get(id);
    if (channel.config.skip === 'off') throw new ChannelError('Skipping is turned off for this channel', 403);
    const now = this.now();
    const cur = this.#ensure(channel).find((s) => s.startsAt <= now && s.startsAt + s.duration > now);
    if (!cur || (from != null && cur.id !== Number(from))) return false;
    const end = now + SKIP_LEAD_MS;
    if (cur.startsAt + cur.duration <= end) return false;
    this.db.prepare('UPDATE channel_slots SET duration = ? WHERE id = ?').run(end - cur.startsAt, cur.id);
    this.#follow(channel.id, cur.id, end);
    this.emit('change', channel.id);
    return true;
  }

  /** Exact length of a track, known once its file was made. Corrects programs that planned with an estimate. */
  setDuration(trackId, seconds) {
    const track = this.db.prepare('SELECT mtime FROM tracks WHERE id = ?').get(trackId);
    if (!track) return;
    this.db.prepare(`INSERT INTO track_durations (track_id, mtime, duration) VALUES (?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET mtime = excluded.mtime, duration = excluded.duration`).run(trackId, track.mtime, seconds);
    const now = this.now();
    const t = this.pool(normalizeChannel()).find((x) => x.id === trackId);
    if (!t) return;
    const want = this.#airing(t);
    const rows = this.db.prepare(`SELECT channel_id AS channelId, ${SLOT_COLS} FROM channel_slots
      WHERE track_id = ? AND starts_at + duration > ?`).all(trackId, now);
    for (const s of rows) {
      if (Math.abs(s.duration - want.duration) < 50) continue;
      if (s.startsAt + s.duration - now <= SKIP_LEAD_MS) continue; // about to end or being skipped: the devices already count on it
      const duration = Math.max(want.duration, now - s.startsAt + SKIP_LEAD_MS);
      this.db.prepare('UPDATE channel_slots SET duration = ?, start_sec = ? WHERE id = ?').run(duration, want.startSec, s.id);
      this.#follow(s.channelId, s.id, s.startsAt + duration);
      this.emit('change', s.channelId);
    }
  }
}
