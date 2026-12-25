// Local bookmark stores + applying a merged bookmark state to a store.
//
// Two implementations exist:
//  - ChromeBookmarkStore: wraps chrome.bookmarks (Helium desktop and any
//    Chromium build exposing the bookmarks API).
//  - VirtualBookmarkStore: an extension-managed tree stored in
//    chrome.storage.local. Used on platforms without chrome.bookmarks
//    (e.g. Titanium for Android), so synced bookmarks remain browsable and
//    editable inside the extension.
//
// The reconciliation algorithm is store-agnostic and keeps local ids mapped
// to stable global `guid`s.

import { randomId } from '../shared/bytes.js';
import { ROOT_BY_GUID, ROOT_DEFS, ROOT_GUIDS, sortChildGuids } from './merge-bookmarks.js';

// Chromium's built-in root folder ids. Titles are localised by the browser, so
// we identify roots by id (with a positional fallback for odd builds).
const CHROME_ROOT_IDS = { 1: 'root:bar', 2: 'root:other', 3: 'root:mobile' };

export function emptyMapping() {
  return { localToGuid: {}, guidToLocal: {} };
}

export class ChromeBookmarkStore {
  static isAvailable(scope = globalThis) {
    return Boolean(scope.chrome?.bookmarks && typeof scope.chrome.bookmarks.getTree === 'function');
  }

  constructor(chromeApi = globalThis.chrome) {
    this.api = chromeApi.bookmarks;
  }

  async getTree() {
    const [root] = await this.api.getTree();
    return root;
  }

  async get(id) {
    try {
      const nodes = await this.api.get(id);
      return nodes?.[0] || null;
    } catch {
      return null;
    }
  }

  async getChildren(id) {
    try {
      return await this.api.getChildren(id);
    } catch {
      return [];
    }
  }

  async create(details) {
    return this.api.create(details);
  }

  async update(id, changes) {
    return this.api.update(id, changes);
  }

  async move(id, destination) {
    return this.api.move(id, destination);
  }

  async remove(id) {
    const node = await this.get(id);
    if (!node) return;
    if (node.url) await this.api.remove(id);
    else await this.api.removeTree(id);
  }
}

function defaultVirtualData() {
  const data = {
    version: 1,
    nextId: 4,
    nodes: {
      0: { id: '0', parentId: null, title: '' },
      1: { id: '1', parentId: '0', title: 'Bookmarks Bar' },
      2: { id: '2', parentId: '0', title: 'Other Bookmarks' },
      3: { id: '3', parentId: '0', title: 'Mobile Bookmarks' },
    },
    children: { 0: ['1', '2', '3'], 1: [], 2: [], 3: [] },
  };
  return data;
}

function normalizeVirtualData(saved) {
  if (!saved || typeof saved !== 'object' || !saved.nodes || !saved.children) return defaultVirtualData();
  for (let i = 1; i <= 3; i += 1) {
    const id = String(i);
    if (!saved.nodes[id]) return defaultVirtualData();
    if (!saved.nodes[id].parentId) saved.nodes[id].parentId = '0';
    if (!saved.children[id]) saved.children[id] = [];
  }
  if (!saved.nodes['0']) return defaultVirtualData();
  if (!saved.children['0']) saved.children['0'] = ['1', '2', '3'];
  if (!Number.isFinite(saved.nextId)) saved.nextId = 100;
  return saved;
}

/**
 * Extension-owned bookmark tree (used when chrome.bookmarks is unavailable).
 * Implements the same async interface as ChromeBookmarkStore.
 */
export class VirtualBookmarkStore {
  constructor(adapter) {
    this.adapter = adapter; // { load(): Promise<object|null>, save(object): Promise<void> }
    this.data = null;
  }

  async load() {
    if (this.data) return this.data;
    const saved = await this.adapter.load();
    this.data = normalizeVirtualData(saved ? structuredClone(saved) : null);
    return this.data;
  }

  async persist() {
    await this.adapter.save(this.data);
  }

  async getTree() {
    const data = await this.load();
    const build = (id) => {
      const node = data.nodes[id];
      const out = { id, parentId: node.parentId, title: node.title, dateAdded: node.dateAdded || 0 };
      if (node.url) {
        out.url = node.url;
      } else {
        out.children = (data.children[id] || [])
          .filter((childId) => data.nodes[childId])
          .map((childId, index) => ({ ...build(childId), index }));
      }
      return out;
    };
    return build('0');
  }

  async get(id) {
    const data = await this.load();
    const node = data.nodes[String(id)];
    return node ? { ...node } : null;
  }

  async getChildren(id) {
    const data = await this.load();
    const key = String(id);
    return (data.children[key] || [])
      .filter((childId) => data.nodes[childId])
      .map((childId, index) => ({ ...data.nodes[childId], index }));
  }

  async create({ parentId, title, url, index }) {
    const data = await this.load();
    const parentKey = String(parentId);
    if (!data.nodes[parentKey]) throw new Error('Parent folder not found');
    const id = String(data.nextId);
    data.nextId += 1;
    const node = { id, parentId: parentKey, title: title || '', dateAdded: Date.now() };
    if (url) node.url = url;
    data.nodes[id] = node;
    if (!node.url) data.children[id] = [];
    const siblings = data.children[parentKey] || (data.children[parentKey] = []);
    const at = clampIndex(index, siblings.length);
    siblings.splice(at, 0, id);
    await this.persist();
    return { ...node };
  }

  async update(id, changes) {
    const data = await this.load();
    const key = String(id);
    const node = data.nodes[key];
    if (!node) throw new Error('Bookmark not found');
    if (typeof changes.title === 'string') node.title = changes.title;
    if (typeof changes.url === 'string' && node.url) node.url = changes.url;
    await this.persist();
    return { ...node };
  }

  async move(id, { parentId, index }) {
    const data = await this.load();
    const key = String(id);
    const node = data.nodes[key];
    if (!node) throw new Error('Bookmark not found');
    if (['1', '2', '3'].includes(key)) throw new Error('Root folders cannot be moved');
    const oldParent = node.parentId;
    const oldSiblings = data.children[oldParent] || [];
    const from = oldSiblings.indexOf(key);
    if (from >= 0) oldSiblings.splice(from, 1);
    const parentKey = String(parentId);
    if (!data.nodes[parentKey]) throw new Error('Target folder not found');
    node.parentId = parentKey;
    const siblings = data.children[parentKey] || (data.children[parentKey] = []);
    siblings.splice(clampIndex(index, siblings.length), 0, key);
    await this.persist();
    return { ...node };
  }

  async remove(id) {
    const data = await this.load();
    const key = String(id);
    if (['0', '1', '2', '3'].includes(key)) throw new Error('Root folders cannot be removed');
    const node = data.nodes[key];
    if (!node) return;
    const parentSiblings = data.children[node.parentId] || [];
    const at = parentSiblings.indexOf(key);
    if (at >= 0) parentSiblings.splice(at, 1);
    const drop = (nodeId) => {
      const current = data.nodes[nodeId];
      if (!current) return;
      for (const childId of data.children[nodeId] || []) drop(childId);
      delete data.nodes[nodeId];
      delete data.children[nodeId];
    };
    drop(key);
    await this.persist();
  }
}

function clampIndex(index, length) {
  if (!Number.isInteger(index) || index < 0) return length;
  return Math.min(index, length);
}

/**
 * Read the local tree, assigning stable guids to any unseen local nodes.
 * Mutates `mapping` (localToGuid / guidToLocal) in place.
 */
export async function extractLocalBookmarks(store, mapping, { now = Date.now() } = {}) {
  const tree = await store.getTree();
  const rootChildren = tree?.children || [];
  const nodes = [];
  const rootsSupported = [];

  rootChildren.forEach((rootChild, rootIndex) => {
    if (rootIndex >= ROOT_GUIDS.length) return;
    const rootGuid =
      CHROME_ROOT_IDS[String(rootChild.id)] ||
      (['root:bar', 'root:other', 'root:mobile'].includes(mapping.localToGuid[String(rootChild.id)])
        ? mapping.localToGuid[String(rootChild.id)]
        : ROOT_GUIDS[rootIndex]);
    const localId = String(rootChild.id);
    if (rootsSupported.includes(rootGuid)) return;
    rootsSupported.push(rootGuid);
    mapping.localToGuid[localId] = rootGuid;
    mapping.guidToLocal[rootGuid] = localId;
    const def = ROOT_BY_GUID.get(rootGuid);
    nodes.push({
      guid: rootGuid,
      parentGuid: null,
      title: def.title,
      url: null,
      dateAdded: rootChild.dateAdded || 0,
      localIndex: rootIndex,
      isRoot: true,
    });

    const walk = (folder, parentGuid) => {
      const children = folder.children || [];
      children.forEach((child, index) => {
        const childLocalId = String(child.id);
        let guid = mapping.localToGuid[childLocalId];
        if (!guid) {
          guid = randomId();
          mapping.localToGuid[childLocalId] = guid;
          mapping.guidToLocal[guid] = childLocalId;
        }
        nodes.push({
          guid,
          parentGuid,
          title: child.title || '',
          url: child.url || null,
          dateAdded: child.dateAdded || 0,
          localIndex: index,
        });
        if (!child.url) walk(child, guid);
      });
    };
    walk(rootChild, rootGuid);
  });

  // Drop stale mapping entries for local ids that are not in the tree anymore.
  const seenLocalIds = new Set(nodes.map((n) => mapping.guidToLocal[n.guid]).filter(Boolean));
  const seenGuids = new Set(nodes.map((n) => n.guid));
  for (const [localId, guid] of Object.entries(mapping.localToGuid)) {
    if (!seenLocalIds.has(localId)) {
      delete mapping.localToGuid[localId];
      if (mapping.guidToLocal[guid] === localId) delete mapping.guidToLocal[guid];
    }
  }
  for (const guid of Object.keys(mapping.guidToLocal)) {
    if (!seenGuids.has(guid)) delete mapping.guidToLocal[guid];
  }

  return { nodes, rootsSupported, tree, now };
}

/**
 * Apply a merged bookmark state to a local store.
 * Creates, updates, moves and removes local bookmark nodes to match `state`.
 */
export async function applyBookmarkStateToStore(state, store, mapping, { rootsSupported } = {}) {
  const stats = { created: 0, updated: 0, moved: 0, removed: 0 };
  const tree = await store.getTree();
  const rootChildren = tree?.children || [];

  // Map local root folder ids to canonical root guids.
  const localRoots = new Map(); // rootGuid -> { localId, index }
  rootChildren.forEach((rootChild, rootIndex) => {
    if (rootIndex >= ROOT_GUIDS.length) return;
    const localId = String(rootChild.id);
    const rootGuid =
      CHROME_ROOT_IDS[localId] ||
      (ROOT_GUIDS.includes(mapping.localToGuid[localId])
        ? mapping.localToGuid[localId]
        : ROOT_GUIDS[rootIndex]);
    if (localRoots.has(rootGuid)) return;
    localRoots.set(rootGuid, { localId, index: rootIndex });
    mapping.localToGuid[localId] = rootGuid;
    mapping.guidToLocal[rootGuid] = localId;
  });
  const supportedHere = [...localRoots.keys()].filter(
    (guid) => !rootsSupported || rootsSupported.includes(guid),
  );
  const supportedSet = new Set(supportedHere);

  // Remove mapping entries that are no longer part of any supported root.
  const purgeMappingForUnsupported = () => {
    for (const [guid, localId] of Object.entries(mapping.guidToLocal)) {
      if (ROOT_GUIDS.includes(guid) && !supportedSet.has(guid)) {
        delete mapping.guidToLocal[guid];
        if (mapping.localToGuid[localId] === guid) delete mapping.localToGuid[localId];
      }
    }
  };
  purgeMappingForUnsupported();

  const forgetSubtree = async (node) => {
    if (!node.url) {
      let children = [];
      try {
        children = await store.getChildren(node.id);
      } catch {
        children = [];
      }
      for (const child of children) await forgetSubtree(child);
    }
    const localId = String(node.id);
    const guid = mapping.localToGuid[localId];
    if (guid) {
      delete mapping.localToGuid[localId];
      if (mapping.guidToLocal[guid] === localId) delete mapping.guidToLocal[guid];
    }
  };

  const removeLocalNode = async (node) => {
    await forgetSubtree(node);
    await store.remove(String(node.id));
    stats.removed += 1;
  };

  const reconcileChildren = async (parentLocalId, parentGuid) => {
    const desiredGuids = sortChildGuids(state, parentGuid).filter((guid) => {
      // Defensive: only bookmarks reachable under a supported root.
      return Boolean(state.nodes[guid]);
    });
    const desiredSet = new Set(desiredGuids);

    const localChildren = (await store.getChildren(parentLocalId)) || [];
    for (const child of localChildren) {
      const guid = mapping.localToGuid[String(child.id)];
      if (!guid || !desiredSet.has(guid)) await removeLocalNode(child);
    }

    for (let i = 0; i < desiredGuids.length; i += 1) {
      const guid = desiredGuids[i];
      const desiredNode = state.nodes[guid];
      let localId = mapping.guidToLocal[guid];
      let existing = null;
      if (localId) {
        existing = await store.get(localId);
        if (!existing) {
          delete mapping.guidToLocal[guid];
          if (mapping.localToGuid[localId] === guid) delete mapping.localToGuid[localId];
          localId = null;
        }
      }
      if (!localId) {
        const created = await store.create({
          parentId: parentLocalId,
          index: i,
          title: desiredNode.title || '',
          ...(desiredNode.url ? { url: desiredNode.url } : {}),
        });
        localId = String(created.id);
        mapping.guidToLocal[guid] = localId;
        mapping.localToGuid[localId] = guid;
        stats.created += 1;
        existing = created;
      } else {
        const currentParentId = String(existing.parentId);
        const siblings = (await store.getChildren(currentParentId)) || [];
        const currentIndex = siblings.findIndex((c) => String(c.id) === localId);
        if (currentParentId !== String(parentLocalId) || currentIndex !== i) {
          await store.move(localId, { parentId: parentLocalId, index: i });
          stats.moved += 1;
        }
        const wantUrl = desiredNode.url || null;
        const haveUrl = existing.url || null;
        const wantTitle = desiredNode.title || '';
        if ((existing.title || '') !== wantTitle || haveUrl !== wantUrl) {
          await store.update(localId, wantUrl ? { title: wantTitle, url: wantUrl } : { title: wantTitle });
          stats.updated += 1;
        }
      }
      if (!desiredNode.url) {
        await reconcileChildren(localId, guid);
      }
    }
  };

  for (const rootGuid of supportedHere) {
    const { localId } = localRoots.get(rootGuid);
    await reconcileChildren(localId, rootGuid);
  }

  return stats;
}

/** Snapshot a virtual store for persistence/debugging. */
export async function readVirtualData(store) {
  return structuredClone(await store.load());
}
