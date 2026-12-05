import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { PlayQueue } from '../src/queue.js';
import { AutoQueue, normalizeAutoSettings } from '../src/autoqueue.js';

/** In-memory library: artist -> { genre, year, albumArtist?, tracks } */
function library(spec) {
  const db = openDb(':memory:');
  const insAlbum = db.prepare('INSERT INTO albums (key, title, artist, year) VALUES (?, ?, ?, ?)');
  const insTrack = db.prepare(`INSERT INTO tracks (path, mtime, size, title, artist, album_id, genre, year, track_no)
    VALUES (?, 0, 0, ?, ?, ?, ?, ?, ?)`);
  const ids = {};
  for (const [artist, { genre, year = null, tracks = 3, albumArtist = artist, album = `${artist} LP` }] of Object.entries(spec)) {
    const albumId = Number(insAlbum.run(`${albumArtist}/${album}`, album, albumArtist, year).lastInsertRowid);
    ids[artist] = [];
    for (let i = 1; i <= tracks; i++) {
      ids[artist].push(Number(insTrack.run(`/m/${artist}/${i}.mp3`, `${artist} ${i}`, artist, albumId, genre, year, i).lastInsertRowid));
    }
  }
  return { db, ids };
}

const titles = (items) => items.map((i) => i.track.title);
let seq = 0;
const seeded = () => () => ((seq = (seq * 9301 + 49297) % 233280) / 233280);

test('auto settings are clamped and defaulted', () => {
  const s = normalizeAutoSettings({ mode: 'weird', queueLength: 999, tracksToAdd: -3, genres: ['Rock', ''] });
  assert.equal(s.mode, 'track');
  assert.equal(s.queueLength, 20);
  assert.equal(s.tracksToAdd, 1);
  assert.deepEqual(s.genres, ['Rock']);
});

test('track mode prefers the seed genre, other artists and skips history', () => {
  const { db, ids } = library({
    Seed: { genre: 'Jazz', year: 1960 },
    Cool: { genre: 'Jazz', year: 1962 },
    Hot: { genre: 'Jazz', year: 1990 },
    Loud: { genre: 'Metal', year: 1961 },
  });
  const auto = new AutoQueue(db, { random: seeded() });
  const s = normalizeAutoSettings({ mode: 'track', tracksToAdd: 2, artistGap: 1 });
  const picks = auto.suggest(s, ids.Seed[0], [ids.Seed[0]]);
  const artists = picks.map((id) => db.prepare('SELECT artist FROM tracks WHERE id = ?').get(id).artist);
  assert.deepEqual(artists, ['Cool', 'Hot'], 'same genre first, same decade ranks higher, one per artist');

  db.prepare('INSERT INTO history (track_id, played_at) VALUES (?, ?)').run(ids.Cool[0], Date.now());
  db.prepare('INSERT INTO history (track_id, played_at) VALUES (?, ?)').run(ids.Cool[1], Date.now());
  db.prepare('INSERT INTO history (track_id, played_at) VALUES (?, ?)').run(ids.Cool[2], Date.now());
  const again = auto.suggest(s, ids.Seed[0], [ids.Seed[0]]);
  assert.ok(!again.some((id) => ids.Cool.includes(id)), 'recently played tracks are blocked');
});

test('genre filter, blocked artists and genre mode', () => {
  const { db, ids } = library({ A: { genre: 'Rock' }, B: { genre: 'Pop' }, C: { genre: 'Rock' } });
  const auto = new AutoQueue(db, { random: seeded() });
  const only = auto.suggest(normalizeAutoSettings({ genres: ['pop'], tracksToAdd: 5, artistGap: 0 }), ids.A[0], []);
  assert.ok(only.length && only.every((id) => ids.B.includes(id)));
  const blocked = auto.suggest(normalizeAutoSettings({ blockedArtists: ['C'], tracksToAdd: 9, artistGap: 0 }), ids.A[0], []);
  assert.ok(!blocked.some((id) => ids.C.includes(id)));
  const genre = auto.suggest(normalizeAutoSettings({ mode: 'genre', tracksToAdd: 9, artistGap: 0 }), ids.A[0], [ids.A[0]]);
  assert.ok(genre.every((id) => [...ids.A, ...ids.C].includes(id)));
});

test('album mode adds a whole album and skips compilations', () => {
  const { db, ids } = library({
    Seed: { genre: 'Rock', tracks: 1 },
    Mix: { genre: 'Rock', albumArtist: 'Various Artists', album: 'Hits' },
    Band: { genre: 'Rock', tracks: 4 },
  });
  const auto = new AutoQueue(db, { random: seeded() });
  const picks = auto.suggest(normalizeAutoSettings({ mode: 'album' }), ids.Seed[0], [ids.Seed[0]]);
  assert.deepEqual(picks, ids.Band);
});

test('off mode suggests nothing', () => {
  const { db, ids } = library({ A: { genre: 'Rock' } });
  assert.deepEqual(new AutoQueue(db).suggest(normalizeAutoSettings({ mode: 'off' }), ids.A[0], []), []);
});

test('play now, add next/end, move, remove, jump and history', () => {
  const { db, ids } = library({ A: { genre: 'Rock', tracks: 5 } });
  const q = new PlayQueue(db);
  q.setAuto({ mode: 'off' });
  let changes = 0;
  q.on('change', () => changes++);

  q.playNow(ids.A.slice(0, 3));
  let s = q.snapshot();
  assert.equal(s.current.track.title, 'A 1');
  assert.deepEqual(titles(s.upcoming), ['A 2', 'A 3']);

  q.add([ids.A[4]], { where: 'next' });
  q.add([ids.A[3]]);
  assert.deepEqual(titles(q.snapshot().upcoming), ['A 5', 'A 2', 'A 3', 'A 4']);

  const a3 = q.snapshot().upcoming[2].id;
  q.move(a3, 0);
  assert.deepEqual(titles(q.snapshot().upcoming), ['A 3', 'A 5', 'A 2', 'A 4']);
  q.remove(q.snapshot().upcoming[1].id);
  assert.deepEqual(titles(q.snapshot().upcoming), ['A 3', 'A 2', 'A 4']);

  q.jump(q.snapshot().upcoming[1].id);
  s = q.snapshot();
  assert.equal(s.current.track.title, 'A 2');
  assert.deepEqual(titles(s.upcoming), ['A 3', 'A 4']);
  assert.deepEqual(titles(s.history), ['A 1']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM history').get().n, 2);
  assert.ok(changes >= 6);
});

test('next only advances when the caller is on the current item; prev goes back', () => {
  const { db, ids } = library({ A: { genre: 'Rock', tracks: 3 } });
  const q = new PlayQueue(db);
  q.setAuto({ mode: 'off' });
  q.playNow(ids.A);
  const first = q.snapshot().current.id;
  assert.equal(q.next(first), true);
  assert.equal(q.next(first), false, 'second device with a stale id does not skip again');
  assert.equal(q.snapshot().current.track.title, 'A 2');
  assert.equal(q.prev(), true);
  assert.equal(q.snapshot().current.track.title, 'A 1');
  assert.deepEqual(titles(q.snapshot().upcoming), ['A 2', 'A 3']);
  q.next(); q.next(); q.next();
  assert.equal(q.snapshot().current, null, 'queue ran out');
});

test('auto queue refills when the queue runs low and settings persist', () => {
  const { db, ids } = library({ A: { genre: 'Rock' }, B: { genre: 'Rock' }, C: { genre: 'Rock' } });
  const q = new PlayQueue(db, { random: seeded() });
  q.setAuto({ mode: 'track', queueLength: 2, tracksToAdd: 2 });
  q.playNow([ids.A[0]]);
  let s = q.snapshot();
  assert.equal(s.upcoming.length, 2);
  assert.ok(s.upcoming.every((i) => i.source === 'auto'));
  q.next();
  assert.ok(q.snapshot().upcoming.length >= 2);
  assert.equal(new PlayQueue(db).autoSettings.tracksToAdd, 2, 'stored in the database');
});

test('party wishes: approval, limits, ordering before auto items', () => {
  const { db, ids } = library({ A: { genre: 'Rock', tracks: 6 }, B: { genre: 'Rock' } });
  const q = new PlayQueue(db, { random: seeded() });
  assert.throws(() => q.wish(ids.A[1], 'Ann'), /Party mode is off/);
  q.setParty({ enabled: true, approval: true, maxWishesPerGuest: 1 });
  q.setAuto({ mode: 'track', queueLength: 2, tracksToAdd: 2 });
  q.playNow([ids.A[0], ids.A[1]]);

  const w = q.wish(ids.A[2], 'Ann');
  assert.deepEqual(titles(q.snapshot().pending), ['A 3']);
  assert.throws(() => q.wish(ids.A[3], 'Ann'), /Too many/);
  assert.throws(() => q.wish(ids.A[1], 'Bob'), /Already/);

  q.approve(w);
  const s = q.snapshot();
  assert.equal(s.pending.length, 0);
  const wishIndex = s.upcoming.findIndex((i) => i.source === 'wish');
  const firstAuto = s.upcoming.findIndex((i) => i.source === 'auto');
  assert.equal(s.upcoming[wishIndex].requestedBy, 'Ann');
  assert.ok(firstAuto < 0 || wishIndex < firstAuto, 'wish comes before auto suggestions');

  const r = q.wish(ids.A[4], 'Bob');
  q.reject(r);
  assert.equal(q.snapshot().pending.length, 0);

  q.setParty({ approval: false });
  q.wish(ids.A[5], 'Cid');
  assert.ok(q.snapshot().upcoming.some((i) => i.requestedBy === 'Cid'));
});

test('snapshot carries the audible range from a current analysis only', () => {
  const { db, ids } = library({ A: { genre: 'Pop', tracks: 3 } });
  const save = db.prepare(`INSERT INTO analysis (track_id, version, mtime, start_sec, end_sec, bpm, error) VALUES (?, 1, ?, ?, ?, ?, ?)`);
  save.run(ids.A[0], 0, 1.5, 180.2, 124, null);
  save.run(ids.A[1], 99, 2, 100, 90, null); // stale: file changed since
  save.run(ids.A[2], 0, null, null, null, 'broken');
  const q = new PlayQueue(db, { auto: new AutoQueue(db) });
  q.setAuto({ mode: 'off' });
  q.playNow(ids.A, 0);
  const s = q.snapshot();
  assert.deepEqual([s.current.track.startSec, s.current.track.endSec], [1.5, 180.2]);
  assert.deepEqual(s.upcoming.map((i) => [i.track.startSec, i.track.endSec]), [[0, 0], [0, 0]]);
  assert.equal(s.current.track.bpm, 124);
  assert.deepEqual(s.upcoming.map((i) => i.track.bpm), [null, null]);
});
