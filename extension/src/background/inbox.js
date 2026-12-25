// "Send tab to device" inbox: per-device encrypted file
// `data/inbox/<deviceId>.enc` containing links sent from other devices.

import { decryptJson, encryptJson } from '../shared/crypto.js';
import { isExcludedUrl } from '../shared/url-filter.js';

export const INBOX_VERSION = 1;
export const INBOX_DIR = 'data/inbox';
export const MAX_INBOX_ITEMS = 100;
export const INBOX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export function inboxPath(deviceId) {
  const safe = String(deviceId).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${INBOX_DIR}/${safe}.enc`;
}

function sanitizeItem(item) {
  if (!item || typeof item.url !== 'string' || !/^https?:\/\//i.test(item.url)) return null;
  if (item.url.length > 8192) return null;
  return {
    id: String(item.id || ''),
    url: item.url,
    title: String(item.title || item.url).slice(0, 300),
    sentBy: String(item.sentBy || '').slice(0, 128),
    sentByName: String(item.sentByName || '').slice(0, 120),
    sentAt: Math.max(0, Math.floor(Number(item.sentAt) || 0)),
  };
}

export function normalizeInbox(doc, deviceId = '', now = Date.now()) {
  const items = [];
  const seen = new Set();
  for (const raw of doc?.items || []) {
    const item = sanitizeItem(raw);
    if (!item || !item.id || seen.has(item.id)) continue;
    if (item.sentAt && now - item.sentAt > INBOX_MAX_AGE_MS) continue;
    seen.add(item.id);
    items.push(item);
  }
  items.sort((a, b) => b.sentAt - a.sentAt);
  return {
    version: INBOX_VERSION,
    deviceId: doc?.deviceId || deviceId,
    updatedAt: doc?.updatedAt || 0,
    items: items.slice(0, MAX_INBOX_ITEMS),
  };
}

/** Read this device's inbox. Returns [] if it does not exist yet. */
export async function getInbox({ client, repo, key, cache, deviceId, excludePatterns = [] }) {
  const path = inboxPath(deviceId);
  const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
  if (!fetched) return [];
  let envelope;
  try {
    envelope = JSON.parse(fetched.content);
  } catch {
    return [];
  }
  const doc = await decryptJson(key, envelope, path);
  return normalizeInbox(doc, deviceId)
    .items.filter((item) => !isExcludedUrl(item.url, excludePatterns));
}

/**
 * Append a link to the target device's inbox.
 * Uses read-modify-write with SHA conflict retries.
 */
export async function sendToInbox({
  client,
  repo,
  key,
  cache,
  targetDeviceId,
  fromDevice,
  url,
  title,
  now = Date.now(),
}) {
  if (!/^https?:\/\//i.test(String(url || ''))) {
    throw new Error('http:// または https:// の URL のみ送信できます。');
  }
  const newItem = sanitizeItem({
    id: `${now}-${Math.random().toString(36).slice(2, 10)}`,
    url,
    title: title || url,
    sentBy: fromDevice.id,
    sentByName: fromDevice.name,
    sentAt: now,
  });
  if (!newItem) throw new Error('送信する URL が不正です。');
  const path = inboxPath(targetDeviceId);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
      let current = { version: INBOX_VERSION, deviceId: targetDeviceId, updatedAt: 0, items: [] };
      if (fetched) {
        let envelope;
        try {
          envelope = JSON.parse(fetched.content);
        } catch {
          throw new Error('受信箱のデータが壊れています。');
        }
        current = normalizeInbox(await decryptJson(key, envelope, path), targetDeviceId);
      }
      const items = [newItem, ...current.items.filter((i) => i.id !== newItem.id)].slice(0, MAX_INBOX_ITEMS);
      const doc = { version: INBOX_VERSION, deviceId: targetDeviceId, updatedAt: now, items };
      const outEnvelope = await encryptJson(key, doc, path);
      await client.putFile(repo.owner, repo.name, path, {
        content: JSON.stringify(outEnvelope),
        message: 'Send tab to device',
        sha: fetched?.sha,
        branch: repo.branch,
      });
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
      return newItem;
    } catch (err) {
      if (err?.code !== 'CONFLICT') throw err;
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
    }
  }
  throw new Error('送信箱の更新が競合しました。再試行してください。');
}

/** Remove one item from this device's inbox. */
export async function removeFromInbox({ client, repo, key, cache, deviceId, itemId }) {
  const path = inboxPath(deviceId);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const fetched = await client.getFile(repo.owner, repo.name, path, { ref: repo.branch, cache });
      if (!fetched) return false;
      let envelope;
      try {
        envelope = JSON.parse(fetched.content);
      } catch {
        return false;
      }
      const current = normalizeInbox(await decryptJson(key, envelope, path), deviceId);
      const items = current.items.filter((item) => item.id !== itemId);
      if (items.length === current.items.length) return false;
      const doc = { ...current, items, updatedAt: Date.now() };
      const outEnvelope = await encryptJson(key, doc, path);
      await client.putFile(repo.owner, repo.name, path, {
        content: JSON.stringify(outEnvelope),
        message: 'Remove inbox item',
        sha: fetched.sha,
        branch: repo.branch,
      });
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
      return true;
    } catch (err) {
      if (err?.code !== 'CONFLICT') throw err;
      if (cache) await cache.delete(`${repo.owner}/${repo.name}@${repo.branch || ''}/${path}`);
    }
  }
  throw new Error('受信箱の更新が競合しました。再試行してください。');
}
