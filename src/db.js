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
`;

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}
