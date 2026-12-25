import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VirtualBookmarkStore,
  applyBookmarkStateToStore,
  emptyMapping,
  extractLocalBookmarks,
} from '../extension/src/background/bookmark-store.js';
import {
  diffLocalBookmarks,
  mergeBookmarkStates,
  sortChildGuids,
} from '../extension/src/background/merge-bookmarks.js';

class MemoryAdapter {
  constructor() {
    this.data = null;
  }
  async load() {
    return this.data;
  }
  async save(value) {
    this.data = structuredClone(value);
  }
}

function makeDevice(deviceId) {
  const store = new VirtualBookmarkStore(new MemoryAdapter());
  const mapping = emptyMapping();
  const device = {
    id: deviceId,
    store,
    mapping,
    snapshot: null,
    clock: 1_700_000_000_000,
    async sync(remote) {
      this.clock += 1000;
      const extracted = await extractLocalBookmarks(this.store, this.mapping);
      const diff = diffLocalBookmarks(this.snapshot, extracted.nodes, {
        now: this.clock,
        deviceId: this.id,
        rootsSupported: extracted.rootsSupported,
      });
      const merged = mergeBookmarkStates(remote.state, diff.state, { now: this.clock });
      const stats = await applyBookmarkStateToStore(merged, this.store, this.mapping);
      remote.state = merged;
      this.snapshot = merged;
      return { diff, merged, stats };
    },
  };
  return device;
}

async function addBookmark(device, parentLocalId, title, url) {
  return device.store.create({ parentId: parentLocalId, title, url });
}

async function addFolder(device, parentLocalId, title) {
  return device.store.create({ parentId: parentLocalId, title });
}

function flatten(tree) {
  const out = [];
  const walk = (items, depth) => {
    for (const child of items || []) {
      out.push({ id: child.id, title: child.title, url: child.url || null, depth });
      if (!child.url) walk(child.children, depth + 1);
    }
  };
  for (const root of tree.children || []) walk(root.children, 0);
  return out;
}

test('two virtual devices converge (add, propagate, delete)', async () => {
  const remote = { state: null };
  const a = makeDevice('dev-a');
  const b = makeDevice('dev-b');

  const folder = await addFolder(a, '1', 'Work');
  await addBookmark(a, folder.id, 'GitHub', 'https://github.com/');
  await addBookmark(a, '1', 'Example', 'https://example.com/');

  const firstSync = await a.sync(remote);
  assert.equal(firstSync.stats.created, 0); // local nodes already exist; nothing to create locally
  assert.deepEqual(sortChildGuids(firstSync.merged, 'root:bar').length, 2);

  const bSync = await b.sync(remote);
  assert.equal(bSync.stats.created, 3); // folder + 2 bookmarks created locally on B
  const bTree = await b.store.getTree();
  const flatB = flatten(bTree);
  assert.deepEqual(
    flatB.map((n) => [n.title, n.url]),
    [
      ['Work', null],
      ['GitHub', 'https://github.com/'],
      ['Example', 'https://example.com/'],
    ],
  );

  // Second sync on B must be a no-op (no ping-pong).
  const bAgain = await b.sync(remote);
  assert.equal(bAgain.diff.changed, false);
  assert.deepEqual(bAgain.stats, { created: 0, updated: 0, moved: 0, removed: 0 });

  // B adds a bookmark, A pulls it.
  await addBookmark(b, '1', 'From B', 'https://b.example/');
  await b.sync(remote);
  const aSync2 = await a.sync(remote);
  assert.equal(aSync2.stats.created, 1);
  const flatA = flatten(await a.store.getTree());
  assert.ok(flatA.some((n) => n.url === 'https://b.example/'));

  // A deletes "Example"; B removes it after syncing.
  const exampleLocalId = a.mapping.guidToLocal[
    Object.values(a.snapshot.nodes).find((n) => n.url === 'https://example.com/').guid
  ];
  await a.store.remove(exampleLocalId);
  const aSync3 = await a.sync(remote);
  assert.ok(aSync3.diff.changed);
  const bSync3 = await b.sync(remote);
  assert.equal(bSync3.stats.removed, 1);
  const flatB3 = flatten(await b.store.getTree());
  assert.equal(flatB3.some((n) => n.url === 'https://example.com/'), false);
  // The folder and its child are untouched.
  assert.ok(flatB3.some((n) => n.title === 'GitHub'));
});

test('rename and url update propagate', async () => {
  const remote = { state: null };
  const a = makeDevice('dev-a');
  const b = makeDevice('dev-b');
  const bm = await addBookmark(a, '1', 'Old title', 'https://old.example/');
  await a.sync(remote);
  await b.sync(remote);

  await a.store.update(bm.id, { title: 'New title', url: 'https://new.example/' });
  await a.sync(remote);
  const res = await b.sync(remote);
  assert.equal(res.stats.updated, 1);

  const guid = Object.values(a.snapshot.nodes).find((n) => n.url === 'https://new.example/').guid;
  const bLocalId = b.mapping.guidToLocal[guid];
  const node = await b.store.get(bLocalId);
  assert.equal(node.title, 'New title');
  assert.equal(node.url, 'https://new.example/');
});

test('moving into a folder and reordering propagate order', async () => {
  const remote = { state: null };
  const a = makeDevice('dev-a');
  const b = makeDevice('dev-b');
  const f = await addFolder(a, '1', 'Folder');
  const one = await addBookmark(a, '1', 'One', 'https://one.example/');
  const two = await addBookmark(a, '1', 'Two', 'https://two.example/');
  await a.sync(remote);
  await b.sync(remote);

  // Move "One" into Folder and put "Two" before the folder? Keep it simple:
  await a.store.move(one.id, { parentId: f.id, index: 0 });
  await a.sync(remote);
  await b.sync(remote);

  const flatB = flatten(await b.store.getTree());
  const folderNode = flatten(await b.store.getTree()).find((n) => n.title === 'Folder');
  assert.ok(folderNode);
  // Check One is inside Folder on B by walking the tree.
  const treeB = await b.store.getTree();
  const bar = treeB.children[0];
  const folderOnB = bar.children.find((c) => c.title === 'Folder');
  assert.deepEqual(folderOnB.children.map((c) => c.title), ['One']);
  assert.deepEqual(bar.children.filter((c) => c.url).map((c) => c.title), ['Two']);
  void flatB;

  // Reorder on B: Two before Folder.
  const barOnB = treeB.children[0];
  const twoOnB = barOnB.children.find((c) => c.title === 'Two');
  const folderOnB2 = barOnB.children.find((c) => c.title === 'Folder');
  await b.store.move(folderOnB2.id, { parentId: '1', index: 0 });
  await b.store.move(twoOnB.id, { parentId: '1', index: 1 });
  await b.sync(remote);
  await a.sync(remote);
  const barOnA = (await a.store.getTree()).children[0];
  assert.deepEqual(barOnA.children.map((c) => c.title), ['Folder', 'Two']);
  void two;
});

test('concurrent additions on both devices are both kept', async () => {
  const remote = { state: null };
  const a = makeDevice('dev-a');
  const b = makeDevice('dev-b');
  await addBookmark(a, '1', 'A', 'https://a.example/');
  await addBookmark(b, '1', 'B', 'https://b.example/');
  await a.sync(remote);
  // B has a local, not-yet-synced bookmark; merge with remote A state.
  await b.sync(remote);
  await a.sync(remote);
  const titlesA = (await a.store.getTree()).children[0].children.map((c) => c.title).sort();
  const titlesB = (await b.store.getTree()).children[0].children.map((c) => c.title).sort();
  assert.deepEqual(titlesA, ['A', 'B']);
  assert.deepEqual(titlesB, ['A', 'B']);
});

test('unsupported root on a platform is preserved remotely', async () => {
  const remote = { state: null };
  const desktop = makeDevice('desktop');
  const mobile = makeDevice('mobile');
  // Simulate a platform without the mobile root by customising sync extraction.
  await addBookmark(desktop, '3', 'Mobile Bookmark', 'https://m.example/');
  await addBookmark(desktop, '1', 'Desktop Bookmark', 'https://d.example/');
  await desktop.sync(remote);

  // Mobile device: restrict extraction/apply to bar + other only.
  const origExtract = mobile.sync.bind(mobile);
  mobile.sync = async (rem) => {
    mobile.clock += 1000;
    const extracted = await extractLocalBookmarks(mobile.store, mobile.mapping);
    const nodes = extracted.nodes.filter((n) =>
      !['root:mobile'].includes(n.guid) && !n.guid.startsWith('root:mobile'),
    );
    // Filter out nodes under mobile root.
    const mobileGuids = new Set();
    const walk = (parent) => {
      for (const n of extracted.nodes) {
        if (n.parentGuid === parent) {
          mobileGuids.add(n.guid);
          walk(n.guid);
        }
      }
    };
    walk('root:mobile');
    const filtered = extracted.nodes.filter((n) => !mobileGuids.has(n.guid));
    const roots = extracted.rootsSupported.filter((r) => r !== 'root:mobile');
    const diff = diffLocalBookmarks(mobile.snapshot, filtered, {
      now: mobile.clock,
      deviceId: mobile.id,
      rootsSupported: roots,
    });
    const merged = mergeBookmarkStates(rem.state, diff.state, { now: mobile.clock });
    await applyBookmarkStateToStore(merged, mobile.store, mobile.mapping, { rootsSupported: roots });
    rem.state = merged;
    mobile.snapshot = merged;
    return { diff, merged };
  };

  await mobile.sync(remote);
  // Mobile did not delete desktop's mobile bookmark.
  assert.ok(remote.state.nodes['root:mobile']);
  assert.ok(Object.values(remote.state.nodes).some((n) => n.title === 'Mobile Bookmark' && !n.deletedAt));
  assert.ok(Object.values(remote.state.nodes).some((n) => n.title === 'Desktop Bookmark' && !n.deletedAt));
  // Desktop's bookmark arrived on mobile.
  const flatMobile = flatten(await mobile.store.getTree()).map((n) => n.title);
  assert.ok(flatMobile.includes('Desktop Bookmark'));
  assert.ok(!flatMobile.includes('Mobile Bookmark'));

  // Desktop syncing again keeps everything.
  await desktop.sync(remote);
  assert.ok(remote.state.nodes['root:mobile']);
  void origExtract;
});
