// Two real browsers on one channel must sound the same: measures the decoded audio, not what the page says.
// Needs ffmpeg and Playwright (npx playwright install chromium); not part of `npm test`. Run: node test/browser/channel-sync.mjs
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { openDb } from '../../src/db.js';
import { Scanner } from '../../src/scanner.js';
import { createServer } from '../../src/server.js';
import { MediaCache } from '../../src/media-cache.js';
import { tmpDir } from '../helpers.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const LIMIT_MS = 50;
const MAX_SPEED_CHANGES = 8; // in about a minute with a skip and a track change
const MAX_SEEKS = 2;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const root = tmpDir();
const music = path.join(root, 'music');
execFileSync('mkdir', ['-p', music]);
// variable bitrate without a seek table, the worst case: loud noise, then quiet; a click every second
for (let i = 1; i <= 4; i++) {
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    `aevalsrc='if(lt(mod(t,1),0.01),0.9*sin(2*PI*1000*t),0)+0.4*(random(0)-0.5)*lt(t,15)':s=44100:d=${32 + i}`,
    '-q:a', '2', '-write_xing', '0', '-metadata', `title=T${i}`, '-metadata', `artist=A${i}`, '-metadata', 'genre=Test', path.join(music, `${i}.mp3`)]);
}
const db = openDb(':memory:');
const scanner = new Scanner(db, { musicDir: music, coverDir: path.join(root, 'covers') });
await scanner.scan();
const media = new MediaCache(db, { dir: path.join(root, 'cache'), log: console.log });
const server = createServer({ db, scanner, coverDir: path.join(root, 'covers'), media });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const channel = await (await fetch(`${base}/api/channels`, { method: 'POST', body: JSON.stringify({ name: 'Test', config: { genres: ['Test'] } }) })).json();

/** Records when clicks leave the page, in server time. */
const record = async () => {
  const src = `registerProcessor('clicks', class extends AudioWorkletProcessor {
    constructor() { super(); this.last = -1; }
    process([input], [output]) {
      const x = input[0];
      if (!x) return true;
      output.forEach((c, k) => c.set(input[k] || x));
      for (let i = 0; i < x.length; i++) {
        const t = currentTime + i / sampleRate;
        if (Math.abs(x[i]) > 0.6 && t - this.last > 0.4) { this.last = t; this.port.postMessage(t); break; }
      }
      return true;
    }
  })`;
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  window.clicks = [];
  for (const id of ['channel-audio', 'channel-audio2']) {
    const node = new AudioWorkletNode(ctx, 'clicks');
    node.port.onmessage = (e) => { const ts = ctx.getOutputTimestamp(); window.clicks.push(performance.timeOrigin + ts.performanceTime + (e.data - ts.contextTime) * 1000); };
    ctx.createMediaElementSource(document.getElementById(id)).connect(node).connect(ctx.destination);
  }
};

/** Counts what can be heard as stutter: speed changes and jumps. noise (s) makes the reported position jitter, as on phones. */
const watch = (noise) => {
  window.speedChanges = [];
  window.seeks = [];
  const proto = HTMLMediaElement.prototype;
  const rate = Object.getOwnPropertyDescriptor(proto, 'playbackRate');
  const time = Object.getOwnPropertyDescriptor(proto, 'currentTime');
  Object.defineProperty(proto, 'playbackRate', { ...rate, set(v) { if (v !== rate.get.call(this)) window.speedChanges.push(Date.now()); rate.set.call(this, v); } });
  Object.defineProperty(proto, 'currentTime', {
    ...time,
    get() { return time.get.call(this) + (Math.random() - 0.5) * 2 * noise; },
    set(v) { if (!this.paused) window.seeks.push(Date.now()); time.set.call(this, v); },
  });
};

const browsers = [];
async function device(latency, noise = 0) {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  browsers.push(browser);
  const page = await browser.newPage();
  page.on('pageerror', (e) => { console.error(e); process.exitCode = 1; });
  await page.addInitScript(watch, noise);
  await page.goto(`${base}/#/channels`);
  if (latency) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: 2e6, uploadThroughput: 2e6 });
  }
  await page.evaluate(record);
  await page.click(`[data-tune="${channel.id}"]`);
  return page;
}

function compare(label, a, b, from, to) {
  const inside = (list) => list.filter((t) => t >= from && t < to);
  const diffs = inside(a).map((t) => b.reduce((best, x) => (Math.abs(x - t) < Math.abs(best) ? x - t : best), Infinity)).sort((x, y) => Math.abs(x) - Math.abs(y));
  const worst = Math.abs(diffs[Math.floor(diffs.length * 0.9)] ?? Infinity); // a click right at a change may be missing on one side
  const ok = diffs.length >= 5 && worst <= LIMIT_MS;
  console.log(`${ok ? 'ok    ' : 'FAILED'} ${label}: ${diffs.length} clicks, median ${Math.abs(diffs[diffs.length >> 1] ?? NaN).toFixed(1)} ms, 90 % within ${worst.toFixed(1)} ms`);
  if (process.env.VERBOSE) console.log(inside(a).map((t) => Math.round(b.reduce((best, x) => (Math.abs(x - t) < Math.abs(best) ? x - t : best), Infinity))).join(" "));
  if (!ok) process.exitCode = 1;
}

const one = await device(0);
await wait(4000);
const two = await device(Number(process.env.LATENCY ?? 10), 0.015); // tunes in later and over a slower network
await wait(5000);
const marks = [Date.now()];
await wait(12_000);
marks.push(Date.now());
await two.click('#btn-next'); // a skip on one device moves both
await wait(6000);
marks.push(Date.now());
await wait(38_000); // includes a normal track change
marks.push(Date.now());
await two.click('#btn-play'); // pause and come back: rejoins live
await wait(3000);
await two.click('#btn-play');
await wait(5000);
marks.push(Date.now());
await wait(10_000);
marks.push(Date.now());
const [a, b] = await Promise.all([one, two].map((p) => p.evaluate(() => window.clicks)));
compare('after tuning in later', a, b, marks[0], marks[1]);
compare('after a skip and a track change', a, b, marks[2], marks[3]);
compare('after pausing one device', a, b, marks[4], marks[5]);
for (const [name, page] of [['first', one], ['second', two]]) {
  const { speedChanges, seeks } = await page.evaluate(() => ({ speedChanges: window.speedChanges, seeks: window.seeks }));
  const count = (list) => list.filter((t) => t >= marks[0] && t < marks[3]).length;
  const ok = count(speedChanges) <= MAX_SPEED_CHANGES && count(seeks) <= MAX_SEEKS;
  console.log(`${ok ? 'ok    ' : 'FAILED'} smooth on the ${name} device: ${count(speedChanges)} speed changes, ${count(seeks)} jumps in ${Math.round((marks[3] - marks[0]) / 1000)} s`);
  if (!ok) process.exitCode = 1;
}
console.log('page says:', await two.textContent('#channel-sync'));
await Promise.all(browsers.map((x) => x.close()));
server.closeAllConnections();
server.close();
