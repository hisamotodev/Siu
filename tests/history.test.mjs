import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HISTORY_SHARD_COUNT,
  computeUnifiedHistory,
  emptyShard,
  localSourcesForShard,
  mergeShardWithLocal,
  normalizeShard,
  shardIndexForUrl,
  shardPathForIndex,
} from '../extension/src/background/history-sync.js';

const T = 1_700_000_000_000;

function src(url, overrides = {}) {
  return {
    url,
    title: overrides.title ?? url,
    lastVisitTime: overrides.lastVisitTime ?? T,
    visitCount: overrides.visitCount ?? 1,
    typedCount: overrides.typedCount ?? 0,
  };
}

test('shard hashing is deterministic and in range', () => {
  for (const url of ['https://example.com/', 'https://github.com/a', 'http://localhost:3000/x']) {
    const i = shardIndexForUrl(url);
    assert.ok(i >= 0 && i < HISTORY_SHARD_COUNT);
    assert.equal(i, shardIndexForUrl(url));
  }
  assert.equal(shardPathForIndex(3), 'data/history/shard-3.enc');
});

test('device A pushes its history into empty shards', () => {
  const entries = [
    src('https://a.example/', { title: 'A', visitCount: 3 }),
    src('https://b.example/', { title: 'B', lastVisitTime: T + 100 }),
  ];
  for (let i = 0; i < HISTORY_SHARD_COUNT; i += 1) {
    const local = localSourcesForShard(
      Object.fromEntries(entries.map((e) => [e.url, e])),
      i,
    );
    const { shard, changed } = mergeShardWithLocal(null, local, 'dev-a', i);
    if (local.length === 0) {
      assert.equal(changed, false);
      assert.deepEqual(shard.entries, {});
    } else {
      assert.equal(changed, true);
      for (const e of local) {
        assert.equal(shard.entries[e.url].sources['dev-a'].visitCount, e.visitCount);
      }
    }
  }
});

test('two devices merge sources, sums counts and takes newest title/time', () => {
  const url = 'https://example.com/';
  const idx = shardIndexForUrl(url);

  const a = mergeShardWithLocal(
    null,
    [{ ...src(url, { title: 'Old title', lastVisitTime: T, visitCount: 2 }) }],
    'dev-a',
    idx,
  ).shard;

  const b = mergeShardWithLocal(
    a,
    [{ ...src(url, { title: 'New title', lastVisitTime: T + 5000, visitCount: 3, typedCount: 1 }) }],
    'dev-b',
    idx,
  ).shard;

  const entry = b.entries[url];
  assert.equal(entry.title, 'New title');
  assert.equal(entry.lastVisitTime, T + 5000);
  assert.equal(entry.visitCount, 5);
  assert.equal(entry.typedCount, 1);
  assert.deepEqual(Object.keys(entry.sources).sort(), ['dev-a', 'dev-b']);

  const unified = computeUnifiedHistory([a, b]);
  assert.equal(unified.length, 1);
  assert.equal(unified[0].visitCount, 5);
  assert.deepEqual(unified[0].devices, ['dev-a', 'dev-b']);
});

test('sync is idempotent when local sources did not change', () => {
  const url = 'https://example.com/';
  const idx = shardIndexForUrl(url);
  const local = [src(url, { title: 'Title', visitCount: 2 })];
  const first = mergeShardWithLocal(null, local, 'dev-a', idx);
  const second = mergeShardWithLocal(first.shard, local, 'dev-a', idx);
  assert.equal(second.changed, false);
  assert.deepEqual(second.shard, first.shard);
});

test('clearing local history removes only this device\'s sources', () => {
  const url = 'https://example.com/';
  const other = 'https://other.example/';
  const idx = shardIndexForUrl(url);

  // Build a shard containing both devices for `url` and dev-b for `other`.
  let shard = mergeShardWithLocal(null, [src(url, { visitCount: 1 })], 'dev-a', idx).shard;
  const bSources = [src(url, { visitCount: 2 }), src(other, { visitCount: 4 })].filter(
    (s) => shardIndexForUrl(s.url) === idx,
  );
  shard = mergeShardWithLocal(shard, bSources, 'dev-b', idx).shard;

  // Device A clears its history entirely for this shard.
  const afterClear = mergeShardWithLocal(shard, [], 'dev-a', idx);
  assert.equal(afterClear.changed, true);
  assert.equal(afterClear.shard.entries[url].sources['dev-a'], undefined);
  assert.ok(afterClear.shard.entries[url].sources['dev-b']);
  assert.equal(afterClear.shard.entries[url].visitCount, 2);
  if (shard.entries[other]) {
    assert.ok(afterClear.shard.entries[other].sources['dev-b']);
  }

  // If dev-b also clears, the entries disappear completely.
  let clearedBoth = mergeShardWithLocal(afterClear.shard, [], 'dev-b', idx);
  assert.deepEqual(clearedBoth.shard.entries, {});
});

test('non-http urls are ignored', () => {
  const okIdx = shardIndexForUrl('https://ok.example/');
  const { shard, changed } = mergeShardWithLocal(
    null,
    [src('chrome://settings/'), src('javascript:alert(1)'), src('https://ok.example/')],
    'dev-a',
    okIdx,
  );
  assert.equal(changed, true);
  for (const url of Object.keys(shard.entries)) assert.ok(url.startsWith('https://'));
});

test('unified history is sorted newest first with limit support', () => {
  const urls = ['https://one.example/', 'https://two.example/', 'https://three.example/'];
  const shards = [];
  for (const [i, url] of urls.entries()) {
    shards.push(
      mergeShardWithLocal(null, [src(url, { title: `T${i}`, lastVisitTime: T + i * 1000 })], 'dev-a', shardIndexForUrl(url)).shard,
    );
  }
  const unified = computeUnifiedHistory(shards);
  assert.deepEqual(unified.map((e) => e.url), [urls[2], urls[1], urls[0]]);
  const limited = computeUnifiedHistory(shards, { limit: 2 });
  assert.equal(limited.length, 2);
  assert.equal(limited[0].url, urls[2]);
});

test('normalizeShard tolerates malformed remote data', () => {
  const normalized = normalizeShard({ entries: { 'not a url': { sources: {} }, 'https://x.example/': { sources: { d: { title: 'X', lastVisitTime: 5, visitCount: 1 } } } } }, 2);
  assert.deepEqual(Object.keys(normalized.entries), ['https://x.example/']);
  assert.equal(normalized.entries['https://x.example/'].visitCount, 1);
  assert.deepEqual(normalizeShard(null, 0), emptyShard(0));
});
