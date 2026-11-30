// The running version: baked into the image at build time (HOMERADIO_VERSION, e.g. "0.5.0" for the
// git tag v0.5.0 or "main-1a2b3c4" for a main build), otherwise the version from package.json.
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export function appVersion(env = process.env) {
  const baked = String(env.HOMERADIO_VERSION ?? '').trim().replace(/^v(?=\d)/, '');
  return baked || pkg.version;
}

export const PACKAGE_VERSION = pkg.version;
