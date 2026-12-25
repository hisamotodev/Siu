// Pure history synchronisation logic.
//
// Each device owns its own history "source" entries. History is partitioned
// into a fixed number of encrypted shard files by a stable hash of the URL.
// When a device syncs a shard, its complete set of local sources for that
// shard replaces `sources[thisDeviceId]` in the remote shard; other devices'
// sources are left untouched. Derived fields (title, lastVisitTime,
// visitCount, typedCount) are recomputed from all sources so every device
// shows the same merged history.

import { stableStringify } from '../shared/canonical.js';

export const HISTORY_VERSION = 1;
export const HISTORY_SHARD_COUNT = 16;

export function shardIndexForUrl(url, count = HISTORY_SHARD_COUNT) {
  // FNV-1a 32-bit; synchronous and identical across platforms.
  let hash = 0x811c9dc5;
  const text = String(url);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % count;
}

export function shardPathForIndex(index) {
  return `data/history/shard-${index}.enc`;
}

export function emptyShard(index) {
  return { version: HISTORY_VERSION, shard: index, entries: {} };
}

function clampString(value, max = 300) {
  return String(value ?? '').slice(0, max);
}

function nonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

export function sanitizeSource(source) {
  return {
    title: clampString(source?.title),
    lastVisitTime: nonNegativeInt(source?.lastVisitTime),
    visitCount: nonNegativeInt(source?.visitCount),
    typedCount: nonNegativeInt(source?.typedCount),
  };
}

function isHttpUrl(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 8192) return false;
  return /^https?:\/\//i.test(url);
}

function buildEntry(url, rawSources) {
  const sources = {};
  const deviceIds = Object.keys(rawSources).sort();
  for (const deviceId of deviceIds) {
    const source = rawSources[deviceId];
    if (!source || typeof source !== 'object') continue;
    sources[deviceId] = sanitizeSource(source);
  }
  const ids = Object.keys(sources);
  if (ids.length === 0) return null;

  let title = '';
  let lastVisitTime = 0;
  let visitCount = 0;
  let typedCount = 0;
  for (const deviceId of ids) {
    const source = sources[deviceId];
    visitCount += source.visitCount;
    typedCount += source.typedCount;
    if (source.lastVisitTime > lastVisitTime) {
      lastVisitTime = source.lastVisitTime;
      title = source.title;
    }
  }
  return { url, title, lastVisitTime, visitCount, typedCount, sources };
}

function normalizeEntries(rawEntries) {
  const entries = {};
  const urls = Object.keys(rawEntries || {}).sort();
  for (const url of urls) {
    if (!isHttpUrl(url)) continue;
    const raw = rawEntries[url];
    const rawSources = raw?.sources || {};
    const cleaned = {};
    for (const [deviceId, source] of Object.entries(rawSources)) {
      if (!deviceId || !source) continue;
      cleaned[deviceId] = source;
    }
    const entry = buildEntry(url, cleaned);
    if (entry) entries[url] = entry;
  }
  return entries;
}

/** Canonical representation of a remote shard document. */
export function normalizeShard(remote, index = 0) {
  return {
    version: HISTORY_VERSION,
    shard: index,
    entries: normalizeEntries(remote?.entries),
  };
}

/**
 * Replace this device's sources in a shard with the device's complete current
 * local source list for that shard.
 *
 * @param {object|null} remote remote shard document (or null if none yet)
 * @param {Array<{url:string,title:string,lastVisitTime:number,visitCount:number,typedCount:number}>} localSources
 * @param {string} deviceId
 * @param {number} shardIndex
 * @returns {{shard: object, changed: boolean}}
 */
export function mergeShardWithLocal(remote, localSources, deviceId, shardIndex) {
  const base = normalizeShard(remote, shardIndex);
  const entries = {};
  for (const [url, entry] of Object.entries(base.entries)) {
    const sources = { ...entry.sources };
    delete sources[deviceId];
    const rebuilt = buildEntry(url, sources);
    if (rebuilt) entries[url] = rebuilt;
  }
  for (const source of localSources || []) {
    if (!source || !isHttpUrl(source.url)) continue;
    if (shardIndexForUrl(source.url) !== shardIndex) continue;
    const existing = entries[source.url];
    const sources = { ...(existing?.sources || {}) };
    sources[deviceId] = sanitizeSource(source);
    const rebuilt = buildEntry(source.url, sources);
    if (rebuilt) entries[source.url] = rebuilt;
  }
  const shard = {
    version: HISTORY_VERSION,
    shard: shardIndex,
    entries: normalizeEntries(entries),
  };
  return { shard, changed: stableStringify(shard) !== stableStringify(base) };
}

/** Combine every shard into a single de-duplicated, newest-first list. */
export function computeUnifiedHistory(shards, { limit = 0 } = {}) {
  const combined = {};
  for (const shard of shards || []) {
    if (!shard?.entries) continue;
    for (const [url, entry] of Object.entries(shard.entries)) {
      if (!isHttpUrl(url) || !entry?.sources) continue;
      if (!combined[url]) combined[url] = { url, sources: {} };
      for (const [deviceId, source] of Object.entries(entry.sources)) {
        if (!source) continue;
        const prev = combined[url].sources[deviceId];
        // Shards should be disjoint per URL, but tolerate duplicates by taking
        // the newest source.
        if (!prev || (source.lastVisitTime || 0) > (prev.lastVisitTime || 0)) {
          combined[url].sources[deviceId] = sanitizeSource(source);
        }
      }
    }
  }

  const list = [];
  for (const [url, raw] of Object.entries(combined)) {
    const entry = buildEntry(url, raw.sources);
    if (!entry) continue;
    list.push({ ...entry, devices: Object.keys(entry.sources).sort() });
  }
  list.sort(
    (a, b) =>
      b.lastVisitTime - a.lastVisitTime ||
      (a.title < b.title ? -1 : a.title > b.title ? 1 : 0) ||
      (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
  );
  return limit > 0 ? list.slice(0, limit) : list;
}

/** Remove one device's sources from a shard (used when purging a device). */
export function removeDeviceFromShard(remote, deviceId, shardIndex = remote?.shard || 0) {
  const base = normalizeShard(remote, shardIndex);
  const entries = {};
  for (const [url, entry] of Object.entries(base.entries)) {
    const sources = { ...entry.sources };
    delete sources[deviceId];
    const rebuilt = buildEntry(url, sources);
    if (rebuilt) entries[url] = rebuilt;
  }
  const shard = { version: HISTORY_VERSION, shard: shardIndex, entries: normalizeEntries(entries) };
  return { shard, changed: stableStringify(shard) !== stableStringify(base) };
}

/** Filter a local history map (url -> source) down to one shard. */
export function localSourcesForShard(localEntries, shardIndex) {
  const out = [];
  for (const [url, source] of Object.entries(localEntries || {})) {
    if (!isHttpUrl(url) || !source) continue;
    if (shardIndexForUrl(url) !== shardIndex) continue;
    out.push({ url, ...sanitizeSource(source) });
  }
  return out;
}
