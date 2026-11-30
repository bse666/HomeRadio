import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function frame(id, payload) {
  const h = Buffer.alloc(10);
  h.write(id, 0, 'latin1');
  h.writeUInt32BE(payload.length, 4);
  return Buffer.concat([h, payload]);
}
const text = (id, value) => frame(id, Buffer.concat([Buffer.from([3]), Buffer.from(value, 'utf8')]));

function syncsafe(n) {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

// Smallest valid PNG (1x1)
export const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** Writes a tiny MP3 file (silent MPEG frames) with ID3v2.3 tags. */
export function writeMp3(file, tags = {}, { cover } = {}) {
  const frames = [];
  if (tags.title) frames.push(text('TIT2', tags.title));
  if (tags.artist) frames.push(text('TPE1', tags.artist));
  if (tags.albumartist) frames.push(text('TPE2', tags.albumartist));
  if (tags.album) frames.push(text('TALB', tags.album));
  if (tags.genre) frames.push(text('TCON', tags.genre));
  if (tags.track) frames.push(text('TRCK', String(tags.track)));
  if (tags.year) frames.push(text('TYER', String(tags.year)));
  if (cover) {
    frames.push(frame('APIC', Buffer.concat([
      Buffer.from([0]), Buffer.from('image/png\0', 'latin1'), Buffer.from([3]), Buffer.from('\0'), cover,
    ])));
  }
  const body = Buffer.concat(frames);
  const header = Buffer.concat([Buffer.from('ID3\x03\x00\x00', 'latin1'), syncsafe(body.length)]);
  // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz: 417 bytes per frame
  const mpegFrame = Buffer.alloc(417);
  mpegFrame.set([0xff, 0xfb, 0x90, 0x00]);
  const audio = Buffer.concat(Array(40).fill(mpegFrame));
  if (typeof file === 'string') fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([header, body, audio]));
}

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'homeradio-test-'));
}
