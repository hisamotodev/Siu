// Sync orchestration: pulls/merges/pushes encrypted files in the user's private
// GitHub repository. All payloads are encrypted client-side before upload.

import { stableStringify } from '../shared/canonical.js';
import { decryptJson, encryptJson, importAesKey } from '../shared/crypto.js';
import {
  ChromeBookmarkStore,
  VirtualBookmarkStore,
  applyBookmarkStateToStore,
  emptyMapping,
  extractLocalBookmarks,
} from './bookmark-store.js';
import { updateDeviceRegistry } from './devices.js';
import {
  fetchRemoteExtensions,
  pushOwnExtensions,
  storeUrlForExtension,
} from './extensions-sync.js';
import { GitHubClient } from './github.js';
import {
  LocalHistoryStore,
  handleNativeHistoryRemoved,
  handleNativeVisited,
  historyApiAvailable,
  importNativeHistory,
} from './history-store.js';
import { computeUnifiedHistory, mergeShardWithLocal, shardPathForIndex } from './history-sync.js';
import { countBookmarks, diffLocalBookmarks, mergeBookmarkStates } from './merge-bookmarks.js';
import * as store from './store.js';
import { fetchRemoteTabs, pushOwnTabs } from './tabs.js';

export const BOOKMARKS_PATH = 'data/bookmarks.enc';
export const HISTORY_DIR = 'data/history';
export const ALL_SCOPES = ['bookmarks', 'history', 'tabs', 'extensions'];

export class SyncError extends Error {
  constructor(message, code = 'SYNC_ERROR') {
    super(message);
    this.name = 'SyncError';
    this.code = code;
  }
}

let inflight = null;
let queuedScopes = null;

/**
 * Run sync (serialised). Concurrent callers share the in-flight promise; when
 * additional scopes are requested while running, one follow-up sync is queued.
 */
export function runSync(options = {}) {
  if (inflight) {
    const scopes = options.scopes || ALL_SCOPES;
    queuedScopes = queuedScopes ? [...new Set([...queuedScopes, ...scopes])] : [...scopes];
    return inflight;
  }
  inflight = (async () => {
    try {
      let result = await doSync(options);
      while (queuedScopes) {
        const scopes = queuedScopes;
        queuedScopes = null;
        result = await doSync({ ...options, scopes });
      }
      return result;
    } finally {
      inflight = null;
      queuedScopes = null;
    }
  })();
  return inflight;
}

export function isSyncing() {
  return inflight !== null;
}

async function buildContext({ requireUnlocked = true } = {}) {
  const auth = await store.getAuth();
  if (!auth?.token) throw new SyncError('GitHub にサインインしてください。', 'NO_AUTH');
  const repo = await store.getRepoRef();
  if (!repo?.owner || !repo?.name) {
    throw new SyncError('同期リポジトリを接続してください。', 'NO_REPO');
  }
  const settings = await store.getSettings();
  let key = null;
  if (requireUnlocked) {
    const keyBytes = await store.getVaultKeyBytes();
    if (!keyBytes) {
      throw new SyncError('保管庫がロックされています。パスフレーズで解除してください。', 'LOCKED');
    }
    key = await importAesKey(keyBytes);
  }
  return { auth, repo, settings, key };
}

async function doSync({ scopes = ALL_SCOPES, force = false, reason = 'manual' } = {}) {
  const startedAt = Date.now();
  const wanted = new Set(scopes.length ? scopes : ALL_SCOPES);
  await store.setSyncStatus({ state: 'syncing', currentReason: reason });
  let fileCacheObject = null;
  try {
    const ctx = await buildContext({ requireUnlocked: true });
    const { auth, repo, settings, key } = ctx;
    const client = new GitHubClient({ token: auth.token });
    fileCacheObject = await store.loadFileCache();
    const cache = store.makeCacheAdapter(fileCacheObject);

    const details = {};
    const result = {};

    // Device registry (also refreshes the cached device names for the UI).
    const deviceResult = await updateDeviceRegistry({
      client,
      repo,
      key,
      cache,
      device: {
        id: settings.deviceId,
        name: settings.deviceName,
        platform: store.detectPlatform(),
      },
    });
    await store.setDevicesCache(deviceResult.devices);
    details.devices = { changed: deviceResult.changed };

    if (wanted.has('bookmarks')) {
      const bookmarks = await syncBookmarks({
        client,
        repo,
        key,
        cache,
        settings,
        force,
      });
      result.bookmarks = bookmarks;
      details.bookmarks = bookmarks;
    }
    if (wanted.has('history')) {
      const history = await syncHistory({ client, repo, key, cache, settings, force });
      result.history = history;
      details.history = history;
    }
    if (wanted.has('tabs')) {
      const tabs = await syncTabs({ client, repo, key, cache, settings });
      result.tabs = tabs;
      details.tabs = tabs;
    }
    if (wanted.has('extensions')) {
      const extensions = await syncExtensions({ client, repo, key, cache, settings });
      result.extensions = extensions;
      details.extensions = extensions;
    }

    await store.saveFileCache(fileCacheObject);
    const duration = Date.now() - startedAt;
    const status = await store.setSyncStatus({
      state: 'ok',
      lastSyncAt: Date.now(),
      lastDurationMs: duration,
      lastError: '',
      lastErrorAt: 0,
      currentReason: '',
      details: { ...(await store.getSyncStatus()).details, ...details },
    });
    return { ok: true, status, result };
  } catch (err) {
    if (fileCacheObject) {
      try {
        await store.saveFileCache(fileCacheObject);
      } catch {
        // ignore cache persist failures
      }
    }
    const message = err?.message || String(err);
    await store.setSyncStatus({
      state: 'error',
      lastError: message,
      lastErrorAt: Date.now(),
      lastDurationMs: Date.now() - startedAt,
      currentReason: '',
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------

async function makeBookmarkStore(source) {
  if (source === 'native') return new ChromeBookmarkStore();
  return new VirtualBookmarkStore({
    async load() {
      const result = await chrome.storage.local.get('virtualBookmarks');
      return result.virtualBookmarks || null;
    },
    async save(data) {
      await chrome.storage.local.set({ virtualBookmarks: data });
    },
  });
}

function bookmarkSource() {
  return ChromeBookmarkStore.isAvailable() ? 'native' : 'virtual';
}

async function loadBookmarkContext() {
  const source = bookmarkSource();
  let state = await store.getBookmarkSyncState();
  if (state.source && state.source !== source) {
    // Platform capability changed (e.g. different browser build): start fresh.
    state = { source, snapshot: null, mapping: emptyMapping() };
  }
  const bmStore = await makeBookmarkStore(source);
  const mapping = state.mapping || emptyMapping();
  return { source, state, bmStore, mapping };
}

async function syncBookmarks({ client, repo, key, cache, settings, force }) {
  const { source, state, bmStore, mapping } = await loadBookmarkContext();
  const now = Date.now();
  let snapshot = state.snapshot;
  let extracted;
  let diff;
  let merged;
  let pushed = false;

  try {
    extracted = await extractLocalBookmarks(bmStore, mapping);
    diff = diffLocalBookmarks(snapshot, extracted.nodes, {
      now,
      deviceId: settings.deviceId,
      rootsSupported: extracted.rootsSupported,
    });

    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const fetched = await client.getFile(repo.owner, repo.name, BOOKMARKS_PATH, {
          ref: repo.branch,
          cache,
        });
        let remote = null;
        if (fetched) {
          const envelope = parseEnvelope(fetched.content, BOOKMARKS_PATH);
          remote = await decryptJson(key, envelope, BOOKMARKS_PATH);
        }
        merged = mergeBookmarkStates(remote, diff.state, { now });
        const remoteNodes = stableStringify(remote?.nodes || {});
        const mergedNodes = stableStringify(merged.nodes);
        const needsPush = !remote || remoteNodes !== mergedNodes;
        if (needsPush) {
          const envelope = await encryptJson(key, merged, BOOKMARKS_PATH);
          await client.putFile(repo.owner, repo.name, BOOKMARKS_PATH, {
            content: JSON.stringify(envelope),
            message: force ? 'Sync bookmarks (forced)' : 'Sync bookmarks',
            sha: fetched?.sha,
            branch: repo.branch,
          });
          await invalidateCache(cache, repo, BOOKMARKS_PATH);
          pushed = true;
        }
        break;
      } catch (err) {
        lastError = err;
        if (err?.code !== 'CONFLICT') throw err;
        await invalidateCache(cache, repo, BOOKMARKS_PATH);
      }
    }
    if (!merged) throw lastError || new SyncError('ブックマークの同期に失敗しました。');

    const applyStats = await applyBookmarkStateToStore(merged, bmStore, mapping, {
      rootsSupported: extracted.rootsSupported,
    });
    snapshot = merged;
    await store.setBookmarkSyncState({ source, snapshot, mapping });
    const counts = countBookmarks(merged);
    return {
      source,
      changed: diff.changed,
      pushed,
      bookmarks: counts.bookmarks,
      folders: counts.folders,
      applied: applyStats,
    };
  } catch (err) {
    // Persist freshly allocated guids/mapping even if the sync failed.
    try {
      await store.setBookmarkSyncState({ source, snapshot, mapping });
    } catch {
      // ignore
    }
    throw err;
  }
}

function parseEnvelope(text, path) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') throw new Error('bad envelope');
    return parsed;
  } catch {
    throw new SyncError(`${path} の形式が不正です（データが壊れている可能性があります）。`, 'BAD_FILE');
  }
}

async function invalidateCache(cache, repo, path) {
  if (!cache) return;
  await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export function makeHistoryStore() {
  return new LocalHistoryStore({
    async load() {
      return store.getHistorySyncState();
    },
    async save(state) {
      await store.setHistorySyncState(state);
    },
  });
}

async function syncHistory({ client, repo, key, cache, settings, force }) {
  const native = historyApiAvailable();
  const historyStore = makeHistoryStore();
  const state = await historyStore.init();
  let imported = 0;
  if (native) {
    const res = await importNativeHistory(chrome.history, historyStore, {
      full: force || !state.fullImportAt || state.mode !== 'native',
    });
    imported = res.imported;
  } else if (state.mode !== 'tracker') {
    await historyStore.setMeta({ mode: 'tracker' });
    await historyStore.markAllDirty();
  }

  const dirty = await historyStore.getDirtyShards();
  const synced = [];
  const stillDirty = new Set();
  let pushed = 0;

  for (const index of dirty) {
    const before = await historyStore.getEntriesForShard(index);
    const beforeKey = stableStringify(before);
    const path = shardPathForIndex(index);
    let done = false;
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const fetched = await client.getFile(repo.owner, repo.name, path, {
          ref: repo.branch,
          cache,
        });
        let remoteShard = null;
        if (fetched) {
          remoteShard = await decryptJson(key, parseEnvelope(fetched.content, path), path);
        }
        const { shard, changed } = mergeShardWithLocal(remoteShard, before, settings.deviceId, index);
        if (changed) {
          const envelope = await encryptJson(key, shard, path);
          await client.putFile(repo.owner, repo.name, path, {
            content: JSON.stringify(envelope),
            message: force ? 'Sync history shard (forced)' : 'Sync history shard',
            sha: fetched?.sha,
            branch: repo.branch,
          });
          await invalidateCache(cache, repo, path);
          pushed += 1;
        }
        done = true;
        break;
      } catch (err) {
        lastError = err;
        if (err?.code !== 'CONFLICT') throw err;
        await invalidateCache(cache, repo, path);
      }
    }
    if (!done) throw lastError || new SyncError('履歴の同期に失敗しました。');

    // If local history changed while this shard was being uploaded, keep it
    // dirty so the change is pushed by the next sync.
    const after = await historyStore.getEntriesForShard(index);
    if (stableStringify(after) === beforeKey) synced.push(index);
    else stillDirty.add(index);
  }

  if (synced.length > 0) await historyStore.clearDirtyShards(synced);
  if (stillDirty.size > 0) await historyStore.markShardsDirty([...stillDirty]);

  return { mode: native ? 'native' : 'tracker', imported, dirtyShards: dirty.length, pushed };
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

async function syncTabs({ client, repo, key, cache, settings }) {
  const tabsState = await store.getTabsState();
  const res = await pushOwnTabs({
    client,
    repo,
    key,
    cache,
    settings,
    tabsState,
    setTabsState: store.setTabsState,
  });
  return { pushed: res.pushed, tabCount: res.snapshot.tabs.length };
}

// ---------------------------------------------------------------------------
// Extensions inventory (optional "management" permission)
// ---------------------------------------------------------------------------

async function syncExtensions({ client, repo, key, cache, settings }) {
  const managementApi = globalThis.chrome?.management;
  const extensionsState = await store.getExtensionsState();
  const res = await pushOwnExtensions({
    client,
    repo,
    key,
    cache,
    settings,
    extensionsState,
    setExtensionsState: store.setExtensionsState,
    managementApi,
    selfId: globalThis.chrome?.runtime?.id || '',
  });
  if (!res.supported) return { supported: false, pushed: false, extensionCount: 0 };
  return {
    supported: true,
    pushed: res.pushed,
    extensionCount: res.snapshot?.extensions?.length || 0,
  };
}

// ---------------------------------------------------------------------------
// Read APIs for the UI (through the service worker)
// ---------------------------------------------------------------------------

export async function getRemoteTabs() {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const tabs = await fetchRemoteTabs({
    client,
    repo,
    key,
    ownDeviceId: settings.deviceId,
    cache,
  });
  await store.saveFileCache(cacheObject);
  const devices = await store.getDevicesCache();
  return tabs.map((device) => ({
    ...device,
    deviceName:
      devices[device.deviceId]?.name || device.deviceName || device.deviceId.slice(0, 8),
  }));
}

export async function getUnifiedHistory({ query = '', limit = 0 } = {}) {
  const { repo, key } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const files = await client.listDir(repo.owner, repo.name, HISTORY_DIR, repo.branch);
  const shards = [];
  for (const file of files || []) {
    if (file.type !== 'file' || !/^shard-\d+\.enc$/.test(file.name)) continue;
    const path = `${HISTORY_DIR}/${file.name}`;
    try {
      const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
      if (!fetched) continue;
      const shard = await decryptJson(key, parseEnvelope(fetched.content, path), path);
      shards.push(shard);
    } catch (err) {
      if (err?.code === 'DECRYPT_FAILED') continue;
      if (err?.code === 'NOT_FOUND') continue;
      throw err;
    }
  }
  await store.saveFileCache(cacheObject);
  const devices = await store.getDevicesCache();
  let entries = computeUnifiedHistory(shards);
  const terms = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length > 0) {
    entries = entries.filter((entry) => {
      const haystack = `${entry.title} ${entry.url}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }
  const total = entries.length;
  if (limit > 0) entries = entries.slice(0, limit);
  return {
    total,
    entries: entries.map((entry) => ({
      ...entry,
      deviceNames: entry.devices.map((id) => devices[id]?.name || id.slice(0, 8)),
    })),
  };
}

export async function getRemoteExtensions() {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const devices = await fetchRemoteExtensions({
    client,
    repo,
    key,
    ownDeviceId: settings.deviceId,
    cache,
  });
  await store.saveFileCache(cacheObject);
  const known = await store.getDevicesCache();
  return devices.map((device) => ({
    ...device,
    deviceName:
      known[device.deviceId]?.name || device.deviceName || device.deviceId.slice(0, 8),
    extensions: device.extensions.map((ext) => ({
      ...ext,
      storeUrl: storeUrlForExtension(ext),
    })),
  }));
}

export async function getBookmarkTreeForUi() {
  const { source, bmStore, mapping } = await loadBookmarkContext();
  const extracted = await extractLocalBookmarks(bmStore, mapping);
  await store.setBookmarkSyncState({ source, snapshot: (await store.getBookmarkSyncState()).snapshot, mapping });
  const tree = await bmStore.getTree();
  const rootChildren = tree?.children || [];
  const roots = [];
  for (let i = 0; i < rootChildren.length && i < 3; i += 1) {
    const rootChild = rootChildren[i];
    const build = (node) => {
      const guid = mapping.localToGuid[String(node.id)] || '';
      return {
        guid,
        localId: String(node.id),
        title: node.title || '',
        url: node.url || null,
        children: node.url ? undefined : (node.children || []).map(build),
      };
    };
    roots.push({
      guid: mapping.localToGuid[String(rootChild.id)] || '',
      localId: String(rootChild.id),
      title: rootChild.title || '',
      url: null,
      children: (rootChild.children || []).map(build),
    });
  }
  return { source, canEdit: source === 'virtual', roots };
}

function virtualAdapter() {
  return {
    async load() {
      const result = await chrome.storage.local.get('virtualBookmarks');
      return result.virtualBookmarks || null;
    },
    async save(data) {
      await chrome.storage.local.set({ virtualBookmarks: data });
    },
  };
}

async function requireVirtualStore() {
  if (bookmarkSource() !== 'virtual') {
    throw new SyncError(
      'この端末ではブラウザ標準のブックマーク API が使えるため、ブックマークはブラウザ側で編集してください。',
      'NOT_VIRTUAL',
    );
  }
  const state = await store.getBookmarkSyncState();
  const bmStore = new VirtualBookmarkStore(virtualAdapter());
  const mapping = state.mapping || emptyMapping();
  await extractLocalBookmarks(bmStore, mapping);
  await store.setBookmarkSyncState({ source: 'virtual', snapshot: state.snapshot, mapping });
  return { bmStore, mapping };
}

export async function addVirtualBookmark({ parentGuid, title, url }) {
  if (!/^https?:\/\//i.test(String(url || ''))) {
    throw new SyncError('URL は http:// または https:// で始まる必要があります。', 'BAD_URL');
  }
  const { bmStore, mapping } = await requireVirtualStore();
  const parentLocalId = mapping.guidToLocal[parentGuid];
  if (!parentLocalId) throw new SyncError('追加先のフォルダが見つかりません。', 'BAD_PARENT');
  return bmStore.create({ parentId: parentLocalId, title: String(title || url), url });
}

export async function addVirtualFolder({ parentGuid, title }) {
  const { bmStore, mapping } = await requireVirtualStore();
  const parentLocalId = mapping.guidToLocal[parentGuid];
  if (!parentLocalId) throw new SyncError('追加先のフォルダが見つかりません。', 'BAD_PARENT');
  return bmStore.create({ parentId: parentLocalId, title: String(title || '新しいフォルダ') });
}

export async function removeVirtualBookmark({ guid }) {
  const { bmStore, mapping } = await requireVirtualStore();
  const localId = mapping.guidToLocal[guid];
  if (!localId) throw new SyncError('ブックマークが見つかりません。', 'NOT_FOUND');
  await bmStore.remove(localId);
  delete mapping.guidToLocal[guid];
  delete mapping.localToGuid[localId];
  const state = await store.getBookmarkSyncState();
  await store.setBookmarkSyncState({ ...state, mapping });
}

// ---------------------------------------------------------------------------
// Event helpers (called from the service worker)
// ---------------------------------------------------------------------------

export async function recordTrackedVisit({ url, title, increment = true, lastVisitTime }) {
  const historyStore = makeHistoryStore();
  await historyStore.recordTrackedVisit({ url, title, increment, lastVisitTime });
}

export async function onNativeHistoryVisited(item) {
  const historyStore = makeHistoryStore();
  await handleNativeVisited(historyStore, item);
}

export async function onNativeHistoryRemoved(removed) {
  const historyStore = makeHistoryStore();
  await handleNativeHistoryRemoved(historyStore, removed);
}

export async function markAllHistoryDirty() {
  const historyStore = makeHistoryStore();
  await historyStore.markAllDirty();
}

export async function resetBookmarkSyncForNewVault() {
  await store.resetBookmarkSnapshot();
  await store.setSyncStatus({ lastSyncAt: 0, details: {} });
}

export function getCapabilities() {
  return {
    nativeBookmarks: ChromeBookmarkStore.isAvailable(),
    nativeHistory: historyApiAvailable(),
    tabs: Boolean(globalThis.chrome?.tabs),
    management: Boolean(
      globalThis.chrome?.management &&
        typeof globalThis.chrome.management.getAll === 'function',
    ),
  };
}
