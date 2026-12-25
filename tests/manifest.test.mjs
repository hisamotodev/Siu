import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { API_BASE, GITHUB_BASE, OAUTH_SCOPE } from '../extension/src/background/github.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));

test('manifest requests only the permissions required by the sync features', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Siu');
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['alarms', 'bookmarks', 'favicon', 'history', 'storage', 'tabs', 'unlimitedStorage'].sort(),
  );
  assert.deepEqual(manifest.omnibox, { keyword: 'siu' });
  assert.deepEqual(manifest.host_permissions, [
    'https://api.github.com/*',
    'https://github.com/login/*',
  ]);
  // Optional permission is requested on demand only (Extensions page).
  assert.deepEqual(manifest.optional_permissions, ['management']);
  assert.equal(manifest.permissions.includes('management'), false);
  // No broad or unused capabilities.
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  const raw = JSON.stringify(manifest);
  assert.equal(raw.includes('<all_urls>'), false);
  assert.equal(raw.includes('http://*/*'), false);
  assert.equal(raw.includes('https://*/*'), false);
  assert.equal(raw.includes('"identity"'), false);
  assert.equal(raw.includes('"cookies"'), false);
  assert.equal(raw.includes('"downloads"'), false);
});

test('host permissions cover every GitHub endpoint the background fetches', () => {
  assert.equal(API_BASE, 'https://api.github.com');
  assert.equal(GITHUB_BASE, 'https://github.com');
  assert.equal(OAUTH_SCOPE, 'repo');

  const source = fs.readFileSync(path.join(root, 'extension/src/background/github.js'), 'utf8');
  const githubBaseUses = [...source.matchAll(/\$\{GITHUB_BASE\}([^`'"]*)/g)].map((m) => m[1]);
  assert.ok(githubBaseUses.length >= 2);
  for (const suffix of githubBaseUses) {
    assert.ok(
      suffix === '/login/device/code' || suffix === '/login/oauth/access_token',
      `unexpected github.com endpoint: ${suffix}`,
    );
  }
  // The device flow endpoints are the only reason github.com is listed.
  assert.ok(manifest.host_permissions.includes('https://github.com/login/*'));
  assert.equal(manifest.host_permissions.includes('https://github.com/*'), false);
});
