// chrome.storage helpers: settings, auth, vault key cache, sync status, local
// caches. All state lives in chrome.storage.local (settings/data) and
// chrome.storage.session (decrypted vault key for the current browser session)
// — never in chrome.storage.sync.

import { base64ToBytes, bytesToBase64, randomId } from '../shared/bytes.js';
import { DEFAULT_REPO_NAME } from './github.js';

export const DEFAULT_SCOPES = {
  bookmarks: true,
  history: true,
  tabs: true,
  extensions: true,
};

export const DEFAULT_SETTINGS = {
  repoName: DEFAULT_REPO_NAME,
  autoSync: true,
  syncIntervalMinutes: 5,
  rememberKey: false,
  autoLockMinutes: 0,
  excludedDomains: [],
  scopes: { ...DEFAULT_SCOPES },
  deviceId: '',
  deviceName: '',
};

export const DEFAULT_SYNC_STATUS = {
  state: 'idle',
  lastSyncAt: 0,
  lastError: '',
  lastErrorCode: '',
  lastErrorAt: 0,
  lastDurationMs: 0,
  details: {},
};

function localArea() {
  return chrome.storage.local;
}

function sessionArea() {
  return chrome.storage.session;
}

export async function getKey(area, key, fallback = undefined) {
  const result = await area.get(key);
  return result[key] === undefined ? fallback : result[key];
}

export async function setKey(area, key, value) {
  await area.set({ [key]: value });
}

export async function removeKey(area, key) {
  await area.remove(key);
}

export function detectPlatform() {
  const ua = globalThis.navigator?.userAgent || '';
  const platform = globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '';
  if (/android/i.test(ua)) return 'Android';
  if (/win/i.test(platform + ua)) return 'Windows';
  if (/mac/i.test(platform + ua)) return 'macOS';
  if (/linux/i.test(platform + ua)) return 'Linux';
  return 'Unknown';
}

export function defaultDeviceName() {
  const ua = globalThis.navigator?.userAgent || '';
  let browser = 'Chromium';
  if (/Titanium/i.test(ua)) browser = 'Titanium';
  else if (/Helium/i.test(ua)) browser = 'Helium';
  return `${browser} (${detectPlatform()})`;
}

export async function getSettings() {
  const stored = (await getKey(localArea(), 'settings', {})) || {};
  const settings = {
    ...DEFAULT_SETTINGS,
    ...stored,
    scopes: { ...DEFAULT_SCOPES, ...(stored.scopes || {}) },
    excludedDomains: Array.isArray(stored.excludedDomains) ? stored.excludedDomains : [],
  };
  let dirty = false;
  if (!settings.deviceId) {
    settings.deviceId = randomId();
    dirty = true;
  }
  if (!settings.deviceName) {
    settings.deviceName = defaultDeviceName();
    dirty = true;
  }
  if (dirty) await setKey(localArea(), 'settings', settings);
  return settings;
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  next.syncIntervalMinutes = clampInterval(next.syncIntervalMinutes);
  next.scopes = { ...DEFAULT_SCOPES, ...(next.scopes || {}) };
  await setKey(localArea(), 'settings', next);
  return next;
}

export function clampInterval(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n)) return 5;
  return Math.min(1440, Math.max(1, Math.round(n)));
}

// ---- GitHub auth -----------------------------------------------------------

export async function getAuth() {
  return getKey(localArea(), 'auth', null);
}

export async function setAuth(auth) {
  await setKey(localArea(), 'auth', auth);
}

export async function clearAuth() {
  await removeKey(localArea(), 'auth');
  await removeKey(localArea(), 'repoConfig');
  await removeKey(localArea(), 'vaultMeta');
  await removeKey(localArea(), 'fileCache');
  await removeKey(localArea(), 'devicesCache');
  await removeKey(localArea(), 'bookmarkSnapshot');
  await clearVaultKey();
}

// ---- Repo config -----------------------------------------------------------

export async function getRepoConfig() {
  return getKey(localArea(), 'repoConfig', null);
}

export async function setRepoConfig(config) {
  await setKey(localArea(), 'repoConfig', config);
}

// ---- Vault key / meta ------------------------------------------------------

export async function setVaultMeta(meta) {
  await setKey(localArea(), 'vaultMeta', meta);
}

export async function getVaultMetaCache() {
  return getKey(localArea(), 'vaultMeta', null);
}

export async function setVaultKey(keyBytes, { remember = false } = {}) {
  const b64 = bytesToBase64(keyBytes);
  await setKey(sessionArea(), 'vaultKey', b64);
  if (remember) await setKey(localArea(), 'vaultKeySaved', b64);
  else await removeKey(localArea(), 'vaultKeySaved');
}

export async function getVaultKeyBytes() {
  let b64 = await getKey(sessionArea(), 'vaultKey', null);
  if (!b64) {
    // Restore a remembered key after a browser / service worker restart.
    const saved = await getKey(localArea(), 'vaultKeySaved', null);
    if (saved) {
      const settings = await getSettings();
      if (settings.rememberKey) {
        b64 = saved;
        await setKey(sessionArea(), 'vaultKey', b64);
      }
    }
  }
  return b64 ? base64ToBytes(b64) : null;
}

export async function clearVaultKey() {
  await removeKey(sessionArea(), 'vaultKey');
  await removeKey(localArea(), 'vaultKeySaved');
}

export async function isVaultUnlocked() {
  return (await getVaultKeyBytes()) !== null;
}

// ---- Pending device flow ---------------------------------------------------

export async function setPendingDeviceFlow(flow) {
  await setKey(sessionArea(), 'pendingDeviceFlow', flow);
}

export async function getPendingDeviceFlow() {
  return getKey(sessionArea(), 'pendingDeviceFlow', null);
}

export async function clearPendingDeviceFlow() {
  await removeKey(sessionArea(), 'pendingDeviceFlow');
}

// ---- Sync status -----------------------------------------------------------

export async function getSyncStatus() {
  const stored = (await getKey(localArea(), 'syncStatus', {})) || {};
  return { ...DEFAULT_SYNC_STATUS, ...stored };
}

export async function setSyncStatus(patch) {
  const current = await getSyncStatus();
  const next = { ...current, ...patch };
  await setKey(localArea(), 'syncStatus', next);
  return next;
}

// ---- Bookmark sync local state --------------------------------------------

export async function getBookmarkSyncState() {
  const stored = (await getKey(localArea(), 'bookmarkSyncState', null)) || {};
  return {
    source: stored.source || '',
    snapshot: stored.snapshot || null,
    mapping: stored.mapping || { localToGuid: {}, guidToLocal: {} },
  };
}

export async function setBookmarkSyncState(value) {
  await setKey(localArea(), 'bookmarkSyncState', value);
}

export async function resetBookmarkSnapshot() {
  const state = await getBookmarkSyncState();
  await setKey(localArea(), 'bookmarkSyncState', { ...state, snapshot: null });
}

export async function resetBookmarkSyncAll() {
  await removeKey(localArea(), 'bookmarkSyncState');
}

// ---- Local history sync state ---------------------------------------------

export async function getHistorySyncState() {
  const stored = (await getKey(localArea(), 'historySyncState', null)) || {};
  return {
    entries: stored.entries || {},
    dirtyShards: Array.isArray(stored.dirtyShards) ? stored.dirtyShards : [],
    lastIncrementalAt: stored.lastIncrementalAt || 0,
    fullImportAt: stored.fullImportAt || 0,
    mode: stored.mode || '',
    tracker: stored.tracker || {},
  };
}

export async function setHistorySyncState(state) {
  await setKey(localArea(), 'historySyncState', state);
}

// ---- Tabs state ------------------------------------------------------------

export async function getTabsState() {
  return (await getKey(localArea(), 'tabsState', null)) || { hash: '', updatedAt: 0 };
}

export async function setTabsState(state) {
  await setKey(localArea(), 'tabsState', state);
}

// ---- Activity / auto-lock --------------------------------------------------

export async function touchActivity(now = Date.now()) {
  await setKey(sessionArea(), 'lastActivityAt', now);
  return now;
}

export async function getLastActivityAt() {
  return getKey(sessionArea(), 'lastActivityAt', 0);
}

// ---- Recently closed tabs & tab metadata cache ----------------------------

export async function getRecentlyClosedTabs() {
  return (await getKey(localArea(), 'recentlyClosedTabs', [])) || [];
}

export async function setRecentlyClosedTabs(list) {
  await setKey(localArea(), 'recentlyClosedTabs', Array.isArray(list) ? list.slice(0, 25) : []);
}

export async function getTabInfoCache() {
  return (await getKey(sessionArea(), 'tabInfoCache', {})) || {};
}

export async function setTabInfoCache(cache) {
  await setKey(sessionArea(), 'tabInfoCache', cache || {});
}

// ---- Extensions inventory state -------------------------------------------

export async function getExtensionsState() {
  return (await getKey(localArea(), 'extensionsState', null)) || { hash: '', updatedAt: 0 };
}

export async function setExtensionsState(state) {
  await setKey(localArea(), 'extensionsState', state);
}

// ---- File cache (ETag / sha / content) ------------------------------------

export async function loadFileCache() {
  return (await getKey(localArea(), 'fileCache', {})) || {};
}

export async function saveFileCache(cacheObject) {
  // Keep the cache bounded so storage.local does not grow without limit.
  const keys = Object.keys(cacheObject);
  if (keys.length > 400) {
    const trimmed = {};
    for (const key of keys.slice(-400)) trimmed[key] = cacheObject[key];
    await setKey(localArea(), 'fileCache', trimmed);
    return;
  }
  await setKey(localArea(), 'fileCache', cacheObject);
}

export function makeCacheAdapter(cacheObject) {
  return {
    async get(key) {
      return cacheObject[key];
    },
    async set(key, value) {
      cacheObject[key] = value;
    },
    async delete(key) {
      delete cacheObject[key];
    },
  };
}

// ---- Device registry cache -------------------------------------------------

export async function getDevicesCache() {
  return (await getKey(localArea(), 'devicesCache', {})) || {};
}

export async function setDevicesCache(devices) {
  await setKey(localArea(), 'devicesCache', devices);
}

// ---- Device flow / vault convenience --------------------------------------

export async function getRepoRef() {
  const repo = await getRepoConfig();
  if (!repo?.owner || !repo?.name) return null;
  return { owner: repo.owner, name: repo.name, branch: repo.branch || '' };
}
