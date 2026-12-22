import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS albums (
  id      INTEGER PRIMARY KEY,
  key     TEXT NOT NULL UNIQUE,
  title   TEXT NOT NULL,
  artist  TEXT NOT NULL,
  year    INTEGER,
  cover   TEXT
);
CREATE TABLE IF NOT EXISTS tracks (
  id        INTEGER PRIMARY KEY,
  path      TEXT NOT NULL UNIQUE,
  mtime     REAL NOT NULL,
  size      INTEGER NOT NULL,
  title     TEXT NOT NULL,
  artist    TEXT NOT NULL,
  album_id  INTEGER NOT NULL REFERENCES albums(id),
  genre     TEXT NOT NULL,
  year      INTEGER,
  track_no  INTEGER,
  disc_no   INTEGER,
  duration  REAL,
  mime      TEXT
);
CREATE INDEX IF NOT EXISTS tracks_album ON tracks(album_id);
CREATE INDEX IF NOT EXISTS tracks_genre ON tracks(genre COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS albums_artist ON albums(artist COLLATE NOCASE);

-- Shared play queue. position orders upcoming items; played items keep theirs for history.
CREATE TABLE IF NOT EXISTS queue_items (
  id           INTEGER PRIMARY KEY,
  track_id     INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position     REAL NOT NULL,
  source       TEXT NOT NULL DEFAULT 'dj',      -- dj | auto | wish
  status       TEXT NOT NULL DEFAULT 'queued',  -- queued | current | played | pending
  requested_by TEXT,
  added_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS queue_status ON queue_items(status, position);

-- Everything that was played, used by the auto queue to avoid repeats and for "top" mode.
CREATE TABLE IF NOT EXISTS history (
  id        INTEGER PRIMARY KEY,
  track_id  INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  played_at INTEGER NOT NULL  -- unix ms
);
CREATE INDEX IF NOT EXISTS history_played ON history(played_at);
CREATE INDEX IF NOT EXISTS history_track ON history(track_id);

-- Background audio analysis for transitions (src/analyzer.js). mtime ties it to the file version.
CREATE TABLE IF NOT EXISTS analysis (
  track_id    INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  mtime       REAL NOT NULL,
  duration    REAL,
  start_sec   REAL,   -- first non-silent moment
  end_sec     REAL,   -- last non-silent moment
  loudness_db REAL,
  intro_db    REAL,   -- energy of the first 15 s
  outro_db    REAL,   -- energy of the last 15 s
  bpm         REAL,
  error       TEXT
);

-- Internet radio stations (src/radio.js); uuid = radio-browser.info station id when added from the catalogue
CREATE TABLE IF NOT EXISTS stations (
  id       INTEGER PRIMARY KEY,
  name     TEXT NOT NULL,
  url      TEXT NOT NULL,
  homepage TEXT,
  favicon  TEXT,
  tags     TEXT,
  country  TEXT,
  codec    TEXT,
  bitrate  INTEGER,
  uuid     TEXT UNIQUE,
  added_at INTEGER NOT NULL
);

-- files the scanner could not read: skipped until they change, so a broken file costs nothing per scan
CREATE TABLE IF NOT EXISTS scan_errors (
  path  TEXT PRIMARY KEY,
  mtime REAL,
  size  INTEGER,
  error TEXT NOT NULL
);

-- cover art found online for radio titles (src/artwork.js); file NULL = nothing found until expires_at
CREATE TABLE IF NOT EXISTS radio_artwork (
  key        TEXT PRIMARY KEY,
  file       TEXT,
  expires_at INTEGER
);

-- Channels with one shared program for all devices (src/channels.js)
CREATE TABLE IF NOT EXISTS channels (
  id     INTEGER PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  name   TEXT NOT NULL,
  config TEXT NOT NULL -- JSON, see CHANNEL_DEFAULTS
);
CREATE TABLE IF NOT EXISTS channel_slots (
  id         INTEGER PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  track_id   INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  starts_at  INTEGER NOT NULL, -- unix ms
  duration   INTEGER NOT NULL, -- ms on air
  start_sec  REAL NOT NULL DEFAULT 0 -- position in the file at starts_at
);
CREATE INDEX IF NOT EXISTS channel_slots_time ON channel_slots(channel_id, starts_at);

-- exact track lengths, known once src/media-cache.js made a file; mtime ties them to the file version
CREATE TABLE IF NOT EXISTS track_durations (
  track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  mtime    REAL NOT NULL,
  duration REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Upgrades data written by older versions. Safe to run on every start. */
function migrate(db) {
  const trackCols = db.prepare('PRAGMA table_info(tracks)').all().map((c) => c.name);
  if (!trackCols.includes('tag_bpm')) db.exec('ALTER TABLE tracks ADD COLUMN tag_bpm REAL');
  if (!trackCols.includes('tag_key')) db.exec('ALTER TABLE tracks ADD COLUMN tag_key TEXT');

  // 0.1 stored German placeholders for missing tags; the UI now translates English ones.
  // 0.1 separated album keys with NUL, which node:sqlite cuts off when reading; use the unit separator.
  // SQLite's replace() stops at NUL, so cut the blob around the separator instead.
  db.exec(`UPDATE albums SET key = CAST(
      substr(CAST(key AS BLOB), 1, instr(CAST(key AS BLOB), x'00') - 1) || x'1f' ||
      substr(CAST(key AS BLOB), instr(CAST(key AS BLOB), x'00') + 1) AS TEXT)
    WHERE instr(CAST(key AS BLOB), x'00') > 0`);
  db.exec(`
    UPDATE tracks SET artist = 'Unknown Artist' WHERE artist = 'Unbekannter Künstler';
    UPDATE tracks SET genre = 'Unknown Genre' WHERE genre = 'Unbekannt';
    UPDATE albums SET artist = 'Unknown Artist', key = replace(key, 'unbekannter künstler', 'unknown artist')
      WHERE artist = 'Unbekannter Künstler'
        AND NOT EXISTS (SELECT 1 FROM albums b WHERE b.key = replace(albums.key, 'unbekannter künstler', 'unknown artist'));
  `);
}
