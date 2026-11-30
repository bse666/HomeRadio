import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { LibrarySearch, distance, normalize, wordScore } from '../src/search.js';

function library() {
  const db = openDb(':memory:');
  const album = (title, artist) => Number(db.prepare('INSERT INTO albums (key, title, artist) VALUES (?, ?, ?)').run(`${artist}|${title}`, title, artist).lastInsertRowid);
  let n = 0;
  const track = (title, artist, albumId) => Number(db.prepare(`INSERT INTO tracks (path, mtime, size, title, artist, album_id, duration, genre)
    VALUES (?, 0, 0, ?, ?, ?, 200, 'Pop')`).run(`/m/${n++}.mp3`, title, artist, albumId).lastInsertRowid);
  const abbey = album('Abbey Road', 'The Beatles');
  const ids = {
    something: track('Something', 'The Beatles', abbey),
    comeTogether: track('Come Together', 'The Beatles', abbey),
    muede: track('Müde bin ich', 'Herbert Grönemeyer', album('Mensch', 'Herbert Grönemeyer')),
    strasse: track('Straße', 'Die Ärzte', album('Jazz ist anders', 'Die Ärzte')),
    together: track('Together Again', 'Buck Owens', album('Best Of', 'Buck Owens')),
  };
  return { db, ids, search: new LibrarySearch(db) };
}

test('normalize: case, accents and German spellings do not matter', () => {
  assert.equal(normalize('Grönemeyer'), normalize('GROENEMEYER'));
  assert.equal(normalize('Straße'), normalize('strasse'));
  assert.equal(normalize('Beyoncé – Halo!'), 'beyonce halo');
});

test('distance and word scores', () => {
  assert.equal(distance('beatles', 'beatles'), 0);
  assert.equal(distance('baetles', 'beatles'), 1, 'swapped letters count once');
  assert.equal(distance('bxxxxs', 'beatles', 1), 2, 'stops early above the limit');
  assert.equal(wordScore('beat', 'beatles'), 0.9);
  assert.equal(wordScore('atle', 'beatles'), 0.7);
  assert.ok(wordScore('beatels', 'beatles') > 0);
  assert.equal(wordScore('abc', 'abd'), 0, 'short words need to be exact');
});

test('typos, any word order, partial words, umlauts', () => {
  const { ids, search } = library();
  assert.deepEqual(search.search('beatels').artists, ['The Beatles']);
  assert.equal(search.search('somthing').tracks[0], ids.something);
  assert.equal(search.search('together beatles').tracks[0], ids.comeTogether, 'artist and title words in any order');
  assert.equal(search.search('beatles together').tracks[0], ids.comeTogether);
  assert.deepEqual(search.search('togeth').tracks.sort(), [ids.comeTogether, ids.together].sort());
  assert.equal(search.search('muede groenemeyer').tracks[0], ids.muede);
  assert.equal(search.search('strase arzte').tracks[0], ids.strasse);
  assert.deepEqual(search.search('abby road').albums.length, 1);
  assert.deepEqual(search.search('xyzzy').tracks, []);
});

test('the index follows library changes', () => {
  const { db } = library();
  let clock = 0;
  const search = new LibrarySearch(db, { now: () => clock });
  assert.deepEqual(search.search('yesterday').tracks, []);
  const album = Number(db.prepare("INSERT INTO albums (key, title, artist) VALUES ('h', 'Help!', 'The Beatles')").run().lastInsertRowid);
  db.prepare(`INSERT INTO tracks (path, mtime, size, title, artist, album_id, duration, genre) VALUES ('/m/y.mp3', 1, 0, 'Yesterday', 'The Beatles', ?, 120, 'Pop')`).run(album);
  clock += 6_000; // checked again after a few seconds: the library changed, the index is rebuilt
  assert.equal(search.search('yesturday').tracks.length, 1);
});

test('matchScore for plain lists such as the genre filter', async () => {
  const { matchScore } = await import('../public/fuzzy.js');
  assert.ok(matchScore('elektro', 'Electronic') > 0, 'one typo in a prefix');
  assert.ok(matchScore('hip', 'Hip-Hop') > matchScore('hip', 'Trip Hop'));
  assert.equal(matchScore('jazz', 'Rock'), 0);
  assert.equal(matchScore('', 'Rock'), 1, 'an empty filter keeps everything');
});
