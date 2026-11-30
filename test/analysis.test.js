import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { FrameEnergy, estimateBpm, summarize, SAMPLE_RATE, FRAME, Analyzer, analyzeFile } from '../src/analyzer.js';
import { camelot, keyFit, tempoFit, energyFit, transitionFit } from '../src/transitions.js';
import { AutoQueue, normalizeAutoSettings } from '../src/autoqueue.js';
import { openDb } from '../src/db.js';
import { Scanner } from '../src/scanner.js';
import { writeMp3, tmpDir } from './helpers.js';

/** Float32 PCM: silence, then clicks at `bpm` with a quiet bed, then silence. */
function clickTrack({ bpm = 120, seconds = 30, lead = 2, tail = 3, bed = 0.01 } = {}) {
  const total = Math.round((lead + seconds + tail) * SAMPLE_RATE);
  const buf = Buffer.alloc(total * 4);
  const period = (60 / bpm) * SAMPLE_RATE;
  for (let i = 0; i < total; i++) {
    const tSec = i / SAMPLE_RATE;
    let v = 0;
    if (tSec >= lead && tSec < lead + seconds) {
      const k = (i - lead * SAMPLE_RATE) % period;
      v = (k < 200 ? 0.8 * Math.sin(i) : 0) + bed * Math.sin(i / 3);
    }
    buf.writeFloatLE(v, i * 4);
  }
  return buf;
}

function energyOf(buf) {
  const f = new FrameEnergy();
  for (let i = 0; i < buf.length; i += 4096 + 3) f.push(buf.subarray(i, i + 4096 + 3)); // odd chunk sizes
  return f.finish();
}

test('frame energy handles chunks that split samples', () => {
  const e = energyOf(clickTrack({ seconds: 1, lead: 0, tail: 0 }));
  assert.equal(e.length, Math.ceil(SAMPLE_RATE / FRAME));
});

test('tempo is found, including fast and slow tracks', () => {
  for (const bpm of [90, 120, 128, 150]) {
    const got = estimateBpm(energyOf(clickTrack({ bpm })).subarray(Math.round(2 * SAMPLE_RATE / FRAME)));
    assert.ok(Math.abs(got - bpm) / bpm < 0.03, `${bpm} → ${got}`);
  }
});

test('silence at the edges, intro and outro energy', () => {
  const r = summarize(energyOf(clickTrack({ lead: 2, seconds: 30, tail: 3 })));
  assert.ok(Math.abs(r.startSec - 2) < 0.1, `start ${r.startSec}`);
  assert.ok(Math.abs(r.endSec - 32) < 0.2, `end ${r.endSec}`);
  assert.ok(r.introDb > -40 && r.outroDb > -40);
  const silent = summarize(new Float64Array(500));
  assert.equal(silent.bpm, null);
});

test('camelot keys and fits', () => {
  assert.deepEqual(camelot('Am'), { n: 8, l: 'A' });
  assert.deepEqual(camelot('A minor'), { n: 8, l: 'A' });
  assert.deepEqual(camelot('C'), { n: 8, l: 'B' });
  assert.deepEqual(camelot('8A'), { n: 8, l: 'A' });
  assert.deepEqual(camelot('F#m'), { n: 11, l: 'A' });
  assert.equal(camelot('nonsense'), null);
  assert.equal(keyFit('Am', 'C'), 1, 'relative major');
  assert.equal(keyFit('8A', '9A'), 0.8);
  assert.equal(keyFit('12A', '1A'), 0.8, 'wheel wraps around');
  assert.ok(keyFit('8A', '3B') < 0.2);
  assert.equal(tempoFit(120, 120), 1);
  assert.equal(tempoFit(120, 60), 1, 'half time');
  assert.ok(tempoFit(120, 126) > 0.5 && tempoFit(120, 140) === 0);
  assert.equal(energyFit(-20, -20), 1);
  assert.equal(transitionFit({}, {}), null);
  assert.ok(transitionFit({ bpm: 120, key: 'Am', outroDb: -18 }, { bpm: 121, key: 'C', introDb: -19 }) > 0.9);
});

test('the auto queue prefers the track that follows smoothly', () => {
  const db = openDb(':memory:');
  db.exec(`INSERT INTO albums (id, key, title, artist) VALUES (1, 'a', 'A', 'A'), (2, 'b', 'B', 'B'), (3, 'c', 'C', 'C');`);
  const ins = db.prepare(`INSERT INTO tracks (id, path, mtime, size, title, artist, album_id, genre, tag_bpm, tag_key)
    VALUES (?, ?, 0, 0, ?, ?, ?, 'House', ?, ?)`);
  ins.run(1, '/1', 'Seed', 'A', 1, 124, '8A');
  ins.run(2, '/2', 'Clash', 'B', 2, 92, '3B');
  ins.run(3, '/3', 'Smooth', 'C', 3, 125, '9A');
  const auto = new AutoQueue(db);
  for (let i = 0; i < 10; i++) {
    const [pick] = auto.suggest(normalizeAutoSettings({ tracksToAdd: 1, artistGap: 0 }), 1, [1]);
    assert.equal(pick, 3);
  }
  // with transitions off both are equally similar, so both show up
  const seen = new Set();
  for (let i = 0; i < 40; i++) seen.add(auto.suggest(normalizeAutoSettings({ tracksToAdd: 1, artistGap: 0, transitions: 'off' }), 1, [1])[0]);
  assert.deepEqual([...seen].sort(), [2, 3]);
});

test('scanner keeps BPM and key tags; analyzer stores results and skips unchanged files', async () => {
  const root = tmpDir();
  const musicDir = path.join(root, 'music');
  writeMp3(path.join(musicDir, 'a.mp3'), { title: 'A' });
  const db = openDb(':memory:');
  await new Scanner(db, { musicDir, coverDir: path.join(root, 'covers') }).scan();
  let calls = 0;
  const analyzer = new Analyzer(db, { analyze: async () => { calls++; return { duration: 1, startSec: 0, endSec: 1, loudnessDb: -20, introDb: -21, outroDb: -19, bpm: 100 }; } });
  let s = await analyzer.run();
  assert.equal(calls, 1);
  assert.deepEqual([s.done, s.total, s.running], [1, 1, false]);
  assert.equal(db.prepare('SELECT bpm FROM analysis').get().bpm, 100);
  await analyzer.run();
  assert.equal(calls, 1, 'nothing to do the second time');

  // throttled: after a file that took 800 ms it rests as long (load 0.5), so it is busy at most half the time
  writeMp3(path.join(musicDir, 'b.mp3'), { title: 'B' });
  await new Scanner(db, { musicDir, coverDir: path.join(root, 'covers') }).scan();
  let clock = 0;
  const rests = [];
  const slow = new Analyzer(db, {
    load: 0.5, now: () => clock, sleep: async (ms) => { rests.push(ms); clock += ms; },
    analyze: async () => { clock += 800; return { duration: 1, startSec: 0, endSec: 1, loudnessDb: -20, introDb: -21, outroDb: -19, bpm: 90 }; },
  });
  await slow.run();
  assert.deepEqual(rests, [800]);

  const failing = new Analyzer(openDb(':memory:'), { analyze: async () => { throw new Error('broken'); } });
  s = await failing.run();
  assert.equal(s.errors, 0, 'empty library');
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('real file through ffmpeg', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'beat.wav');
  // 120 BPM: a 30 ms tone every 0.5 s, with 1 s of silence before and after
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    "aevalsrc='if(between(t,1,21)*lt(mod(t-1,0.5),0.03),0.8*sin(2*PI*880*t),0)':d=22:s=22050", file]);
  assert.equal(r.status, 0, String(r.stderr));
  const a = await analyzeFile(file);
  assert.ok(Math.abs(a.bpm - 120) < 4, `bpm ${a.bpm}`);
  assert.ok(Math.abs(a.startSec - 1) < 0.1, `start ${a.startSec}`);
  assert.ok(Math.abs(a.endSec - 20.5) < 0.6, `end ${a.endSec}`);
});
