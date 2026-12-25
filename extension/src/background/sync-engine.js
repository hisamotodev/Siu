// Sync orchestration: pulls/merges/pushes encrypted files in the user's private
// GitHub repository. All payloads are encrypted client-side before upload.

import { stableStringify } from '../shared/canonical.js';
import { decryptJson, encryptJson, importAesKey } from '../shared/crypto.js';
import { isExcludedUrl, parseExcludedDomains } from '../shared/url-filter.js';
import {
  ChromeBookmarkStore,
  VirtualBookmarkStore,
  applyBookmarkStateToStore,
  emptyMapping,
  extractLocalBookmarks,
} from './bookmark-store.js';
import { DEVICES_PATH, normalizeDevices, updateDeviceRegistry } from './devices.js';
import {
  extensionsPath,
  fetchRemoteExtensions,
  pushOwnExtensions,
  storeUrlForExtension,
} from './extensions-sync.js';
import { GitHubClient } from './github.js';
import { getInbox, inboxPath, removeFromInbox, sendToInbox } from './inbox.js';
import {
  LocalHistoryStore,
  handleNativeHistoryRemoved,
  handleNativeVisited,
  historyApiAvailable,
  importNativeHistory,
} from './history-store.js';
import {
  computeUnifiedHistory,
  mergeShardWithLocal,
  removeDeviceFromShard,
  shardPathForIndex,
} from './history-sync.js';
import {
  DEFAULT_TOMBSTONE_TTL_MS,
  countBookmarks,
  diffLocalBookmarks,
  isRootGuid,
  mergeBookmarkStates,
} from './merge-bookmarks.js';
import * as store from './store.js';
import { fetchRemoteTabs, pushOwnTabs, tabsPath } from './tabs.js';
import { deleteAllDataFiles } from './vault.js';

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
    const publishDetails = async () => {
      const current = await store.getSyncStatus();
      await store.setSyncStatus({ details: { ...current.details, ...details } });
    };
    await publishDetails();

    const scopeOn = (name) => settings.scopes?.[name] !== false;
    if (wanted.has('bookmarks') && scopeOn('bookmarks')) {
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
      await publishDetails();
    }
    if (wanted.has('history') && scopeOn('history')) {
      const history = await syncHistory({ client, repo, key, cache, settings, force });
      result.history = history;
      details.history = history;
      await publishDetails();
    }
    if (wanted.has('tabs') && scopeOn('tabs')) {
      const tabs = await syncTabs({ client, repo, key, cache, settings });
      result.tabs = tabs;
      details.tabs = tabs;
      await publishDetails();
    }
    if (wanted.has('extensions') && scopeOn('extensions')) {
      const extensions = await syncExtensions({ client, repo, key, cache, settings });
      result.extensions = extensions;
      details.extensions = extensions;
      await publishDetails();
    }

    await store.saveFileCache(fileCacheObject);
    const duration = Date.now() - startedAt;
    const status = await store.setSyncStatus({
      state: 'ok',
      lastSyncAt: Date.now(),
      lastDurationMs: duration,
      lastError: '',
      lastErrorCode: '',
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
    let code = err?.code || '';
    let message = err?.message || String(err);
    if (err?.code === 'DECRYPT_FAILED') {
      code = 'PASSPHRASE_MISMATCH';
      message =
        '復号に失敗しました。別の端末でパスフレーズが変更された可能性があります。ロックを解除し直して新しいパスフレーズを入力してください（データが改ざんされた可能性もあります）。';
    }
    await store.setSyncStatus({
      state: 'error',
      lastError: message,
      lastErrorCode: code,
      lastErrorAt: Date.now(),
      lastDurationMs: Date.now() - startedAt,
      currentReason: '',
    });
    if (err?.code === 'DECRYPT_FAILED') throw new SyncError(message, code);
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
    const backup = await ensureDailyBookmarkBackup({ client, repo, key, cache, state: merged, now });
    return {
      source,
      changed: diff.changed,
      pushed,
      bookmarks: counts.bookmarks,
      folders: counts.folders,
      applied: applyStats,
      backup,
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
  const patterns = parseExcludedDomains(settings.excludedDomains);
  let pushed = 0;

  for (const index of dirty) {
    const rawBefore = await historyStore.getEntriesForShard(index);
    const before = rawBefore.filter((s) => !isExcludedUrl(s.url, patterns));
    const beforeKey = stableStringify(rawBefore);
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
  const patterns = parseExcludedDomains(settings.excludedDomains);
  const res = await pushOwnTabs({
    client,
    repo,
    key,
    cache,
    settings,
    tabsState,
    setTabsState: store.setTabsState,
    recentlyClosedSource: () => store.getRecentlyClosedTabs(),
    excludePatterns: patterns,
  });
  return {
    pushed: res.pushed,
    tabCount: res.snapshot.tabs.length,
    recentlyClosedCount: res.snapshot.recentlyClosed?.length || 0,
  };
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
  const patterns = parseExcludedDomains(settings.excludedDomains);
  const tabs = await fetchRemoteTabs({
    client,
    repo,
    key,
    ownDeviceId: settings.deviceId,
    cache,
    excludePatterns: patterns,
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
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const patterns = parseExcludedDomains(settings.excludedDomains);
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
  let entries = computeUnifiedHistory(shards).filter((entry) => !isExcludedUrl(entry.url, patterns));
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
  const beforeMapping = stableStringify(mapping);
  const extracted = await extractLocalBookmarks(bmStore, mapping);
  if (stableStringify(mapping) !== beforeMapping) {
    await store.setBookmarkSyncState({ source, snapshot: (await store.getBookmarkSyncState()).snapshot, mapping });
  }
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
  const bmState = await store.getBookmarkSyncState();
  const now = Date.now();
  const deleted = [];
  for (const node of Object.values(bmState.snapshot?.nodes || {})) {
    if (!node.deletedAt || now - node.deletedAt > DEFAULT_TOMBSTONE_TTL_MS) continue;
    deleted.push({
      guid: node.guid,
      title: node.title || (node.url || '(無題)'),
      url: node.url || null,
      parentGuid: node.parentGuid || null,
      deletedAt: node.deletedAt,
    });
  }
  deleted.sort((a, b) => b.deletedAt - a.deletedAt);
  return { source, canEdit: source === 'virtual', roots, deleted };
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
// Bookmark backups, restore, import/export helpers
// ---------------------------------------------------------------------------

export function dateKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

export function backupPath(date) {
  return `data/backups/bookmarks/${date}.enc`;
}

function liveBookmarkState(state) {
  const nodes = {};
  for (const [guid, node] of Object.entries(state?.nodes || {})) {
    if (!node.deletedAt) nodes[guid] = { ...node };
  }
  return { version: state?.version || 1, updatedAt: Date.now(), nodes };
}

const BACKUP_DIR = 'data/backups/bookmarks';
const MAX_BACKUPS = 30;

async function ensureDailyBookmarkBackup({ client, repo, key, cache, state, now = Date.now() }) {
  const date = dateKey(now);
  const path = backupPath(date);
  try {
    const existing = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
    if (existing) return { date, created: false };
    const envelope = await encryptJson(key, liveBookmarkState(state), path);
    await client.putFile(repo.owner, repo.name, path, {
      content: JSON.stringify(envelope),
      message: `Bookmark backup ${date}`,
      branch: repo.branch,
    });
    await invalidateCache(cache, repo, path);
    try {
      const files = (await client.listDir(repo.owner, repo.name, BACKUP_DIR, repo.branch)) || [];
      const sorted = files
        .filter((f) => f.type === 'file' && /^\d{4}-\d{2}-\d{2}\.enc$/.test(f.name))
        .sort((a, b) => b.name.localeCompare(a.name));
      for (const old of sorted.slice(MAX_BACKUPS)) {
        await client.deleteFile(repo.owner, repo.name, old.path, {
          message: 'Prune old bookmark backup',
          sha: old.sha,
          branch: repo.branch,
        });
      }
    } catch {
      // pruning is best-effort
    }
    return { date, created: true };
  } catch (err) {
    if (err?.code === 'CONFLICT') return { date, created: false };
    return { date, created: false, error: err?.message || String(err) };
  }
}

export async function listBookmarkBackups() {
  const { repo, key } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const files = (await client.listDir(repo.owner, repo.name, BACKUP_DIR, repo.branch)) || [];
  const out = [];
  for (const file of files
    .filter((f) => f.type === 'file' && /^\d{4}-\d{2}-\d{2}\.enc$/.test(f.name))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const date = file.name.replace(/\.enc$/, '');
    let bookmarks = 0;
    let folders = 0;
    try {
      const fetched = await client.getFile(repo.owner, repo.name, file.path, { ref: repo.branch, cache });
      if (fetched) {
        const state = await decryptJson(key, parseEnvelope(fetched.content, file.path), file.path);
        const counts = countBookmarks(state);
        bookmarks = counts.bookmarks;
        folders = counts.folders;
      }
    } catch {
      // keep entry with zero counts
    }
    out.push({ date, path: file.path, size: file.size || 0, bookmarks, folders });
  }
  await store.saveFileCache(cacheObject);
  return out.reverse();
}

async function writeMergedBookmarks({ client, repo, key, cache, now, message, buildLocalDoc }) {
  let merged = null;
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fetched = await client.getFile(repo.owner, repo.name, BOOKMARKS_PATH, {
        ref: repo.branch,
        cache,
      });
      let remote = null;
      if (fetched) {
        remote = await decryptJson(key, parseEnvelope(fetched.content, BOOKMARKS_PATH), BOOKMARKS_PATH);
      }
      const localDoc = typeof buildLocalDoc === 'function' ? buildLocalDoc(remote) : buildLocalDoc;
      merged = mergeBookmarkStates(remote, localDoc, { now });
      const needsPush =
        !remote || stableStringify(remote.nodes || {}) !== stableStringify(merged.nodes);
      if (needsPush) {
        const envelope = await encryptJson(key, merged, BOOKMARKS_PATH);
        await client.putFile(repo.owner, repo.name, BOOKMARKS_PATH, {
          content: JSON.stringify(envelope),
          message,
          sha: fetched?.sha,
          branch: repo.branch,
        });
        await invalidateCache(cache, repo, BOOKMARKS_PATH);
      }
      return merged;
    } catch (err) {
      lastError = err;
      if (err?.code !== 'CONFLICT') throw err;
      await invalidateCache(cache, repo, BOOKMARKS_PATH);
    }
  }
  throw lastError || new SyncError('ブックマークの更新に失敗しました。');
}

async function applyMergedBookmarksToLocal(merged) {
  const { source, bmStore, mapping } = await loadBookmarkContext();
  const extracted = await extractLocalBookmarks(bmStore, mapping);
  const stats = await applyBookmarkStateToStore(merged, bmStore, mapping, {
    rootsSupported: extracted.rootsSupported,
  });
  await store.setBookmarkSyncState({ source, snapshot: merged, mapping });
  return stats;
}

export async function restoreDeletedBookmark({ guid }) {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const bmState = await store.getBookmarkSyncState();
  const nodesSnap = bmState.snapshot?.nodes || {};
  const tomb = nodesSnap[guid];
  if (!tomb || !tomb.deletedAt) {
    throw new SyncError('削除されたブックマークが見つかりません。', 'NOT_FOUND');
  }
  const now = Date.now();
  let parentGuid = tomb.parentGuid;
  const parentNode = parentGuid ? nodesSnap[parentGuid] : null;
  if (!parentGuid || !parentNode || parentNode.deletedAt || parentNode.url) {
    parentGuid = tomb.url ? 'root:bar' : 'root:other';
  }
  const restored = {
    ...tomb,
    guid,
    parentGuid,
    deletedAt: null,
    updatedAt: now,
    updatedBy: settings.deviceId,
    order: typeof tomb.order === 'number' && tomb.order > 0 ? tomb.order : 1024,
  };
  const localDoc = { version: 1, updatedAt: now, nodes: {} };
  for (const [g, n] of Object.entries(nodesSnap)) localDoc.nodes[g] = { ...n };
  localDoc.nodes[guid] = restored;
  const merged = await writeMergedBookmarks({
    client,
    repo,
    key,
    cache,
    now,
    message: 'Restore deleted bookmark',
    buildLocalDoc: localDoc,
  });
  const stats = await applyMergedBookmarksToLocal(merged);
  await store.saveFileCache(cacheObject);
  return { ok: true, applied: stats, bookmarks: countBookmarks(merged).bookmarks };
}

export async function restoreBookmarkBackup({ path }) {
  if (!/^data\/backups\/bookmarks\/\d{4}-\d{2}-\d{2}\.enc$/.test(String(path || ''))) {
    throw new SyncError('バックアップの指定が不正です。', 'BAD_BACKUP');
  }
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const backupFile = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
  if (!backupFile) throw new SyncError('バックアップが見つかりません。', 'NOT_FOUND');
  const backupState = await decryptJson(key, parseEnvelope(backupFile.content, path), path);
  const now = Date.now();
  const liveNodes = {};
  for (const [guid, node] of Object.entries(backupState.nodes || {})) {
    if (node.deletedAt) continue;
    liveNodes[guid] = isRootGuid(guid)
      ? { ...node }
      : { ...node, updatedAt: now, updatedBy: settings.deviceId, deletedAt: null };
  }
  const merged = await writeMergedBookmarks({
    client,
    repo,
    key,
    cache,
    now,
    message: `Restore bookmarks from ${path}`,
    buildLocalDoc: (remote) => {
      const nodes = { ...liveNodes };
      for (const [guid, node] of Object.entries(remote?.nodes || {})) {
        if (node.deletedAt || nodes[guid] || isRootGuid(guid)) continue;
        nodes[guid] = {
          guid,
          parentGuid: node.parentGuid ?? null,
          title: node.title ?? '',
          url: node.url || null,
          dateAdded: node.dateAdded || 0,
          order: typeof node.order === 'number' ? node.order : 0,
          updatedAt: now,
          updatedBy: settings.deviceId,
          deletedAt: now,
        };
      }
      return { version: 1, updatedAt: now, nodes };
    },
  });
  const stats = await applyMergedBookmarksToLocal(merged);
  await store.saveFileCache(cacheObject);
  return { ok: true, applied: stats, bookmarks: countBookmarks(merged).bookmarks };
}

export async function importBookmarks({ parentGuid, items }) {
  const { source, bmStore, mapping } = await loadBookmarkContext();
  await extractLocalBookmarks(bmStore, mapping);
  const parentLocalId = mapping.guidToLocal[parentGuid];
  if (!parentLocalId) throw new SyncError('インポート先のフォルダが見つかりません。', 'BAD_PARENT');
  let imported = 0;
  let folders = 0;
  const addItems = async (parentId, list, depth) => {
    if (depth > 20) return;
    for (const item of list || []) {
      if (imported + folders >= 5000) return;
      if (item?.type === 'folder') {
        const created = await bmStore.create({
          parentId,
          title: String(item.title || 'Folder').slice(0, 300),
        });
        folders += 1;
        await addItems(String(created.id), item.children, depth + 1);
      } else if (item?.type === 'bookmark' && /^https?:\/\//i.test(item.url || '')) {
        await bmStore.create({
          parentId,
          title: String(item.title || item.url).slice(0, 300),
          url: item.url,
        });
        imported += 1;
      }
    }
  };
  await addItems(parentLocalId, items, 0);
  const state = await store.getBookmarkSyncState();
  await store.setBookmarkSyncState({ source, snapshot: state.snapshot, mapping });
  return { imported, folders };
}

/** Import history entries (e.g. from a JSON export) as this device's sources. */
export async function importHistoryEntries({ entries }) {
  const historyStore = makeHistoryStore();
  await historyStore.init();
  const items = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && /^https?:\/\//i.test(entry.url || ''))
    .slice(0, 20000)
    .map((entry) => ({
      url: entry.url,
      title: String(entry.title || entry.url).slice(0, 300),
      lastVisitTime: Number(entry.lastVisitTime) || Date.now(),
      visitCount: Math.max(1, Number(entry.visitCount) || 1),
      typedCount: Math.max(0, Number(entry.typedCount) || 0),
    }));
  const imported = await historyStore.importItems(items, {
    full: false,
    now: Date.now(),
    updateIncremental: false,
  });
  return { imported };
}

// ---------------------------------------------------------------------------
// Send tab to device / inbox
// ---------------------------------------------------------------------------

export async function getInboxForUi() {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const patterns = parseExcludedDomains(settings.excludedDomains);
  const items = await getInbox({
    client,
    repo,
    key,
    cache,
    deviceId: settings.deviceId,
    excludePatterns: patterns,
  });
  await store.saveFileCache(cacheObject);
  const devices = await store.getDevicesCache();
  return {
    items,
    devices: Object.values(devices)
      .filter((d) => d.id && d.id !== settings.deviceId)
      .map((d) => ({ id: d.id, name: d.name || d.id.slice(0, 8) })),
  };
}

export async function sendTabToDevice({ targetDeviceId, url, title }) {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const target = String(targetDeviceId || '');
  if (!target || target === settings.deviceId) {
    throw new SyncError('送信先の端末を選択してください。', 'BAD_TARGET');
  }
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const item = await sendToInbox({
    client,
    repo,
    key,
    cache,
    targetDeviceId: target,
    fromDevice: { id: settings.deviceId, name: settings.deviceName },
    url,
    title,
  });
  await store.saveFileCache(cacheObject);
  return item;
}

export async function removeInboxItem({ itemId }) {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  const ok = await removeFromInbox({
    client,
    repo,
    key,
    cache,
    deviceId: settings.deviceId,
    itemId: String(itemId || ''),
  });
  await store.saveFileCache(cacheObject);
  return ok;
}

// ---------------------------------------------------------------------------
// Device / cloud data management
// ---------------------------------------------------------------------------

export async function removeDevice({ deviceId }) {
  const { repo, key, settings } = await buildContext({ requireUnlocked: true });
  const id = String(deviceId || '');
  if (!id || id === settings.deviceId) {
    throw new SyncError('この端末自身は削除できません。', 'BAD_DEVICE');
  }
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const cacheObject = await store.loadFileCache();
  const cache = store.makeCacheAdapter(cacheObject);
  let deletedFiles = 0;
  for (const path of [tabsPath(id), extensionsPath(id), inboxPath(id)]) {
    const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch });
    if (!fetched) continue;
    await client.deleteFile(repo.owner, repo.name, path, {
      message: 'Remove device data',
      sha: fetched.sha,
      branch: repo.branch,
    });
    await invalidateCache(cache, repo, path);
    deletedFiles += 1;
  }
  const files = (await client.listDir(repo.owner, repo.name, HISTORY_DIR, repo.branch)) || [];
  for (const file of files) {
    if (file.type !== 'file' || !/^shard-\d+\.enc$/.test(file.name)) continue;
    const path = `${HISTORY_DIR}/${file.name}`;
    const index = Number(file.name.match(/shard-(\d+)\.enc/)[1]);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
        if (!fetched) break;
        const shard = await decryptJson(key, parseEnvelope(fetched.content, path), path);
        const res = removeDeviceFromShard(shard, id, index);
        if (!res.changed) break;
        const envelope = await encryptJson(key, res.shard, path);
        await client.putFile(repo.owner, repo.name, path, {
          content: JSON.stringify(envelope),
          message: 'Remove device data',
          sha: fetched.sha,
          branch: repo.branch,
        });
        await invalidateCache(cache, repo, path);
        break;
      } catch (err) {
        if (err?.code !== 'CONFLICT') throw err;
        await invalidateCache(cache, repo, path);
      }
    }
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fetched = await client.getFile(repo.owner, repo.name, DEVICES_PATH, {
        ref: repo.branch,
        cache,
      });
      if (!fetched) break;
      const raw = await decryptJson(key, parseEnvelope(fetched.content, DEVICES_PATH), DEVICES_PATH);
      const normalized = normalizeDevices(raw);
      if (!normalized.devices[id]) break;
      delete normalized.devices[id];
      const envelope = await encryptJson(key, normalized, DEVICES_PATH);
      await client.putFile(repo.owner, repo.name, DEVICES_PATH, {
        content: JSON.stringify(envelope),
        message: 'Remove device from registry',
        sha: fetched.sha,
        branch: repo.branch,
      });
      await invalidateCache(cache, repo, DEVICES_PATH);
      break;
    } catch (err) {
      if (err?.code !== 'CONFLICT') throw err;
      await invalidateCache(cache, repo, DEVICES_PATH);
    }
  }
  const cached = await store.getDevicesCache();
  if (cached[id]) {
    delete cached[id];
    await store.setDevicesCache(cached);
  }
  await store.saveFileCache(cacheObject);
  return { removed: true, deviceId: id, deletedFiles };
}

export async function resetCloudData() {
  const { repo } = await buildContext({ requireUnlocked: true });
  const client = new GitHubClient({ token: (await store.getAuth()).token });
  const deleted = await deleteAllDataFiles(client, repo);
  await store.removeKey(chrome.storage.local, 'fileCache');
  await store.removeKey(chrome.storage.local, 'devicesCache');
  await store.removeKey(chrome.storage.local, 'tabsState');
  await store.removeKey(chrome.storage.local, 'extensionsState');
  await store.resetBookmarkSnapshot();
  await markAllHistoryDirty();
  await store.setSyncStatus({
    state: 'idle',
    lastSyncAt: 0,
    lastError: '',
    lastErrorAt: 0,
    lastDurationMs: 0,
    details: {},
  });
  return { deleted };
}

/** Fast local search used by the omnibox (synced bookmarks + this device's history). */
export async function searchLocalIndex(query) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const results = [];
  const seen = new Set();
  const { source, bmStore, mapping } = await loadBookmarkContext();
  const beforeMapping = stableStringify(mapping);
  const extracted = await extractLocalBookmarks(bmStore, mapping);
  if (stableStringify(mapping) !== beforeMapping) {
    await store.setBookmarkSyncState({
      source,
      snapshot: (await store.getBookmarkSyncState()).snapshot,
      mapping,
    });
  }
  for (const node of extracted.nodes) {
    if (!node.url || seen.has(node.url)) continue;
    const hay = `${node.title || ''} ${node.url}`.toLowerCase();
    if (terms.every((t) => hay.includes(t))) {
      seen.add(node.url);
      results.push({ url: node.url, title: node.title || node.url, source: 'bookmark' });
      if (results.length >= 8) break;
    }
  }
  if (results.length < 8) {
    const historyStore = makeHistoryStore();
    await historyStore.init();
    const settings = await store.getSettings();
    const patterns = parseExcludedDomains(settings.excludedDomains);
    for (const [url, entry] of Object.entries(historyStore.entries || {})) {
      if (results.length >= 8) break;
      if (seen.has(url) || isExcludedUrl(url, patterns)) continue;
      const hay = `${entry.title || ''} ${url}`.toLowerCase();
      if (terms.every((t) => hay.includes(t))) {
        seen.add(url);
        results.push({ url, title: entry.title || url, source: 'history' });
      }
    }
  }
  return results;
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
