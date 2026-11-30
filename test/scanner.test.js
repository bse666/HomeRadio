import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { Scanner, normalizeGenre, clean } from '../src/scanner.js';
import { fsPath, isRawPath } from '../src/paths.js';
import { writeMp3, tmpDir, PNG_1PX } from './helpers.js';

function setup() {
  const root = tmpDir();
  const musicDir = path.join(root, 'music');
  const coverDir = path.join(root, 'data', 'covers');
  const db = openDb(':memory:');
  return { root, musicDir, coverDir, db, scanner: new Scanner(db, { musicDir, coverDir }) };
}

test('normalizeGenre', () => {
  assert.equal(normalizeGenre(undefined), 'Unknown Genre');
  assert.equal(normalizeGenre(['  ']), 'Unknown Genre');
  assert.equal(normalizeGenre(['(17)Rock']), 'Rock');
  assert.equal(normalizeGenre(['jazz', 'Blues']), 'Jazz');
});

test('scan reads tags, groups albums and stores covers', async () => {
  const { musicDir, coverDir, db, scanner } = setup();
  writeMp3(path.join(musicDir, 'A/One/01.mp3'), { title: 'First', artist: 'Band A', album: 'One', genre: 'Rock', track: 1, year: 2001 }, { cover: PNG_1PX });
  writeMp3(path.join(musicDir, 'A/One/02.mp3'), { title: 'Second', artist: 'Band A', album: 'One', genre: 'Rock', track: 2 });
  writeMp3(path.join(musicDir, 'B/Two/x.mp3'), { title: 'Third', artist: 'Band B', album: 'Two', genre: 'Jazz' });
  fs.writeFileSync(path.join(musicDir, 'B/Two/folder.jpg'), 'jpegdata');
  writeMp3(path.join(musicDir, 'Loose File/untagged.mp3'));
  fs.writeFileSync(path.join(musicDir, 'note.txt'), 'not audio');

  const s = await scanner.scan();
  assert.equal(s.added, 4);
  assert.equal(s.errors, 0);

  const albums = db.prepare('SELECT title, artist, year, cover FROM albums ORDER BY title').all();
  assert.deepEqual(albums.map((a) => [a.title, a.artist, a.year]), [
    ['Loose File', 'Unknown Artist', null], ['One', 'Band A', 2001], ['Two', 'Band B', null],
  ]);
  assert.match(albums[1].cover, /\.png$/);
  assert.match(albums[2].cover, /\.jpg$/);
  assert.ok(fs.existsSync(path.join(coverDir, albums[1].cover)));

  const untagged = db.prepare("SELECT title, genre FROM tracks WHERE path LIKE '%untagged%'").get();
  assert.deepEqual({ ...untagged }, { title: 'untagged', genre: 'Loose File' }, 'top-level folder as genre fallback');
});

test('rescan is incremental and removes deleted files', async () => {
  const { musicDir, db, scanner } = setup();
  const a = path.join(musicDir, 'a.mp3');
  const b = path.join(musicDir, 'b.mp3');
  writeMp3(a, { title: 'A', artist: 'X', album: 'Alb' });
  writeMp3(b, { title: 'B', artist: 'Y', album: 'Other' });
  await scanner.scan();

  let s = await scanner.scan();
  assert.equal(s.added + s.updated + s.removed, 0);

  fs.rmSync(b);
  writeMp3(a, { title: 'A new', artist: 'X', album: 'Alb' });
  fs.utimesSync(a, new Date(), new Date(Date.now() + 5000));
  s = await scanner.scan();
  assert.equal(s.updated, 1);
  assert.equal(s.removed, 1);
  assert.equal(db.prepare('SELECT title FROM tracks').get().title, 'A new');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM albums').get().n, 1, 'empty album removed');
});

test('missing music folder gives an empty library', async () => {
  const { db, scanner } = setup();
  const s = await scanner.scan();
  assert.equal(s.scanned, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracks').get().n, 0);
});

test('album artist, genre and track number from tags', async () => {
  const { musicDir, db, scanner } = setup();
  writeMp3(path.join(musicDir, 'c.mp3'), { title: 'T', artist: 'Gast', albumartist: 'Diverse', album: 'Sampler', genre: 'Pop', track: 7 });
  await scanner.scan();
  const row = db.prepare('SELECT t.artist, t.genre, t.track_no, a.artist AS aa FROM tracks t JOIN albums a ON a.id = t.album_id').get();
  assert.deepEqual({ ...row }, { artist: 'Gast', genre: 'Pop', track_no: 7, aa: 'Diverse' });
});

test('old German placeholders are migrated', () => {
  const root = tmpDir();
  const file = path.join(root, 'old.db');
  let db = openDb(file);
  db.exec(`INSERT INTO albums (id, key, title, artist) VALUES (1, 'unbekannter künstler' || char(0) || 'x', 'x', 'Unbekannter Künstler');
    INSERT INTO tracks (path, mtime, size, title, artist, album_id, genre) VALUES ('/a.mp3', 0, 0, 'a', 'Unbekannter Künstler', 1, 'Unbekannt');`);
  db.close();
  db = openDb(file);
  assert.deepEqual({ ...db.prepare('SELECT artist, genre FROM tracks').get() }, { artist: 'Unknown Artist', genre: 'Unknown Genre' });
  assert.equal(db.prepare('SELECT key FROM albums').get().key, 'unknown artist\u001fx');
});

test('genre tag wins over the folder; folder fallback can be turned off', async () => {
  const { musicDir, coverDir, db } = setup();
  writeMp3(path.join(musicDir, 'Jazz/Band/Album/1.mp3'), { title: 'Tagged', genre: 'Swing' });
  writeMp3(path.join(musicDir, 'Jazz/Band/Album/2.mp3'), { title: 'Untagged' });
  writeMp3(path.join(musicDir, 'top.mp3'), { title: 'Top' });
  await new Scanner(db, { musicDir, coverDir }).scan();
  const genres = Object.fromEntries(db.prepare('SELECT title, genre FROM tracks').all().map((r) => [r.title, r.genre]));
  assert.deepEqual(genres, { Tagged: 'Swing', Untagged: 'Jazz', Top: 'Unknown Genre' });

  const db2 = openDb(':memory:');
  await new Scanner(db2, { musicDir, coverDir, folderGenre: false }).scan();
  assert.equal(db2.prepare("SELECT genre FROM tracks WHERE title = 'Untagged'").get().genre, 'Unknown Genre');
});

test('changing the folder-genre setting re-reads unchanged files', async () => {
  const { musicDir, coverDir, db } = setup();
  writeMp3(path.join(musicDir, 'Funk/a.mp3'), { title: 'A' });
  await new Scanner(db, { musicDir, coverDir, folderGenre: false }).scan();
  assert.equal(db.prepare('SELECT genre FROM tracks').get().genre, 'Unknown Genre');
  const s = await new Scanner(db, { musicDir, coverDir }).scan();
  assert.equal(s.updated, 1);
  assert.equal(db.prepare('SELECT genre FROM tracks').get().genre, 'Funk');
  assert.equal((await new Scanner(db, { musicDir, coverDir }).scan()).updated, 0, 'only once');
});

test('file and folder names that are not UTF-8 (Latin-1) are scanned and stay readable', async () => {
  const { musicDir, db, scanner } = setup();
  const dir = Buffer.concat([Buffer.from(musicDir + '/'), Buffer.from('Gr\xf6\xdfe', 'latin1')]);
  fs.mkdirSync(dir, { recursive: true });
  const file = Buffer.concat([dir, Buffer.from('/M\xfcller.mp3', 'latin1')]);
  writeMp3(file, { artist: 'Band' });
  await scanner.scan();
  const row = db.prepare('SELECT path, title, album_id FROM tracks').get();
  assert.ok(isRawPath(row.path), 'stored as raw bytes');
  assert.ok(fsPath(row.path).equals(file), 'the bytes lead back to the file');
  assert.equal(row.title, 'Müller', 'title from the Latin-1 name');
  assert.equal(db.prepare('SELECT title FROM albums WHERE id = ?').get(row.album_id).title, 'Größe');
  const again = await scanner.scan();
  assert.deepEqual([again.added, again.updated, again.errors], [0, 0, 0]);
});

test('an unreadable file is logged once and skipped until it changes', async () => {
  const { musicDir, db } = setup();
  const logs = [];
  const scanner = new Scanner(db, { musicDir, coverDir: path.join(musicDir, '..', 'c'), log: (m) => logs.push(m) });
  fs.mkdirSync(musicDir, { recursive: true });
  const broken = path.join(musicDir, 'broken.flac');
  fs.writeFileSync(broken, 'not really flac');
  let s = await scanner.scan();
  assert.equal(s.errors, 1);
  assert.equal(logs.filter((l) => l.startsWith('Skipping')).length, 1);
  s = await scanner.scan();
  assert.deepEqual([s.errors, s.skipped], [0, 1], 'not read again');
  assert.equal(logs.filter((l) => l.startsWith('Skipping')).length, 1, 'not logged again');
  fs.writeFileSync(broken, 'still not flac, but changed');
  s = await scanner.scan();
  assert.equal(s.errors, 1, 'read again after a change');
  fs.rmSync(broken);
  await scanner.scan();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scan_errors').get().n, 0, 'forgotten once gone');
});

test('tag text read with the wrong charset is repaired', () => {
  assert.equal(clean('MÃ¼ller'), 'Müller');
  assert.equal(clean('GrÃ¶ÃŸe'), 'Größe');
  assert.equal(clean('Müller'), 'Müller', 'correct text stays');
  assert.equal(clean('Â'), 'Â', 'no valid UTF-8 inside: unchanged');
});
