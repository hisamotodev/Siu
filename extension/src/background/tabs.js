// Open-tab snapshots. Each device publishes its own encrypted snapshot file
// (`data/tabs/<deviceId>.enc`); other devices read all snapshots to show and
// open remote tabs.

import { stableStringify } from '../shared/canonical.js';
import { decryptJson, encryptJson } from '../shared/crypto.js';
import { isExcludedUrl } from '../shared/url-filter.js';

export const TABS_VERSION = 1;
export const TABS_DIR = 'data/tabs';
export const MAX_RECENTLY_CLOSED = 25;

export function tabsPath(deviceId) {
  const safe = String(deviceId).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${TABS_DIR}/${safe}.enc`;
}

export function isSyncableTabUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

/** Normalise chrome.tabs.query() output into a compact sync snapshot. */
export function normalizeRecentlyClosed(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || !isSyncableTabUrl(raw.url)) continue;
    const key = `${raw.url}\u0000${raw.title || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      url: raw.url,
      title: String(raw.title || raw.url).slice(0, 500),
      closedAt: Math.max(0, Math.floor(Number(raw.closedAt) || 0)),
    });
    if (out.length >= MAX_RECENTLY_CLOSED) break;
  }
  return out;
}

export function buildTabsSnapshot(tabs, { deviceId, deviceName, now = Date.now(), recentlyClosed = [] } = {}) {
  const list = [];
  for (const tab of tabs || []) {
    if (!tab || !isSyncableTabUrl(tab.url)) continue;
    if (tab.incognito) continue;
    list.push({
      url: tab.url,
      title: String(tab.title || tab.url).slice(0, 500),
      pinned: Boolean(tab.pinned),
      index: Number.isInteger(tab.index) ? tab.index : 0,
      windowId: Number.isInteger(tab.windowId) ? tab.windowId : 0,
    });
  }
  list.sort(
    (a, b) =>
      a.windowId - b.windowId || a.index - b.index || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
  );
  return {
    version: TABS_VERSION,
    deviceId,
    deviceName: deviceName || '',
    updatedAt: now,
    tabs: list.map(({ url, title, pinned, index }) => ({ url, title, pinned, index })),
    recentlyClosed: normalizeRecentlyClosed(recentlyClosed),
  };
}

export function tabsSnapshotHash(snapshot) {
  return stableStringify({
    deviceName: snapshot?.deviceName || '',
    tabs: (snapshot?.tabs || []).map((t) => [t.url, t.title, t.pinned]),
    recentlyClosed: (snapshot?.recentlyClosed || []).map((t) => [t.url, t.title, t.closedAt]),
  });
}

export async function queryOpenTabs(scope = globalThis) {
  const tabsApi = scope.chrome?.tabs;
  if (!tabsApi || typeof tabsApi.query !== 'function') return [];
  try {
    return await tabsApi.query({});
  } catch {
    return [];
  }
}

/**
 * Push this device's tab snapshot if it changed since the last push.
 * Returns {pushed:boolean, snapshot}.
 */
export async function pushOwnTabs({
  client,
  repo,
  key,
  cache,
  settings,
  tabsState,
  setTabsState,
  tabsSource,
  recentlyClosedSource,
  excludePatterns = [],
  now = Date.now(),
}) {
  const rawTabs = tabsSource ? await tabsSource() : await queryOpenTabs();
  const rawClosed = recentlyClosedSource ? await recentlyClosedSource() : [];
  const allow = (url) => !isExcludedUrl(url, excludePatterns);
  const snapshot = buildTabsSnapshot(
    excludePatterns.length ? (rawTabs || []).filter((t) => allow(t?.url)) : rawTabs,
    {
      deviceId: settings.deviceId,
      deviceName: settings.deviceName,
      now,
      recentlyClosed: excludePatterns.length
        ? (rawClosed || []).filter((t) => allow(t?.url))
        : rawClosed,
    },
  );
  // Always refresh the timestamp in the uploaded snapshot while keeping change
  // detection independent of it.
  const hash = tabsSnapshotHash(snapshot);
  if (tabsState?.hash === hash && tabsState?.pushed) {
    return { pushed: false, snapshot };
  }
  const path = tabsPath(settings.deviceId);
  const envelope = await encryptJson(key, snapshot, path);
  const content = JSON.stringify(envelope);

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const existing = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch });
      await client.putFile(repo.owner, repo.name, path, {
        content,
        message: 'Sync tabs snapshot',
        sha: existing?.sha,
        branch: repo.branch,
      });
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
      await setTabsState({ hash, updatedAt: now, pushed: true });
      return { pushed: true, snapshot };
    } catch (err) {
      lastError = err;
      if (err?.code !== 'CONFLICT') throw err;
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
    }
  }
  throw lastError;
}

/**
 * Read every device's tab snapshot (including this device's).
 * Returns [{deviceId, deviceName, updatedAt, tabs, own}]
 */
export async function fetchRemoteTabs({
  client,
  repo,
  key,
  ownDeviceId = '',
  cache,
  maxAgeMs = 30 * 24 * 60 * 60 * 1000,
  excludePatterns = [],
  now = Date.now(),
}) {
  const files = await client.listDir(repo.owner, repo.name, TABS_DIR, repo.branch);
  if (!files) return [];
  const ownPath = tabsPath(ownDeviceId);
  const result = [];
  for (const file of files) {
    if (file.type !== 'file' || !/^[A-Za-z0-9._-]+\.enc$/.test(file.name)) continue;
    const path = `${TABS_DIR}/${file.name}`;
    try {
      const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
      if (!fetched) continue;
      const envelope = JSON.parse(fetched.content);
      const snapshot = await decryptJson(key, envelope, path);
      if (!snapshot || !Array.isArray(snapshot.tabs)) continue;
      if (maxAgeMs > 0 && snapshot.updatedAt && now - snapshot.updatedAt > maxAgeMs) continue;
      const allowUrl = (url) => !isSyncableTabUrl(url) || !isExcludedUrl(url, excludePatterns);
      result.push({
        deviceId: snapshot.deviceId || file.name.replace(/\.enc$/, ''),
        deviceName: snapshot.deviceName || '',
        updatedAt: snapshot.updatedAt || 0,
        tabs: snapshot.tabs.filter((t) => isSyncableTabUrl(t.url) && allowUrl(t.url)),
        recentlyClosed: normalizeRecentlyClosed(snapshot.recentlyClosed).filter((t) => allowUrl(t.url)),
        own: path === ownPath,
      });
    } catch (err) {
      // A corrupt or foreign file must not break the whole tab list.
      if (err?.code === 'DECRYPT_FAILED') continue;
      if (err?.code === 'NOT_FOUND') continue;
      throw err;
    }
  }
  result.sort((a, b) => Number(b.own) - Number(a.own) || b.updatedAt - a.updatedAt);
  return result;
}

