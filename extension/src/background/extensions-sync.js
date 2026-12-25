// Installed-extension inventory sync. Each device publishes an encrypted
// snapshot (`data/extensions/<deviceId>.enc`) of its user-installed browser
// extensions (metadata only: name, version, enabled state, ...).
//
// Note: browsers provide no API to install extensions programmatically, so
// this synchronises the inventory + enabled state and offers one-click store
// links; installation itself remains a user action.

import { stableStringify } from '../shared/canonical.js';
import { decryptJson, encryptJson } from '../shared/crypto.js';

export const EXTENSIONS_VERSION = 1;
export const EXTENSIONS_DIR = 'data/extensions';

export function extensionsPath(deviceId) {
  const safe = String(deviceId).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${EXTENSIONS_DIR}/${safe}.enc`;
}

function clampString(value, max = 300) {
  if (typeof value !== 'string') return '';
  return value.slice(0, max);
}

/** Normalise one chrome.management.ExtensionInfo entry (returns null to skip). */
export function normalizeExtensionInfo(raw, selfId = '') {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (selfId && raw.id === selfId) return null;
  // Only real browser extensions (skip apps/themes/etc.).
  const type = raw.type || 'extension';
  if (type !== 'extension') return null;
  return {
    id: clampString(raw.id, 128),
    name: clampString(raw.name || raw.shortName || raw.id, 200),
    version: clampString(raw.version || '', 60),
    description: clampString(raw.description || '', 400),
    enabled: Boolean(raw.enabled),
    installType: clampString(raw.installType || '', 30),
    mayDisable: Boolean(raw.mayDisable),
    homepageUrl: clampString(raw.homepageUrl || '', 500),
  };
}

export function normalizeExtensionList(list, selfId = '') {
  const seen = new Map();
  for (const raw of list || []) {
    const ext = normalizeExtensionInfo(raw, selfId);
    if (!ext) continue;
    seen.set(ext.id, ext);
  }
  return [...seen.values()].sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Read the local browser's extensions through chrome.management (or null). */
export async function queryLocalExtensions(managementApi, selfId = '') {
  if (!managementApi || typeof managementApi.getAll !== 'function') return null;
  try {
    const raw = await managementApi.getAll();
    if (!Array.isArray(raw)) return null;
    return normalizeExtensionList(raw, selfId);
  } catch {
    return null;
  }
}

export function buildExtensionsSnapshot(extensions, { deviceId, deviceName, now = Date.now() } = {}) {
  return {
    version: EXTENSIONS_VERSION,
    deviceId,
    deviceName: deviceName || '',
    updatedAt: now,
    extensions: normalizeExtensionList(extensions),
  };
}

export function extensionsSnapshotHash(snapshot) {
  return stableStringify({
    deviceName: snapshot?.deviceName || '',
    extensions: (snapshot?.extensions || []).map((e) => [
      e.id,
      e.name,
      e.version,
      e.enabled,
      e.installType,
      e.mayDisable,
    ]),
  });
}

export function storeUrlForExtension(ext) {
  // Chrome Web Store extension ids are 32 characters from a-p.
  if (ext && /^[a-p]{32}$/.test(ext.id || '')) {
    return `https://chromewebstore.google.com/detail/${ext.id}`;
  }
  const home = String(ext?.homepageUrl || '');
  return /^https?:\/\//i.test(home) ? home : '';
}

/**
 * Push this device's extension inventory if it changed since the last push.
 * Returns {supported, pushed, snapshot}.
 */
export async function pushOwnExtensions({
  client,
  repo,
  key,
  cache,
  settings,
  extensionsState,
  setExtensionsState,
  managementApi,
  selfId = '',
  now = Date.now(),
}) {
  const local = await queryLocalExtensions(managementApi, selfId);
  if (local === null) return { supported: false, pushed: false, snapshot: null };

  const snapshot = buildExtensionsSnapshot(local, {
    deviceId: settings.deviceId,
    deviceName: settings.deviceName,
    now,
  });
  const hash = extensionsSnapshotHash(snapshot);
  if (extensionsState?.hash === hash && extensionsState?.pushed) {
    return { supported: true, pushed: false, snapshot };
  }
  const path = extensionsPath(settings.deviceId);
  const envelope = await encryptJson(key, snapshot, path);
  const content = JSON.stringify(envelope);

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const existing = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch });
      await client.putFile(repo.owner, repo.name, path, {
        content,
        message: 'Sync extensions snapshot',
        sha: existing?.sha,
        branch: repo.branch,
      });
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
      await setExtensionsState({ hash, updatedAt: now, pushed: true });
      return { supported: true, pushed: true, snapshot };
    } catch (err) {
      lastError = err;
      if (err?.code !== 'CONFLICT') throw err;
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
    }
  }
  throw lastError;
}

/** Read every device's extension inventory (including this device's). */
export async function fetchRemoteExtensions({
  client,
  repo,
  key,
  ownDeviceId = '',
  cache,
  maxAgeMs = 30 * 24 * 60 * 60 * 1000,
  now = Date.now(),
}) {
  const files = await client.listDir(repo.owner, repo.name, EXTENSIONS_DIR, repo.branch);
  if (!files) return [];
  const ownPath = extensionsPath(ownDeviceId);
  const result = [];
  for (const file of files) {
    if (file.type !== 'file' || !/^[A-Za-z0-9._-]+\.enc$/.test(file.name)) continue;
    const path = `${EXTENSIONS_DIR}/${file.name}`;
    try {
      const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
      if (!fetched) continue;
      let envelope;
      try {
        envelope = JSON.parse(fetched.content);
      } catch {
        continue;
      }
      const snapshot = await decryptJson(key, envelope, path);
      if (!snapshot || !Array.isArray(snapshot.extensions)) continue;
      if (maxAgeMs > 0 && snapshot.updatedAt && now - snapshot.updatedAt > maxAgeMs) continue;
      result.push({
        deviceId: snapshot.deviceId || file.name.replace(/\.enc$/, ''),
        deviceName: snapshot.deviceName || '',
        updatedAt: snapshot.updatedAt || 0,
        extensions: normalizeExtensionList(snapshot.extensions),
        own: path === ownPath,
      });
    } catch (err) {
      if (err?.code === 'DECRYPT_FAILED' || err?.code === 'NOT_FOUND') continue;
      throw err;
    }
  }
  result.sort((a, b) => Number(b.own) - Number(a.own) || b.updatedAt - a.updatedAt);
  return result;
}
