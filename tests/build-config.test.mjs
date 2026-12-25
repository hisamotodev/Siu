import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CLIENT_ID, resolveClientId } from '../extension/src/shared/build-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('build-config exposes exactly one public Client ID constant and no secrets', () => {
  assert.equal(typeof DEFAULT_CLIENT_ID, 'string');
  assert.equal(resolveClientId(), DEFAULT_CLIENT_ID.trim());
  if (DEFAULT_CLIENT_ID) assert.match(DEFAULT_CLIENT_ID, /^[A-Za-z0-9._-]{6,100}$/);
  const source = fs.readFileSync(path.join(root, 'extension/src/shared/build-config.js'), 'utf8');
  assert.equal(/client_secret|gho_|github_pat_/i.test(source), false);
  assert.equal(/Hozuki|houkaidev/i.test(source), false);
});

test('settings are free of clientId input: options page has no Client ID field', () => {
  const html = fs.readFileSync(path.join(root, 'extension/src/options/options.html'), 'utf8');
  assert.equal(/id="client-id"/.test(html), false);
  assert.equal(/btn-save-client/.test(html), false);
  const js = fs.readFileSync(path.join(root, 'extension/src/options/options.js'), 'utf8');
  assert.equal(/client-id/.test(js), false);
});

test('GitHub SSO starts with the build-embedded client id (no payload needed)', () => {
  const sw = fs.readFileSync(path.join(root, 'extension/src/background/service-worker.js'), 'utf8');
  assert.ok(/case 'auth:device-start':[\s\S]{0,200}requireBuildClientId\(\)/.test(sw));
  assert.equal(/payload\.clientId/.test(sw), false);
});
