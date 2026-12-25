import test from 'node:test';
import assert from 'node:assert/strict';

import { createVault, verifyVaultKey } from '../extension/src/shared/crypto.js';
import { mergeDevices, normalizeDevices } from '../extension/src/background/devices.js';
import {
  LocalHistoryStore,
  handleNativeHistoryRemoved,
  importNativeHistory,
  searchAllHistory,
} from '../extension/src/background/history-store.js';
import {
  buildTabsSnapshot,
  isSyncableTabUrl,
  tabsPath,
  tabsSnapshotHash,
} from '../extension/src/background/tabs.js';
import { shardIndexForUrl } from '../extension/src/background/history-sync.js';

const T = 1_700_000_000_000;

function memoryAdapter() {
  let saved = null;
  return {
    async load() {
      return saved ? structuredClone(saved) : null;
    },
    async save(state) {
      saved = structuredClone(state);
    },
  };
}

test('LocalHistoryStore marks dirty shards, persists, and clears only synced shards', async () => {
  const adapter = memoryAdapter();
  const store = new LocalHistoryStore(adapter);
  await store.init();
  assert.deepEqual(await store.getDirtyShards(), []);

  await store.setSource('https://a.example/', {
    title: 'A',
    lastVisitTime: T,
    visitCount: 2,
    typedCount: 1,
  });
  const shardA = shardIndexForUrl('https://a.example/');
  assert.deepEqual(await store.getDirtyShards(), [shardA]);

  // Reload from the same persisted state.
  const store2 = new LocalHistoryStore(adapter);
  await store2.init();
  assert.equal(store2.entries['https://a.example/'].visitCount, 2);

  await store2.clearDirtyShards([shardA]);
  assert.deepEqual(await store2.getDirtyShards(), []);

  await store2.removeUrls(['https://a.example/']);
  assert.equal(store2.entries['https://a.example/'], undefined);
  assert.deepEqual(await store2.getDirtyShards(), [shardA]);
});

test('importItems (full) replaces entries and marks all shards dirty', async () => {
  const store = new LocalHistoryStore(memoryAdapter());
  await store.init();
  await store.setSource('https://old.example/', { title: 'Old', lastVisitTime: T, visitCount: 1 });
  const count = await store.importItems(
    [
      { url: 'https://new.example/', title: 'New', lastVisitTime: T + 10, visitCount: 3, typedCount: 0 },
      { url: 'chrome://settings/', title: 'ignored', lastVisitTime: T, visitCount: 1 },
    ],
    { full: true, now: T + 20 },
  );
  assert.equal(count, 1);
  assert.deepEqual(Object.keys(store.entries), ['https://new.example/']);
  assert.equal(store.state.fullImportAt, T + 20);
  assert.equal((await store.getDirtyShards()).length, 16);
});

test('importItems (incremental) only marks changed entries dirty', async () => {
  const store = new LocalHistoryStore(memoryAdapter());
  await store.init();
  await store.importItems([{ url: 'https://x.example/', title: 'X', lastVisitTime: T, visitCount: 1 }], {
    full: true,
    now: T,
  });
  await store.clearDirtyShards(await store.getDirtyShards());

  // Same data again → nothing dirty.
  const same = await store.importItems([{ url: 'https://x.example/', title: 'X', lastVisitTime: T, visitCount: 1 }], {
    full: false,
    now: T + 5,
  });
  assert.equal(same, 0);
  assert.deepEqual(await store.getDirtyShards(), []);

  // Changed data → shard dirty.
  await store.importItems([{ url: 'https://x.example/', title: 'X2', lastVisitTime: T + 100, visitCount: 2 }], {
    full: false,
    now: T + 200,
  });
  assert.deepEqual(await store.getDirtyShards(), [shardIndexForUrl('https://x.example/')]);
});

test('tracked visits increment once per navigation and update titles without extra counts', async () => {
  const store = new LocalHistoryStore(memoryAdapter(), { now: () => T });
  await store.init();
  await store.recordTrackedVisit({ url: 'https://t.example/', title: 'T', increment: true, lastVisitTime: T });
  await store.recordTrackedVisit({ url: 'https://t.example/', title: 'T2', increment: false, lastVisitTime: T + 1 });
  assert.equal(store.entries['https://t.example/'].visitCount, 1);
  assert.equal(store.entries['https://t.example/'].title, 'T2');
  assert.equal(store.entries['https://t.example/'].lastVisitTime, T + 1);
  // Non-http URLs are ignored.
  await store.recordTrackedVisit({ url: 'chrome://extensions/', title: 'x', increment: true });
  assert.equal(store.entries['chrome://extensions/'], undefined);
});

test('clearAll and handleNativeHistoryRemoved (allHistory and specific urls)', async () => {
  const store = new LocalHistoryStore(memoryAdapter());
  await store.init();
  await store.importItems(
    [
      { url: 'https://one.example/', title: '1', lastVisitTime: T, visitCount: 1 },
      { url: 'https://two.example/', title: '2', lastVisitTime: T, visitCount: 1 },
    ],
    { full: true, now: T },
  );
  await handleNativeHistoryRemoved(store, { urls: ['https://one.example/'] });
  assert.deepEqual(Object.keys(store.entries), ['https://two.example/']);
  await handleNativeHistoryRemoved(store, { allHistory: true });
  assert.deepEqual(store.entries, {});
  assert.equal((await store.getDirtyShards()).length, 16);
});

test('importNativeHistory full and incremental with a fake chrome.history API', async () => {
  const store = new LocalHistoryStore(memoryAdapter());
  await store.init();
  const now = T + 10_000;
  const items = [
    { url: 'https://a.example/', title: 'A', lastVisitTime: now - 1000, visitCount: 2, typedCount: 0 },
    { url: 'https://b.example/', title: 'B', lastVisitTime: now - 500, visitCount: 1, typedCount: 1 },
    { url: 'chrome://version/', title: 'ignored', lastVisitTime: now - 100, visitCount: 1 },
  ];
  const searchCalls = [];
  const historyApi = {
    async search({ startTime = 0, endTime = Date.now(), maxResults = 100 }) {
      searchCalls.push({ startTime, endTime, maxResults });
      return items
        .filter((i) => i.lastVisitTime >= startTime && i.lastVisitTime <= endTime)
        .sort((a, b) => b.lastVisitTime - a.lastVisitTime)
        .slice(0, maxResults);
    },
  };
  const full = await importNativeHistory(historyApi, store, { full: true, now });
  assert.equal(full.full, true);
  assert.equal(full.imported, 2);
  assert.equal(store.state.mode, 'native');
  assert.equal(store.state.lastIncrementalAt, now);
  assert.deepEqual(Object.keys(store.entries).sort(), ['https://a.example/', 'https://b.example/']);
  await store.clearDirtyShards(await store.getDirtyShards());

  const incremental = await importNativeHistory(historyApi, store, { full: false, now: now + 5000 });
  assert.equal(incremental.full, false);
  assert.equal(incremental.imported, 0);
  assert.equal(searchCalls[searchCalls.length - 1].startTime, now - 5 * 60 * 1000);
});

test('searchAllHistory pages through endTime and dedupes urls', async () => {
  const all = Array.from({ length: 7 }, (_, i) => ({
    url: `https://p${i}.example/`,
    title: `P${i}`,
    lastVisitTime: T + i * 1000,
    visitCount: 1,
  }));
  const api = {
    async search({ startTime, endTime, maxResults }) {
      return all
        .filter((i) => i.lastVisitTime >= startTime && i.lastVisitTime <= endTime)
        .sort((a, b) => b.lastVisitTime - a.lastVisitTime)
        .slice(0, maxResults);
    },
  };
  const result = await searchAllHistory(api, { pageSize: 2 });
  assert.equal(result.length, 7);
  assert.deepEqual(new Set(result.map((r) => r.url)).size, 7);
});

test('device registry merge keeps entries and updates only changed names', () => {
  const remote = normalizeDevices({
    devices: {
      a: { id: 'a', name: 'Old A', platform: 'Windows', updatedAt: 1 },
      b: { id: 'b', name: 'B', platform: 'Android', updatedAt: 1 },
    },
  });
  const merged = mergeDevices(remote, { id: 'a', name: 'New A', platform: 'Windows', updatedAt: 2 });
  assert.equal(merged.devices.a.name, 'New A');
  assert.equal(merged.devices.b.name, 'B');
  const unchanged = mergeDevices(merged, { id: 'a', name: 'New A', platform: 'Windows', updatedAt: 3 });
  assert.deepEqual(unchanged, merged);
});

test('tabs snapshot filters non-web tabs, sorts, and hashes meaningful fields', () => {
  const snapshot = buildTabsSnapshot(
    [
      { url: 'https://b.example/', title: 'B', index: 1, windowId: 1, pinned: false },
      { url: 'chrome://settings/', title: 'Settings', index: 0, windowId: 1 },
      { url: 'https://a.example/', title: 'A', index: 0, windowId: 1, pinned: true },
      { url: 'https://secret.example/', title: 'Incognito', index: 0, windowId: 2, incognito: true },
      { url: 'file:///tmp/x', title: 'Local', index: 0, windowId: 2 },
    ],
    { deviceId: 'dev-a', deviceName: 'Desktop', now: T },
  );
  assert.deepEqual(snapshot.tabs.map((t) => t.url), ['https://a.example/', 'https://b.example/']);
  assert.equal(tabsPath('dev a/../x'), 'data/tabs/dev_a_.._x.enc');
  assert.equal(isSyncableTabUrl('https://ok.example/'), true);
  assert.equal(isSyncableTabUrl('chrome://extensions'), false);

  const hash1 = tabsSnapshotHash(snapshot);
  const sameLater = { ...snapshot, updatedAt: T + 9999 };
  assert.equal(tabsSnapshotHash(sameLater), hash1);
  const retitled = {
    ...snapshot,
    tabs: snapshot.tabs.map((t, i) => (i === 0 ? { ...t, title: 'Changed' } : t)),
  };
  assert.notEqual(tabsSnapshotHash(retitled), hash1);
});

test('verifyVaultKey accepts the correct raw key and rejects others', async () => {
  const { meta, keyBytes } = await createVault('a long enough passphrase', { iterations: 1000 });
  assert.equal(await verifyVaultKey(meta, keyBytes), true);
  assert.equal(await verifyVaultKey(meta, new Uint8Array(32).fill(1)), false);
  assert.equal(await verifyVaultKey({ format: 'nope' }, keyBytes), false);
});
