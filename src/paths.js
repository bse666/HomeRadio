// File names that are not valid UTF-8 (typically Latin-1 from old Windows or Samba copies) cannot be
// opened through a JavaScript string. Such paths are stored as "raw:" + the bytes in base64 and turned
// back into a Buffer for fs calls; ffmpeg reads them through a pipe.
import fs from 'node:fs';

const RAW = 'raw:';

/** The stored form of a path given as bytes: plain text when it is valid UTF-8. */
export function storePath(bytes) {
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : RAW + bytes.toString('base64');
}

export const isRawPath = (p) => typeof p === 'string' && p.startsWith(RAW);

/** What fs functions need: the string, or the original bytes of a raw path. */
export const fsPath = (p) => (isRawPath(p) ? Buffer.from(p.slice(RAW.length), 'base64') : p);

/** Readable form for logs and titles; raw bytes are shown as Latin-1. */
export const shownPath = (p) => (isRawPath(p) ? fsPath(p).toString('latin1') : p);

/** ffmpeg input for a stored path: the path itself, or "pipe:0" plus a stream to feed it. */
export function ffmpegInput(p) {
  return isRawPath(p) ? { arg: 'pipe:0', stream: () => fs.createReadStream(fsPath(p)) } : { arg: p, stream: null };
}
