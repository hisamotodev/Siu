// Local (this-device) history source store, plus native history import and
// tab-tracker fallback for browsers without chrome.history.

import {
  HISTORY_SHARD_COUNT,
  localSourcesForShard,
  sanitizeSource,
  shardIndexForUrl,
} from './history-sync.js';

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) && url.length <= 8192;
}

function allShardIndices() {
  return Array.from({ length: HISTORY_SHARD_COUNT }, (_, i) => i);
}

function normalizeState(raw) {
  const state = raw && typeof raw === 'object' ? raw : {};
  const entries = {};
  for (const [url, source] of Object.entries(state.entries || {})) {
    if (isHttpUrl(url) && source) entries[url] = sanitizeSource(source);
  }
  const dirty = new Set(
    (Array.isArray(state.dirtyShards) ? state.dirtyShards : []).filter(
      (i) => Number.isInteger(i) && i >= 0 && i < HISTORY_SHARD_COUNT,
    ),
  );
  return {
    entries,
    dirtyShards: dirty,
    lastIncrementalAt: Number(state.lastIncrementalAt) || 0,
    fullImportAt: Number(state.fullImportAt) || 0,
    mode: state.mode || '',
    tracker: state.tracker && typeof state.tracker === 'object' ? state.tracker : {},
  };
}

/**
 * Persists the device-local history sources (url -> {title,lastVisitTime,
 * visitCount,typedCount}) and the set of dirty shards.
 * `adapter.load()` / `adapter.save(state)` abstract chrome.storage.local.
 */
export class LocalHistoryStore {
  constructor(adapter, { now = () => Date.now() } = {}) {
    this.adapter = adapter;
    this.now = now;
    this.state = null;
  }

  async init() {
    if (this.state) return this.state;
    this.state = normalizeState(await this.adapter.load());
    return this.state;
  }

  async persist() {
    const s = this.state;
    await this.adapter.save({
      entries: s.entries,
      dirtyShards: [...s.dirtyShards].sort((a, b) => a - b),
      lastIncrementalAt: s.lastIncrementalAt,
      fullImportAt: s.fullImportAt,
      mode: s.mode,
      tracker: s.tracker,
    });
  }

  get entries() {
    return this.state.entries;
  }

  async getDirtyShards() {
    await this.init();
    return [...this.state.dirtyShards].sort((a, b) => a - b);
  }

  async getEntriesForShard(index) {
    await this.init();
    return localSourcesForShard(this.state.entries, index);
  }

  async clearDirtyShards(indices) {
    await this.init();
    for (const index of indices) this.state.dirtyShards.delete(index);
    await this.persist();
  }

  async markShardsDirty(indices) {
    await this.init();
    let changed = false;
    for (const index of indices || []) {
      if (Number.isInteger(index) && index >= 0 && index < HISTORY_SHARD_COUNT) {
        this.state.dirtyShards.add(index);
        changed = true;
      }
    }
    if (changed) await this.persist();
  }

  async markAllDirty() {
    await this.init();
    for (const index of allShardIndices()) this.state.dirtyShards.add(index);
    await this.persist();
  }

  async setMeta(patch) {
    await this.init();
    Object.assign(this.state, patch);
    await this.persist();
  }

  /** Upsert a single source (authoritative local values). */
  async setSource(url, source) {
    await this.init();
    if (!isHttpUrl(url)) return;
    this.state.entries[url] = sanitizeSource(source);
    this.state.dirtyShards.add(shardIndexForUrl(url));
    await this.persist();
  }

  /**
   * Batch import. `full: true` replaces the whole local source map (used for
   * the first sync and manual full re-import); otherwise entries are upserted.
   */
  async importItems(items, { full = false, now = this.now(), updateIncremental = true } = {}) {
    await this.init();
    if (full) this.state.entries = {};
    let count = 0;
    for (const item of items || []) {
      if (!item || !isHttpUrl(item.url)) continue;
      const source = sanitizeSource(item);
      const existing = !full ? this.state.entries[item.url] : null;
      if (
        existing &&
        existing.title === source.title &&
        existing.lastVisitTime === source.lastVisitTime &&
        existing.visitCount === source.visitCount &&
        existing.typedCount === source.typedCount
      ) {
        continue;
      }
      this.state.entries[item.url] = source;
      this.state.dirtyShards.add(shardIndexForUrl(item.url));
      count += 1;
    }
    if (full) {
      this.state.fullImportAt = now;
      this.state.lastIncrementalAt = now;
      for (const index of allShardIndices()) this.state.dirtyShards.add(index);
    } else if (updateIncremental) {
      this.state.lastIncrementalAt = now;
    }
    await this.persist();
    return count;
  }

  async removeUrls(urls) {
    await this.init();
    let removed = 0;
    for (const url of urls || []) {
      if (!url || !this.state.entries[url]) continue;
      delete this.state.entries[url];
      this.state.dirtyShards.add(shardIndexForUrl(url));
      removed += 1;
    }
    if (removed > 0) await this.persist();
    return removed;
  }

  async clearAll() {
    await this.init();
    this.state.entries = {};
    for (const index of allShardIndices()) this.state.dirtyShards.add(index);
    await this.persist();
  }

  /**
   * Record a visit observed through the tab tracker (platforms without
   * chrome.history). Increments visitCount at most once per navigation.
   */
  async recordTrackedVisit({ url, title = '', lastVisitTime = Date.now(), increment = true }) {
    await this.init();
    if (!isHttpUrl(url)) return;
    const prev = this.state.entries[url];
    const visitCount = Math.max((prev?.visitCount || 0) + (increment ? 1 : 0), prev?.visitCount || 0);
    const next = {
      title: (title || prev?.title || url).slice(0, 300),
      lastVisitTime: Math.max(prev?.lastVisitTime || 0, lastVisitTime),
      visitCount,
      typedCount: prev?.typedCount || 0,
    };
    if (
      prev &&
      prev.title === next.title &&
      prev.lastVisitTime === next.lastVisitTime &&
      prev.visitCount === next.visitCount &&
      prev.typedCount === next.typedCount
    ) {
      return;
    }
    this.state.entries[url] = next;
    this.state.dirtyShards.add(shardIndexForUrl(url));
    await this.persist();
  }
}

export function historyApiAvailable(scope = globalThis) {
  return Boolean(scope.chrome?.history && typeof scope.chrome.history.search === 'function');
}

export async function searchAllHistory(historyApi, { pageSize = 5000 } = {}) {
  const collected = new Map();
  let endTime = Date.now() + 24 * 60 * 60 * 1000;
  for (let page = 0; page < 200; page += 1) {
    const batch = await historyApi.search({ text: '', startTime: 0, endTime, maxResults: pageSize });
    if (!Array.isArray(batch) || batch.length === 0) break;
    let oldest = endTime;
    for (const item of batch) {
      if (!item?.url || !isHttpUrl(item.url)) continue;
      if (!collected.has(item.url)) collected.set(item.url, item);
      if (typeof item.lastVisitTime === 'number' && item.lastVisitTime < oldest) {
        oldest = item.lastVisitTime;
      }
    }
    if (batch.length < pageSize) break;
    if (oldest >= endTime) break;
    endTime = oldest;
  }
  return [...collected.values()];
}

function toSource(item) {
  return {
    title: String(item.title || item.url || '').slice(0, 300),
    lastVisitTime: Math.max(0, Math.floor(Number(item.lastVisitTime) || 0)),
    visitCount: Math.max(0, Math.floor(Number(item.visitCount) || 0)) || 1,
    typedCount: Math.max(0, Math.floor(Number(item.typedCount) || 0)),
  };
}

/**
 * Import history from chrome.history into the local source store.
 * `full: true` replaces local sources; otherwise only items changed since the
 * last incremental import are fetched.
 */
export async function importNativeHistory(historyApi, store, { full = false, now = Date.now() } = {}) {
  await store.init();
  const state = store.state;
  const doFull = full || !state.lastIncrementalAt;
  if (doFull) {
    const items = await searchAllHistory(historyApi);
    const count = await store.importItems(
      items.map((item) => ({ url: item.url, ...toSource(item) })),
      { full: true, now },
    );
    await store.setMeta({ mode: 'native', fullImportAt: now, lastIncrementalAt: now });
    return { mode: 'native', full: true, imported: count };
  }
  const since = state.lastIncrementalAt - 5 * 60 * 1000;
  const items = await historyApi.search({ text: '', startTime: since, maxResults: 100000 });
  const count = await store.importItems(
    (items || []).map((item) => ({ url: item.url, ...toSource(item) })),
    { full: false, now },
  );
  await store.setMeta({ mode: 'native', lastIncrementalAt: now });
  return { mode: 'native', full: false, imported: count };
}

/** Handle chrome.history.onVisited by updating the local source store. */
export async function handleNativeVisited(store, item) {
  if (!item?.url || !isHttpUrl(item.url)) return;
  await store.setSource(item.url, toSource(item));
}

/** Handle chrome.history.onVisitRemoved. */
export async function handleNativeHistoryRemoved(store, removed) {
  await store.init();
  if (removed?.allHistory) {
    await store.clearAll();
    return;
  }
  await store.removeUrls(removed?.urls || []);
}
