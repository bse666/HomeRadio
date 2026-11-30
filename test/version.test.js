import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appVersion, PACKAGE_VERSION } from '../src/version.js';

test('version comes from the image build, else package.json', () => {
  assert.match(PACKAGE_VERSION, /^\d+\.\d+\.\d+/);
  assert.equal(appVersion({}), PACKAGE_VERSION);
  assert.equal(appVersion({ HOMERADIO_VERSION: '' }), PACKAGE_VERSION);
  assert.equal(appVersion({ HOMERADIO_VERSION: 'v1.2.3' }), '1.2.3');
  assert.equal(appVersion({ HOMERADIO_VERSION: 'main-1a2b3c4' }), 'main-1a2b3c4');
});
