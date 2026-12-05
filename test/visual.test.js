import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashString, rgbToHsl, hslToRgb, contrast, extractColors, paletteFromColors, paletteFromSeed, coverGradient,
  splitStreamTitle, wrapText, fitText, logBands, simulatedBands, simulatedWave,
} from '../public/visual-core.js';

const WHITE = [255, 255, 255];

/** RGBA pixels: [colour, count] pairs. */
function pixels(...parts) {
  const out = [];
  for (const [[r, g, b], n, a = 255] of parts) for (let i = 0; i < n; i++) out.push(r, g, b, a);
  return Uint8ClampedArray.from(out);
}

test('hash is stable and spreads similar names', () => {
  assert.equal(hashString('Radio Bob'), hashString('Radio Bob'));
  assert.notEqual(hashString('Radio Bob'), hashString('Radio Bob!'));
  assert.equal(typeof hashString(undefined), 'number');
});

test('rgb and hsl convert back and forth', () => {
  for (const c of [[255, 0, 0], [12, 200, 90], [128, 128, 128], [250, 240, 10]]) {
    const back = hslToRgb(rgbToHsl(c));
    c.forEach((v, i) => assert.ok(Math.abs(v - back[i]) <= 1, `${c} → ${back}`));
  }
});

test('extractColors prefers a vivid colour over a large grey area and merges near colours', () => {
  const data = pixels([[128, 128, 128], 900], [[230, 40, 40], 200], [[225, 45, 38], 100], [[20, 60, 200], 150], [[0, 0, 0], 50, 0]);
  const colors = extractColors(data, 4);
  const hues = colors.map((c) => rgbToHsl(c));
  assert.ok(hues[0][0] < 15 || hues[0][0] > 345, `red first, got ${colors[0]}`);
  assert.equal(colors.filter((c) => { const [h, s] = rgbToHsl(c); return s > 0.5 && (h < 15 || h > 345); }).length, 1, 'reds merged');
  assert.ok(colors.some((c) => { const [h] = rgbToHsl(c); return h > 200 && h < 240; }), 'blue kept');
  assert.deepEqual(extractColors(pixels([[1, 2, 3], 10, 0])), [], 'transparent image');
});

test('palette keeps light text readable and accents bright on the dark background', () => {
  for (const colors of [[[230, 40, 40], [20, 60, 200]], [[128, 128, 128]], [[250, 250, 250], [5, 5, 5]], [], [[255, 230, 0]]]) {
    const p = paletteFromColors(colors);
    assert.ok(contrast(WHITE, p.bg) >= 7, `white on bg ${p.bg}`);
    assert.ok(contrast(WHITE, p.bg2) >= 7, `white on bg2 ${p.bg2}`);
    assert.equal(p.accents.length, 3);
    for (const a of p.accents) assert.ok(contrast(a, p.bg) >= 4.5, `accent ${a} on ${p.bg}`);
  }
  const seeded = paletteFromSeed('SWR3');
  assert.deepEqual(seeded, paletteFromSeed('SWR3'), 'same station, same colours');
  assert.notDeepEqual(seeded, paletteFromSeed('Deutschlandfunk'));
});

test('generated cover gradients are dark enough for white text', () => {
  for (const seed of ['radio:SWR3', 'album:Help!:The Beatles', 'x', '', 'radio:1LIVE', 'album:Blue:Joni Mitchell', ...Array.from({ length: 200 }, (_, i) => `seed${i}`)]) {
    const g = coverGradient(seed);
    assert.ok(contrast(WHITE, g.from) >= 4.5, `${seed} from ${g.from}`);
    assert.ok(contrast(WHITE, g.to) >= 4.5, `${seed} to ${g.to}`);
  }
});

test('stream titles split into artist and title', () => {
  assert.deepEqual(splitStreamTitle('Daft Punk - One More Time'), { artist: 'Daft Punk', title: 'One More Time' });
  assert.deepEqual(splitStreamTitle('AC/DC – T.N.T.'), { artist: 'AC/DC', title: 'T.N.T.' });
  assert.equal(splitStreamTitle('Nachrichten'), null);
  assert.equal(splitStreamTitle(null), null);
});

// monospace stand-in for canvas measureText: 0.6 × size per character
const mono = (s, size) => s.length * size * 0.6;

test('wrapText fills lines and refuses what does not fit', () => {
  const m = (s) => mono(s, 10); // 6 px per char
  assert.deepEqual(wrapText('one two three four', m, 60, 3), ['one two', 'three four']);
  assert.equal(wrapText('one two three four', m, 60, 1), null);
  assert.equal(wrapText('supercalifragilistic', m, 60, 3), null, 'word wider than the line');
  assert.deepEqual(wrapText('  ', m, 60, 3), []);
});

test('fitText picks the biggest size and cuts with an ellipsis as a last resort', () => {
  const short = fitText('Help!', mono, 528, { maxLines: 4, max: 96, min: 34 });
  assert.equal(short.size, 96);
  assert.deepEqual(short.lines, ['Help!']);
  const long = fitText('The Rise and Fall of Ziggy Stardust and the Spiders from Mars', mono, 528, { maxLines: 4, max: 96, min: 34 });
  assert.ok(long.size < 96 && long.size >= 34);
  assert.ok(long.lines.length <= 4);
  for (const l of long.lines) assert.ok(mono(l, long.size) <= 528);
  const huge = fitText(Array(60).fill('word').join(' '), mono, 300, { maxLines: 2, max: 40, min: 20 });
  assert.equal(huge.size, 20);
  assert.equal(huge.lines.length, 2);
  assert.ok(huge.lines[1].endsWith('…'));
  for (const l of huge.lines) assert.ok(mono(l, 20) <= 300, l);
  const oneWord = fitText('Donaudampfschifffahrtsgesellschaftskapitän', mono, 200, { maxLines: 1, max: 30, min: 20 });
  assert.ok(mono(oneWord.lines[0], 20) <= 200 && oneWord.lines[0].endsWith('…'));
});

test('logBands maps FFT bins into 0..1 bands with bass on the left', () => {
  const freq = new Uint8Array(1024);
  for (let i = 0; i < 8; i++) freq[i] = 255; // strong bass below ~170 Hz
  const bands = logBands(freq, 32, 44100);
  assert.equal(bands.length, 32);
  assert.ok(bands[2] > 0.8);
  assert.equal(bands[31], 0);
  for (const v of bands) assert.ok(v >= 0 && v <= 1);
});

test('simulated levels stay in range, follow the beat and fall silent without energy', () => {
  const a = simulatedBands(10, 48, { bpm: 120, seed: 5 });
  assert.deepEqual(a, simulatedBands(10, 48, { bpm: 120, seed: 5 }), 'deterministic');
  for (const v of a) assert.ok(v >= 0 && v <= 1);
  const onBeat = simulatedBands(10, 48, { bpm: 120 })[0];
  const offBeat = simulatedBands(10.4, 48, { bpm: 120 })[0];
  assert.ok(onBeat > offBeat, 'kick on the beat');
  assert.ok(simulatedBands(3, 48, { energy: 0 }).every((v) => v === 0));
  const w = simulatedWave(2, 128, { bpm: 90 });
  assert.equal(w.length, 128);
  for (const v of w) assert.ok(v >= -1 && v <= 1);
  assert.ok(simulatedWave(2, 128, { energy: 0 }).every((v) => v === 0));
});
