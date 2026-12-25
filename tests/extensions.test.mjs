import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildExtensionsSnapshot,
  extensionsPath,
  extensionsSnapshotHash,
  fetchRemoteExtensions,
  normalizeExtensionInfo,
  normalizeExtensionList,
  pushOwnExtensions,
  queryLocalExtensions,
  storeUrlForExtension,
} from '../extension/src/background/extensions-sync.js';
import { createVault, decryptJson } from '../extension/src/shared/crypto.js';

const CWS_ID = 'a'.repeat(32);
const CWS_ID_2 = 'b'.repeat(32);

class FakeClient {
  constructor() {
    this.files = new Map();
    this.putCount = 0;
  }
  async getFile(owner, repo, filePath) {
    if (!this.files.has(filePath)) return null;
    return { content: this.files.get(filePath), sha: 'sha' };
  }
  async putFile(owner, repo, filePath, { content }) {
    this.files.set(filePath, content);
    this.putCount += 1;
    return { sha: 'sha' };
  }
  async listDir(owner, repo, dir) {
    const out = [];
    for (const [p, content] of this.files) {
      if (!p.startsWith(dir + '/')) continue;
      const rest = p.slice(dir.length + 1);
      if (rest.includes('/')) continue;
      out.push({ name: rest, path: p, sha: 'sha', type: 'file', size: content.length });
    }
    return out.length ? out : null;
  }
}

test('normalizes management entries: extensions only, skips self and themes', () => {
  const raw = [
    {
      id: CWS_ID,
      name: 'Useful Extension',
      version: '1.2.3',
      description: 'Does useful things',
      enabled: true,
      installType: 'normal',
      mayDisable: true,
      type: 'extension',
      homepageUrl: 'https://example.com/',
      permissions: ['<all_urls>'],
      hostPermissions: ['<all_urls>'],
    },
    { id: 'self-id', name: 'Siu', type: 'extension', enabled: true },
    { id: 'theme-id', name: 'Dark Theme', type: 'theme', enabled: true },
    { id: 'app-id', name: 'Some App', type: 'packaged_app', enabled: true },
    { name: 'No id', type: 'extension' },
  ];
  const list = normalizeExtensionList(raw, 'self-id');
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Useful Extension');
  assert.equal(list[0].version, '1.2.3');
  assert.equal('permissions' in list[0], false);
  assert.equal('hostPermissions' in list[0], false);
  assert.equal(normalizeExtensionInfo({ id: 'x', type: 'theme' }), null);
  assert.equal(normalizeExtensionInfo(null), null);
});

test('normalization dedupes, sorts by name and clamps long strings', () => {
  const list = normalizeExtensionList([
    { id: 'z', name: 'Zeta', type: 'extension', description: 'x'.repeat(2000), version: 'v'.repeat(200) },
    { id: 'a', name: 'Alpha', type: 'extension' },
    { id: 'a', name: 'Alpha Duplicate', type: 'extension' },
  ]);
  assert.deepEqual(list.map((e) => e.name), ['Alpha Duplicate', 'Zeta']);
  assert.ok(list[1].description.length <= 400);
  assert.ok(list[1].version.length <= 60);
});

test('queryLocalExtensions handles missing or failing management APIs', async () => {
  assert.equal(await queryLocalExtensions(undefined), null);
  assert.equal(await queryLocalExtensions({}), null);
  assert.equal(
    await queryLocalExtensions({
      async getAll() {
        throw new Error('permission denied');
      },
    }),
    null,
  );
  const list = await queryLocalExtensions({
    async getAll() {
      return [{ id: 'abc', name: 'Ext', type: 'extension', enabled: true }];
    },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'abc');
});

test('snapshot hash tracks inventory and enabled state, ignores updatedAt', () => {
  const snapshot = buildExtensionsSnapshot(
    [
      { id: CWS_ID, name: 'Ext A', version: '1.0', enabled: true, type: 'extension' },
      { id: CWS_ID_2, name: 'Ext B', version: '2.0', enabled: false, type: 'extension' },
    ],
    { deviceId: 'dev-a', deviceName: 'Desktop', now: 1000 },
  );
  assert.equal(snapshot.extensions.length, 2);
  const hash = extensionsSnapshotHash(snapshot);
  assert.equal(extensionsSnapshotHash({ ...snapshot, updatedAt: 9999 }), hash);

  const toggled = buildExtensionsSnapshot(
    snapshot.extensions.map((e) => (e.id === CWS_ID ? { ...e, enabled: false } : e)),
    { deviceId: 'dev-a', deviceName: 'Desktop', now: 1000 },
  );
  assert.notEqual(extensionsSnapshotHash(toggled), hash);

  const renamed = buildExtensionsSnapshot(snapshot.extensions, {
    deviceId: 'dev-a',
    deviceName: 'Other Name',
    now: 1000,
  });
  assert.notEqual(extensionsSnapshotHash(renamed), hash);
});

test('storeUrlForExtension maps Chrome Web Store ids and falls back to homepage', () => {
  assert.equal(
    storeUrlForExtension({ id: CWS_ID, homepageUrl: '' }),
    `https://chromewebstore.google.com/detail/${CWS_ID}`,
  );
  assert.equal(storeUrlForExtension({ id: 'dev-ext', homepageUrl: 'https://example.com/ext' }), 'https://example.com/ext');
  assert.equal(storeUrlForExtension({ id: 'dev-ext', homepageUrl: 'javascript:alert(1)' }), '');
  assert.equal(extensionsPath('dev a/../x'), 'data/extensions/dev_a_.._x.enc');
});

test('pushOwnExtensions encrypts the inventory and skips unchanged pushes', async () => {
  const { keyBytes } = await createVault('extensions test passphrase', { iterations: 1000 });
  const client = new FakeClient();
  const repo = { owner: 'tester', name: 'siu-vault', branch: 'main' };
  const settings = { deviceId: 'dev-a', deviceName: 'Helium Desktop' };
  let state = { hash: '', updatedAt: 0 };
  const managementApi = {
    async getAll() {
      return [
        {
          id: CWS_ID,
          name: 'Secret Extension Name',
          version: '3.1',
          description: 'Description that must stay encrypted',
          enabled: true,
          installType: 'normal',
          mayDisable: true,
          type: 'extension',
        },
        { id: 'theme', name: 'Theme', type: 'theme', enabled: true },
      ];
    },
  };

  const first = await pushOwnExtensions({
    client,
    repo,
    key: keyBytes,
    cache: null,
    settings,
    extensionsState: state,
    setExtensionsState: async (next) => {
      state = next;
    },
    managementApi,
    now: 5000,
  });
  assert.equal(first.supported, true);
  assert.equal(first.pushed, true);
  assert.equal(client.putCount, 1);
  const filePath = extensionsPath('dev-a');
  assert.ok(client.files.has(filePath));
  const rawFile = client.files.get(filePath);
  assert.equal(rawFile.includes('Secret Extension Name'), false);
  assert.equal(rawFile.includes('Description that must stay encrypted'), false);
  assert.equal(rawFile.includes(CWS_ID), false);

  const second = await pushOwnExtensions({
    client,
    repo,
    key: keyBytes,
    cache: null,
    settings,
    extensionsState: state,
    setExtensionsState: async (next) => {
      state = next;
    },
    managementApi,
    now: 6000,
  });
  assert.equal(second.pushed, false);
  assert.equal(client.putCount, 1);

  // Decrypt round-trip with the repository path-bound AAD.
  const snapshot = await decryptJson(keyBytes, JSON.parse(rawFile), filePath);
  assert.equal(snapshot.extensions.length, 1);
  assert.equal(snapshot.extensions[0].enabled, true);

  // No management API (permission not granted) → unsupported, no upload.
  const unsupported = await pushOwnExtensions({
    client,
    repo,
    key: keyBytes,
    cache: null,
    settings,
    extensionsState: state,
    setExtensionsState: async () => {},
    managementApi: undefined,
    now: 7000,
  });
  assert.equal(unsupported.supported, false);
  assert.equal(client.putCount, 1);
});

test('fetchRemoteExtensions reads and decrypts all snapshots with own flag', async () => {
  const { keyBytes } = await createVault('extensions test passphrase', { iterations: 1000 });
  const client = new FakeClient();
  const repo = { owner: 'tester', name: 'siu-vault', branch: 'main' };
  const stateA = { hash: '', updatedAt: 0 };

  const push = (deviceId, deviceName, exts, now) =>
    pushOwnExtensions({
      client,
      repo,
      key: keyBytes,
      cache: null,
      settings: { deviceId, deviceName },
      extensionsState: { hash: '', updatedAt: 0 },
      setExtensionsState: async () => {},
      managementApi: {
        async getAll() {
          return exts;
        },
      },
      now,
    });

  await push('dev-a', 'Helium Desktop', [{ id: CWS_ID, name: 'Ext A', version: '1.0', enabled: true, type: 'extension' }], 1000);
  await push('dev-b', 'Titanium Phone', [{ id: CWS_ID_2, name: 'Ext B', version: '2.0', enabled: false, type: 'extension' }], 2000);

  const devices = await fetchRemoteExtensions({ client, repo, key: keyBytes, ownDeviceId: 'dev-a', cache: null, now: 3000 });
  assert.equal(devices.length, 2);
  assert.equal(devices[0].deviceId, 'dev-a');
  assert.equal(devices[0].own, true);
  assert.equal(devices[1].deviceId, 'dev-b');
  assert.equal(devices[1].own, false);
  assert.equal(devices[1].deviceName, 'Titanium Phone');
  assert.equal(devices[1].extensions[0].name, 'Ext B');
  assert.equal(devices[1].extensions[0].enabled, false);
  void stateA;
});

test('extensions page files exist and reference existing assets', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const dir = path.join(root, 'extension/src/extensions');
  const html = fs.readFileSync(path.join(dir, 'extensions.html'), 'utf8');
  assert.match(html, /src="extensions\.js"/);
  assert.match(html, /href="extensions\.css"/);
  assert.ok(fs.existsSync(path.join(dir, 'extensions.js')));
  assert.ok(fs.existsSync(path.join(dir, 'extensions.css')));
  const js = fs.readFileSync(path.join(dir, 'extensions.js'), 'utf8');
  assert.match(js, /permissions\.request\(\{ permissions: \['management'\] \}\)/);
  assert.match(js, /management\.setEnabled/);
  for (const id of [...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1])) {
    assert.ok(html.includes(`id="${id}"`), `missing id in extensions.html: ${id}`);
  }
});
