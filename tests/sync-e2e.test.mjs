// End-to-end sync test using simulated browsers (mock chrome.*) and an
// in-memory GitHub Contents API. Verifies E2E encryption, bookmark / history /
// tab / device-registry sync, conflict-free idempotent syncs and the
// virtual-bookmark fallback used on browsers without chrome.bookmarks.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createVault, unlockVault } from '../extension/src/shared/crypto.js';
import { VirtualBookmarkStore } from '../extension/src/background/bookmark-store.js';
import * as engine from '../extension/src/background/sync-engine.js';
import * as store from '../extension/src/background/store.js';

function makeArea() {
  const data = new Map();
  return {
    async get(keys) {
      if (typeof keys === 'string') {
        return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) if (data.has(key)) out[key] = structuredClone(data.get(key));
        return out;
      }
      const out = {};
      for (const [key, value] of data) out[key] = structuredClone(value);
      return out;
    },
    async set(obj) {
      for (const [key, value] of Object.entries(obj)) data.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    },
  };
}

function createFakeGitHub({ token = 'gho_test', login = 'tester' } = {}) {
  const files = new Map(); // path -> {content, sha}
  let shaCounter = 0;
  let putCount = 0;
  const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    if ((init.headers?.Authorization || '') !== `Bearer ${token}`) {
      return json(401, { message: 'Bad credentials' });
    }
    const body = init.body ? JSON.parse(init.body) : null;
    if (u.pathname === '/user' && method === 'GET') {
      return json(200, { login, name: 'Tester', avatar_url: '' });
    }
    let m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/);
    if (m && method === 'GET') {
      return json(200, {
        name: m[2],
        private: true,
        default_branch: 'main',
        owner: { login: m[1] },
        html_url: `https://github.com/${m[1]}/${m[2]}`,
      });
    }
    m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
    if (!m) return json(404, { message: `Not found: ${u.pathname}` });
    const path = decodeURIComponent(m[3]);

    if (method === 'GET') {
      const file = files.get(path);
      if (file) {
        const etag = `"${file.sha}"`;
        if (init.headers?.['If-None-Match'] === etag) {
          return new Response(null, { status: 304, headers: { ETag: etag } });
        }
        return json(
          200,
          {
            content: Buffer.from(file.content, 'utf8').toString('base64') + '\n',
            sha: file.sha,
            type: 'file',
          },
          { ETag: etag },
        );
      }
      const dirFiles = [];
      for (const [p, f] of files) {
        if (!p.startsWith(path + '/')) continue;
        const rest = p.slice(path.length + 1);
        if (rest.includes('/')) continue;
        dirFiles.push({
          name: rest,
          path: p,
          sha: f.sha,
          type: 'file',
          size: Buffer.byteLength(f.content),
        });
      }
      if (dirFiles.length > 0) return json(200, dirFiles);
      return json(404, { message: 'Not Found' });
    }

    if (method === 'PUT') {
      const existing = files.get(path);
      if (existing && body.sha !== existing.sha) return json(409, { message: 'sha does not match' });
      if (!existing && body.sha) return json(409, { message: 'sha does not match' });
      const content = Buffer.from(body.content, 'base64').toString('utf8');
      const sha = `sha-${++shaCounter}`;
      files.set(path, { content, sha });
      putCount += 1;
      return json(existing ? 200 : 201, { content: { sha }, commit: { sha: `commit-${shaCounter}` } });
    }

    if (method === 'DELETE') {
      const existing = files.get(path);
      if (!existing || body.sha !== existing.sha) return json(409, { message: 'sha does not match' });
      files.delete(path);
      return json(200, {});
    }
    return json(405, { message: 'Method not allowed' });
  }

  return {
    files,
    fetchImpl,
    get putCount() {
      return putCount;
    },
  };
}

function wrapBookmarks(backend) {
  return {
    async getTree() {
      return [await backend.getTree()];
    },
    async get(id) {
      const node = await backend.get(id);
      return node ? [node] : [];
    },
    getChildren: (id) => backend.getChildren(id),
    create: (details) => backend.create(details),
    update: (id, changes) => backend.update(id, changes),
    move: (id, dest) => backend.move(id, dest),
    remove: (id) => backend.remove(id),
    removeTree: (id) => backend.remove(id),
  };
}

function createDevice({ id, name, nativeBookmarks = false, nativeHistory = false, historyItems = [], tabs = [] }) {
  const localArea = makeArea();
  const sessionArea = makeArea();
  const chromeMock = {
    storage: { local: localArea, session: sessionArea },
    tabs: { query: async () => structuredClone(tabs) },
  };
  let bookmarkBackend = null;
  if (nativeBookmarks) {
    bookmarkBackend = new VirtualBookmarkStore({
      async load() {
        return null;
      },
      async save() {},
    });
    chromeMock.bookmarks = wrapBookmarks(bookmarkBackend);
  }
  if (nativeHistory) {
    chromeMock.history = {
      async search({ startTime = 0, endTime = Date.now(), maxResults = 100 }) {
        return structuredClone(
          historyItems
            .filter((item) => item.lastVisitTime >= startTime && item.lastVisitTime <= endTime)
            .sort((a, b) => b.lastVisitTime - a.lastVisitTime)
            .slice(0, maxResults),
        );
      },
    };
  }
  return { id, name, chrome: chromeMock, bookmarkBackend, historyItems, tabs, githubFetch: null };
}

async function withDevice(device, fn) {
  const prevChrome = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const prevFetch = globalThis.fetch;
  globalThis.chrome = device.chrome;
  globalThis.fetch = device.githubFetch;
  try {
    return await fn();
  } finally {
    if (prevChrome) Object.defineProperty(globalThis, 'chrome', prevChrome);
    else delete globalThis.chrome;
    globalThis.fetch = prevFetch;
  }
}

async function configureDevice(device, meta, keyBytes) {
  await withDevice(device, async () => {
    await store.setAuth({
      token: 'gho_test',
      tokenType: 'oauth',
      login: 'tester',
      name: 'Tester',
      avatarUrl: '',
      connectedAt: Date.now(),
    });
    await store.setRepoConfig({ owner: 'tester', name: 'vault', branch: 'main' });
    await store.setVaultMeta(meta);
    await store.setVaultKey(keyBytes, { remember: false });
    await store.saveSettings({ deviceId: device.id, deviceName: device.name, autoSync: true });
  });
}

function flattenUi(roots) {
  const out = [];
  const walk = (items) => {
    for (const node of items || []) {
      out.push(node.title);
      if (node.children) walk(node.children);
    }
  };
  for (const root of roots || []) walk(root.children);
  return out;
}

function flattenChromeTree(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children || []) {
      out.push({ id: child.id, title: child.title, url: child.url || null });
      if (!child.url) walk(child);
    }
  };
  walk(root);
  return out;
}

test('end-to-end encrypted sync across Helium (native) and Titanium (virtual) simulations', async () => {
  const github = createFakeGitHub();
  const PASS = 'integration test passphrase';
  const { meta, keyBytes } = await createVault(PASS, { iterations: 1000, createdBy: 'dev-a' });
  // Ensure another device can join with the same passphrase.
  const joinedKey = await unlockVault(meta, PASS);
  assert.deepEqual(joinedKey, keyBytes);

  const now = Date.now();
  const devA = createDevice({
    id: 'dev-a',
    name: 'Helium Desktop',
    nativeBookmarks: true,
    nativeHistory: true,
    historyItems: [
      { url: 'https://a1.example/', title: 'A1 Secret Title', lastVisitTime: now - 10_000, visitCount: 2, typedCount: 1 },
      { url: 'https://a2.example/', title: 'A2 Secret Title', lastVisitTime: now - 5_000, visitCount: 1, typedCount: 0 },
    ],
    tabs: [
      { url: 'https://a.example/tab', title: 'Tab A', index: 0, windowId: 1, pinned: false },
      { url: 'chrome://settings/', title: 'Ignored', index: 1, windowId: 1 },
    ],
  });
  const devB = createDevice({
    id: 'dev-b',
    name: 'Titanium Phone',
    tabs: [{ url: 'https://b.example/tab', title: 'Tab B', index: 0, windowId: 1, pinned: true }],
  });
  devA.githubFetch = github.fetchImpl;
  devB.githubFetch = github.fetchImpl;
  await configureDevice(devA, meta, keyBytes);
  await configureDevice(devB, meta, joinedKey);

  // Seed native bookmarks on device A.
  const folder = await devA.chrome.bookmarks.create({ parentId: '1', title: 'Work' });
  await devA.chrome.bookmarks.create({
    parentId: folder.id,
    title: 'A Bookmark',
    url: 'https://a.example/a',
  });
  await devA.chrome.bookmarks.create({
    parentId: '1',
    title: 'B Bookmark',
    url: 'https://b.example/b',
  });

  // --- Device A initial sync ---
  const resA = await withDevice(devA, () =>
    engine.runSync({ scopes: engine.ALL_SCOPES, force: true, reason: 'test' }),
  );
  assert.equal(resA.ok, true);
  assert.equal(resA.result.bookmarks.source, 'native');
  assert.equal(resA.result.bookmarks.bookmarks, 2);
  assert.equal(resA.result.bookmarks.folders, 1);
  assert.equal(resA.result.tabs.tabCount, 1); // chrome:// tab filtered out
  assert.equal(resA.result.history.mode, 'native');

  for (const path of ['data/bookmarks.enc', 'data/devices.enc', 'data/tabs/dev-a.enc']) {
    assert.ok(github.files.has(path), `expected ${path} in repo`);
  }
  const historyFiles = [...github.files.keys()].filter((key) => key.startsWith('data/history/'));
  assert.ok(historyFiles.length >= 1, 'expected encrypted history shards');

  // Nothing readable may appear in the repository contents (E2E encryption).
  const ciphertext = [...github.files.values()].map((f) => f.content).join('\n');
  for (const secret of [
    'A1 Secret Title',
    'https://a1.example/',
    'A Bookmark',
    'https://a.example/a',
    'Work',
    'Tab A',
    'a.example/tab',
    'Helium Desktop',
  ]) {
    assert.equal(ciphertext.includes(secret), false, `plaintext leaked into repo: ${secret}`);
  }

  // --- Second sync on A must be a no-op (no ping-pong uploads) ---
  const putsAfterA = github.putCount;
  const resA2 = await withDevice(devA, () =>
    engine.runSync({ scopes: engine.ALL_SCOPES, reason: 'test' }),
  );
  assert.equal(resA2.ok, true);
  assert.equal(github.putCount, putsAfterA, 'unchanged sync must not upload anything');

  // --- Device B (virtual bookmarks, no history API) joins ---
  const resB = await withDevice(devB, () =>
    engine.runSync({ scopes: engine.ALL_SCOPES, force: true, reason: 'test' }),
  );
  assert.equal(resB.ok, true);
  assert.equal(resB.result.bookmarks.source, 'virtual');
  assert.equal(resB.result.bookmarks.bookmarks, 2);
  assert.equal(resB.result.bookmarks.folders, 1);
  assert.equal(resB.result.history.mode, 'tracker');

  const treeB = await withDevice(devB, () => engine.getBookmarkTreeForUi());
  assert.equal(treeB.canEdit, true);
  const titlesB = flattenUi(treeB.roots);
  assert.ok(titlesB.includes('Work'));
  assert.ok(titlesB.includes('A Bookmark'));
  assert.ok(titlesB.includes('B Bookmark'));

  // B sees A's history through the encrypted shards.
  const historyOnB = await withDevice(devB, () => engine.getUnifiedHistory({}));
  assert.equal(historyOnB.total, 2);
  assert.equal(historyOnB.entries[0].url, 'https://a2.example/');
  assert.ok(historyOnB.entries[0].deviceNames.includes('Helium Desktop'));

  // B sees A's tabs.
  const tabsOnB = await withDevice(devB, () => engine.getRemoteTabs());
  const deviceAOnB = tabsOnB.find((d) => d.deviceId === 'dev-a');
  assert.ok(deviceAOnB);
  assert.equal(deviceAOnB.own, false);
  assert.equal(deviceAOnB.deviceName, 'Helium Desktop');
  assert.deepEqual(deviceAOnB.tabs.map((t) => t.url), ['https://a.example/tab']);
  const ownBOnB = tabsOnB.find((d) => d.deviceId === 'dev-b');
  assert.ok(ownBOnB && ownBOnB.own === true);

  // --- B records a tracked visit and adds a virtual bookmark ---
  await withDevice(devB, async () => {
    await engine.recordTrackedVisit({
      url: 'https://phone.example/visit',
      title: 'Visited on Titanium',
      lastVisitTime: now + 1000,
      increment: true,
    });
    const syncRes = await engine.runSync({ scopes: ['history'], reason: 'test' });
    assert.equal(syncRes.ok, true);

    await engine.addVirtualBookmark({
      parentGuid: 'root:bar',
      title: 'From Titanium',
      url: 'https://phone.example/bookmark',
    });
    const bmRes = await engine.runSync({ scopes: ['bookmarks'], reason: 'test' });
    assert.equal(bmRes.ok, true);
  });

  // A pulls B's history and bookmark.
  const pullA = await withDevice(devA, () =>
    engine.runSync({ scopes: ['history', 'bookmarks'], reason: 'test' }),
  );
  assert.equal(pullA.ok, true);

  const historyOnA = await withDevice(devA, () => engine.getUnifiedHistory({}));
  const visited = historyOnA.entries.find((e) => e.url === 'https://phone.example/visit');
  assert.ok(visited, 'B tracked visit should propagate to A');
  assert.ok(visited.deviceNames.includes('Titanium Phone'));
  assert.equal(historyOnA.total, 3);

  const nativeTreeA = (await devA.chrome.bookmarks.getTree())[0];
  const flatA = flattenChromeTree(nativeTreeA);
  assert.ok(flatA.some((n) => n.title === 'From Titanium' && n.url === 'https://phone.example/bookmark'));
  assert.ok(flatA.some((n) => n.title === 'A Bookmark'));

  // A sees B's tab.
  const tabsOnA = await withDevice(devA, () => engine.getRemoteTabs());
  const deviceBOnA = tabsOnA.find((d) => d.deviceId === 'dev-b');
  assert.ok(deviceBOnA);
  assert.equal(deviceBOnA.deviceName, 'Titanium Phone');
  assert.deepEqual(deviceBOnA.tabs.map((t) => t.url), ['https://b.example/tab']);

  // --- A deletes "B Bookmark" natively; deletion propagates to B ---
  const target = flattenChromeTree(nativeTreeA).find((n) => n.title === 'B Bookmark');
  assert.ok(target);
  await devA.chrome.bookmarks.remove(target.id);
  await withDevice(devA, () => engine.runSync({ scopes: ['bookmarks'], reason: 'test' }));
  const deleteOnB = await withDevice(devB, () => engine.runSync({ scopes: ['bookmarks'], reason: 'test' }));
  assert.equal(deleteOnB.ok, true);
  const treeBAfterDelete = await withDevice(devB, () => engine.getBookmarkTreeForUi());
  const titlesAfterDelete = flattenUi(treeBAfterDelete.roots);
  assert.equal(titlesAfterDelete.includes('B Bookmark'), false);
  assert.ok(titlesAfterDelete.includes('From Titanium'));
  assert.ok(titlesAfterDelete.includes('A Bookmark'));

  // Still no plaintext after the edits.
  const ciphertextLater = [...github.files.values()].map((f) => f.content).join('\n');
  for (const secret of ['From Titanium', 'phone.example', 'Visited on Titanium']) {
    assert.equal(ciphertextLater.includes(secret), false, `plaintext leaked after edit: ${secret}`);
  }

  // --- Extension inventory sync (optional management permission) ---
  // Device A has no management API → scope is a no-op.
  const extWithoutPermission = await withDevice(devA, () =>
    engine.runSync({ scopes: ['extensions'], reason: 'test' }),
  );
  assert.equal(extWithoutPermission.result.extensions.supported, false);
  assert.equal(github.files.has('data/extensions/dev-a.enc'), false);

  // Device B grants the management permission and exposes installed extensions.
  const cwsId = 'c'.repeat(32);
  devB.chrome.management = {
    async getAll() {
      return [
        {
          id: cwsId,
          name: 'Block Tabs Extension',
          version: '1.4.0',
          description: 'Blocks noisy tabs',
          enabled: true,
          installType: 'normal',
          mayDisable: true,
          type: 'extension',
        },
        {
          id: 'd'.repeat(32),
          name: 'Quiet Reader',
          version: '0.9.1',
          enabled: false,
          installType: 'normal',
          mayDisable: true,
          type: 'extension',
        },
        { id: 'theme-x', name: 'A Theme', type: 'theme', enabled: true },
      ];
    },
  };
  const extSyncB = await withDevice(devB, () =>
    engine.runSync({ scopes: ['extensions'], reason: 'test' }),
  );
  assert.equal(extSyncB.result.extensions.supported, true);
  assert.equal(extSyncB.result.extensions.pushed, true);
  assert.equal(extSyncB.result.extensions.extensionCount, 2);
  assert.ok(github.files.has('data/extensions/dev-b.enc'));
  const extCipher = github.files.get('data/extensions/dev-b.enc').content;
  assert.equal(extCipher.includes('Block Tabs Extension'), false);
  assert.equal(extCipher.includes(cwsId), false);

  const extOnA = await withDevice(devA, () => engine.getRemoteExtensions());
  const bExtensions = extOnA.find((d) => d.deviceId === 'dev-b');
  assert.ok(bExtensions);
  assert.equal(bExtensions.own, false);
  assert.equal(bExtensions.deviceName, 'Titanium Phone');
  assert.deepEqual(
    bExtensions.extensions.map((e) => [e.name, e.enabled]),
    [
      ['Block Tabs Extension', true],
      ['Quiet Reader', false],
    ],
  );
  assert.equal(
    bExtensions.extensions[0].storeUrl,
    `https://chromewebstore.google.com/detail/${cwsId}`,
  );

  // Re-syncing without changes pushes nothing.
  const putsAfterExt = github.putCount;
  const extSyncBAgain = await withDevice(devB, () =>
    engine.runSync({ scopes: ['extensions'], reason: 'test' }),
  );
  assert.equal(extSyncBAgain.result.extensions.pushed, false);
  assert.equal(github.putCount, putsAfterExt);

  // --- Wrong passphrase cannot decrypt the repository ---
  const wrong = await createVault('completely different passphrase', { iterations: 1000 });
  const devC = createDevice({ id: 'dev-c', name: 'Intruder' });
  devC.githubFetch = github.fetchImpl;
  await configureDevice(devC, meta, wrong.keyBytes);
  const historyOnC = await withDevice(devC, () => engine.getUnifiedHistory({}));
  assert.equal(historyOnC.total, 0, 'wrong key must not decrypt history');
});
