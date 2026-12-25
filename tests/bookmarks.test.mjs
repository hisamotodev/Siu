import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROOT_GUIDS,
  countBookmarks,
  createEmptyBookmarkState,
  diffLocalBookmarks,
  mergeBookmarkStates,
  restrictStateToRoots,
  sortChildGuids,
} from '../extension/src/background/merge-bookmarks.js';
import { stableStringify } from '../extension/src/shared/canonical.js';

const T0 = 1_700_000_000_000;

/** Build the `current` array expected by diffLocalBookmarks from a simple spec. */
function localCurrent(childrenByParent) {
  // childrenByParent: { 'root:bar': [{guid,title,url}|{guid,title,children:[...]}], ... }
  const out = [];
  ROOT_GUIDS.forEach((rootGuid, idx) => {
    out.push({
      guid: rootGuid,
      parentGuid: null,
      title: rootGuid,
      url: null,
      dateAdded: 0,
      localIndex: idx,
    });
  });
  const walk = (parentGuid, items) => {
    (items || []).forEach((item, index) => {
      out.push({
        guid: item.guid,
        parentGuid,
        title: item.title,
        url: item.url || null,
        dateAdded: item.dateAdded ?? T0,
        localIndex: index,
      });
      if (item.children) walk(item.guid, item.children);
    });
  };
  for (const rootGuid of ROOT_GUIDS) walk(rootGuid, childrenByParent[rootGuid] || []);
  return out;
}

test('first sync exports local bookmarks with stable fields', () => {
  const current = localCurrent({
    'root:bar': [
      { guid: 'b1', title: 'Example', url: 'https://example.com/' },
      { guid: 'f1', title: 'Folder' },
    ],
    'root:other': [{ guid: 'b2', title: 'Other', url: 'https://other.example/' }],
  });
  const { state, changed } = diffLocalBookmarks(null, current, { now: T0, deviceId: 'dev-a' });
  assert.equal(changed, true);
  assert.equal(state.nodes.b1.parentGuid, 'root:bar');
  assert.equal(state.nodes.b1.updatedAt, T0);
  assert.equal(state.nodes.b1.updatedBy, 'dev-a');
  assert.deepEqual(sortChildGuids(state, 'root:bar'), ['b1', 'f1']);
  assert.equal(countBookmarks(state).bookmarks, 2);
  assert.equal(countBookmarks(state).folders, 1);
});

test('empty local tree (only roots) reports no change', () => {
  const { changed, state } = diffLocalBookmarks(
    null,
    localCurrent({}),
    { now: T0, deviceId: 'dev-a' },
  );
  assert.equal(changed, false);
  assert.deepEqual(Object.keys(state.nodes).sort(), [...ROOT_GUIDS].sort());
});

test('unchanged tree on second diff reports no change and keeps timestamps', () => {
  const current = localCurrent({
    'root:bar': [{ guid: 'b1', title: 'Example', url: 'https://example.com/' }],
  });
  const first = diffLocalBookmarks(null, current, { now: T0, deviceId: 'dev-a' }).state;
  const second = diffLocalBookmarks(first, current, { now: T0 + 5000, deviceId: 'dev-a' });
  assert.equal(second.changed, false);
  assert.equal(second.state.nodes.b1.updatedAt, T0);
});

test('two devices merge without losing either side\'s bookmarks', () => {
  const deviceA = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [{ guid: 'a1', title: 'A', url: 'https://a.example/' }],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;
  const deviceB = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [{ guid: 'b1', title: 'B', url: 'https://b.example/' }],
    }),
    { now: T0 + 1000, deviceId: 'dev-b' },
  ).state;

  const mergedForB = mergeBookmarkStates(deviceA, deviceB, { now: T0 + 1000 });
  assert.ok(mergedForB.nodes.a1);
  assert.ok(mergedForB.nodes.b1);
  assert.deepEqual(sortChildGuids(mergedForB, 'root:bar'), ['a1', 'b1']);

  // Device A pulls the merged state: no new local changes, merge is stable.
  const mergedForA = mergeBookmarkStates(mergedForB, deviceA, { now: T0 + 2000 });
  assert.ok(mergedForA.nodes.a1);
  assert.ok(mergedForA.nodes.b1);
  assert.equal(stableStringify(mergeBookmarkStates(deviceB, deviceA, { now: T0 + 1000 }).nodes),
    stableStringify(mergedForB.nodes));
});

test('deletion produces a tombstone and wins over an older live node', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [
        { guid: 'a1', title: 'A', url: 'https://a.example/' },
        { guid: 'a2', title: 'A2', url: 'https://a2.example/' },
      ],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;

  // Device B has not changed anything, but merges base first.
  const bState = mergeBookmarkStates(base, createEmptyBookmarkState(T0), { now: T0 });

  // Device A deletes a1.
  const aLocal = diffLocalBookmarks(
    base,
    localCurrent({
      'root:bar': [{ guid: 'a2', title: 'A2', url: 'https://a2.example/' }],
    }),
    { now: T0 + 10_000, deviceId: 'dev-a' },
  );
  assert.equal(aLocal.changed, true);
  assert.ok(aLocal.state.nodes.a1.deletedAt);

  const mergedRemote = mergeBookmarkStates(bState, aLocal.state, { now: T0 + 10_000 });
  assert.ok(mergedRemote.nodes.a1.deletedAt);
  assert.deepEqual(sortChildGuids(mergedRemote, 'root:bar'), ['a2']);

  // Device B sees the deletion after merging (its snapshot was bState).
  const bLocalAfter = diffLocalBookmarks(
    bState,
    localCurrent({
      'root:bar': [
        { guid: 'a1', title: 'A', url: 'https://a.example/' },
        { guid: 'a2', title: 'A2', url: 'https://a2.example/' },
      ],
    }),
    { now: T0 + 11_000, deviceId: 'dev-b' },
  );
  const mergedForB = mergeBookmarkStates(mergedRemote, bLocalAfter.state, { now: T0 + 11_000 });
  assert.ok(mergedForB.nodes.a1.deletedAt);
  assert.deepEqual(sortChildGuids(mergedForB, 'root:bar'), ['a2']);
});

test('tombstones expire after the retention window', () => {
  const ttl = 1000;
  const base = diffLocalBookmarks(
    null,
    localCurrent({ 'root:bar': [{ guid: 'a1', title: 'A', url: 'https://a.example/' }] }),
    { now: T0, deviceId: 'dev-a' },
  ).state;
  const removed = diffLocalBookmarks(
    base,
    localCurrent({}),
    { now: T0 + 100, deviceId: 'dev-a' },
  ).state;
  const beforeExpiry = mergeBookmarkStates(null, removed, { now: T0 + 500, tombstoneTtlMs: ttl });
  assert.ok(beforeExpiry.nodes.a1);
  const afterExpiry = mergeBookmarkStates(null, removed, {
    now: T0 + 5000,
    tombstoneTtlMs: ttl,
  });
  assert.equal(afterExpiry.nodes.a1, undefined);
});

test('concurrent edits resolve with last-writer-wins deterministically', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({ 'root:bar': [{ guid: 'a1', title: 'Original', url: 'https://a.example/' }] }),
    { now: T0, deviceId: 'dev-a' },
  ).state;

  const editA = diffLocalBookmarks(
    base,
    localCurrent({ 'root:bar': [{ guid: 'a1', title: 'From A', url: 'https://a.example/' }] }),
    { now: T0 + 2000, deviceId: 'dev-a' },
  ).state;
  const editB = diffLocalBookmarks(
    base,
    localCurrent({ 'root:bar': [{ guid: 'a1', title: 'From B', url: 'https://a.example/' }] }),
    { now: T0 + 3000, deviceId: 'dev-b' },
  ).state;

  const merged1 = mergeBookmarkStates(editA, editB, { now: T0 + 4000 });
  const merged2 = mergeBookmarkStates(editB, editA, { now: T0 + 4000 });
  assert.equal(merged1.nodes.a1.title, 'From B');
  assert.equal(merged2.nodes.a1.title, 'From B');
  assert.deepEqual(merged1.nodes, merged2.nodes);
});

test('new siblings get fractional orders between existing neighbours', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [
        { guid: 'a1', title: 'A', url: 'https://a.example/' },
        { guid: 'a3', title: 'C', url: 'https://c.example/' },
      ],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;

  // Insert a2 between a1 and a3.
  const inserted = diffLocalBookmarks(
    base,
    localCurrent({
      'root:bar': [
        { guid: 'a1', title: 'A', url: 'https://a.example/' },
        { guid: 'a2', title: 'B', url: 'https://b.example/' },
        { guid: 'a3', title: 'C', url: 'https://c.example/' },
      ],
    }),
    { now: T0 + 1000, deviceId: 'dev-a' },
  );
  assert.equal(inserted.changed, true);
  assert.deepEqual(sortChildGuids(inserted.state, 'root:bar'), ['a1', 'a2', 'a3']);
  const [o1, o2, o3] = ['a1', 'a2', 'a3'].map((g) => inserted.state.nodes[g].order);
  assert.ok(o1 < o2 && o2 < o3, `orders: ${o1}, ${o2}, ${o3}`);
  // Existing siblings keep their timestamps when only a new item is inserted.
  assert.equal(inserted.state.nodes.a1.updatedAt, T0);
  assert.equal(inserted.state.nodes.a3.updatedAt, T0);
  assert.equal(inserted.state.nodes.a2.updatedAt, T0 + 1000);
});

test('moving a bookmark to another folder updates parent and order', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [{ guid: 'a1', title: 'A', url: 'https://a.example/' }],
      'root:other': [{ guid: 'o1', title: 'O', url: 'https://o.example/' }],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;

  const moved = diffLocalBookmarks(
    base,
    localCurrent({
      'root:bar': [{ guid: 'o1', title: 'O', url: 'https://o.example/' }],
      'root:other': [{ guid: 'a1', title: 'A', url: 'https://a.example/' }],
    }),
    { now: T0 + 1000, deviceId: 'dev-a' },
  ).state;
  assert.equal(moved.nodes.o1.parentGuid, 'root:bar');
  assert.equal(moved.nodes.a1.parentGuid, 'root:other');
  assert.equal(moved.nodes.a1.updatedAt, T0 + 1000);
  assert.deepEqual(sortChildGuids(moved, 'root:bar'), ['o1']);
  assert.deepEqual(sortChildGuids(moved, 'root:other'), ['a1']);
});

test('reordering siblings updates orders and stays merged', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [
        { guid: 'a1', title: 'A', url: 'https://a.example/' },
        { guid: 'a2', title: 'B', url: 'https://b.example/' },
        { guid: 'a3', title: 'C', url: 'https://c.example/' },
      ],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;

  const reordered = diffLocalBookmarks(
    base,
    localCurrent({
      'root:bar': [
        { guid: 'a3', title: 'C', url: 'https://c.example/' },
        { guid: 'a1', title: 'A', url: 'https://a.example/' },
        { guid: 'a2', title: 'B', url: 'https://b.example/' },
      ],
    }),
    { now: T0 + 1000, deviceId: 'dev-a' },
  );
  assert.equal(reordered.changed, true);
  assert.deepEqual(sortChildGuids(reordered.state, 'root:bar'), ['a3', 'a1', 'a2']);
});

test('removing a folder tombstones its descendants too', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [
        {
          guid: 'f1',
          title: 'Folder',
          children: [
            { guid: 'b1', title: 'Inner', url: 'https://inner.example/' },
            { guid: 'f2', title: 'Sub', children: [{ guid: 'b2', title: 'Deep', url: 'https://deep.example/' }] },
          ],
        },
      ],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;
  assert.deepEqual(Object.keys(base.nodes).sort(), [...ROOT_GUIDS, 'b1', 'b2', 'f1', 'f2'].sort());

  const removed = diffLocalBookmarks(base, localCurrent({}), { now: T0 + 1000, deviceId: 'dev-a' }).state;
  for (const guid of ['f1', 'b1', 'f2', 'b2']) {
    assert.ok(removed.nodes[guid].deletedAt, `${guid} should be tombstoned`);
  }
  const merged = mergeBookmarkStates(base, removed, { now: T0 + 2000 });
  assert.deepEqual(sortChildGuids(merged, 'root:bar'), []);
});

test('restrictStateToRoots drops unsupported roots and their subtree', () => {
  const base = diffLocalBookmarks(
    null,
    localCurrent({
      'root:bar': [{ guid: 'a1', title: 'A', url: 'https://a.example/' }],
      'root:mobile': [{ guid: 'm1', title: 'M', url: 'https://m.example/' }],
    }),
    { now: T0, deviceId: 'dev-a' },
  ).state;
  const restricted = restrictStateToRoots(base, ['root:bar', 'root:other']);
  assert.ok(restricted.nodes.a1);
  assert.equal(restricted.nodes.m1, undefined);
  assert.equal(restricted.nodes['root:mobile'], undefined);

  // A platform without mobile bookmarks does not tombstone them.
  const diff = diffLocalBookmarks(
    base,
    localCurrent({ 'root:bar': [{ guid: 'a1', title: 'A', url: 'https://a.example/' }] }),
    { now: T0 + 1000, deviceId: 'dev-a', rootsSupported: ['root:bar', 'root:other'] },
  );
  assert.equal(diff.changed, false);
  assert.equal(diff.state.nodes.m1, undefined);
  assert.equal(diff.state.nodes['root:mobile'], undefined);
});
