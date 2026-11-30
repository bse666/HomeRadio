import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AddressBook, normalizeBaseUrl, isLoopback } from '../src/address.js';
import { loadConfig } from '../src/config.js';
import { tmpDir } from './helpers.js';

test('default port 8420 and HOMERADIO_ variables', () => {
  assert.equal(loadConfig({}).port, 8420);
  assert.equal(loadConfig({}).folderGenre, true);
  assert.equal(loadConfig({ HOMERADIO_FOLDER_GENRE: 'false' }).folderGenre, false);
  const c = loadConfig({ HOMERADIO_PORT: '9000', HOMERADIO_BASE_URL: 'http://nas:9000', HOMERADIO_DATA_DIR: '/x' });
  assert.equal(c.port, 9000);
  assert.equal(c.baseUrl, 'http://nas:9000');
  assert.equal(c.settingsFile, path.resolve('/x/settings.json'));
});

test('normalizeBaseUrl', () => {
  assert.equal(normalizeBaseUrl('192.168.1.10:8420/'), 'http://192.168.1.10:8420');
  assert.equal(normalizeBaseUrl(' https://radio.home/sub/ '), 'https://radio.home/sub');
  assert.equal(normalizeBaseUrl(''), '');
  assert.throws(() => normalizeBaseUrl('http://'));
  assert.ok(isLoopback('http://localhost:8420'));
  assert.ok(isLoopback('http://127.0.0.1'));
  assert.ok(!isLoopback('http://192.168.1.10:8420'));
});

test('precedence: environment, saved, proxy, request', () => {
  const file = path.join(tmpDir(), 'settings.json');
  const req = { host: 'localhost:8420' };
  const proxy = { ...req, 'x-forwarded-host': 'radio.home', 'x-forwarded-proto': 'https', 'x-forwarded-prefix': '/radio/' };

  const book = new AddressBook(file);
  assert.deepEqual(book.resolve(req), { baseUrl: 'http://localhost:8420', source: 'request', loopback: true });
  assert.deepEqual(book.resolve({ host: '192.168.1.10:8420' }), { baseUrl: 'http://192.168.1.10:8420', source: 'request', loopback: false });
  assert.deepEqual(book.resolve(proxy), { baseUrl: 'https://radio.home/radio', source: 'proxy', loopback: false });

  book.save('192.168.1.10:8420');
  assert.equal(book.resolve(proxy).source, 'saved');
  assert.equal(new AddressBook(file).resolve(req).baseUrl, 'http://192.168.1.10:8420', 'survives a restart');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).baseUrl, 'http://192.168.1.10:8420');

  const env = new AddressBook(file, 'http://nas.local:8420/');
  assert.deepEqual(env.resolve(proxy), { baseUrl: 'http://nas.local:8420', source: 'env', loopback: false });

  book.save('');
  assert.equal(book.resolve(req).source, 'request');
});
