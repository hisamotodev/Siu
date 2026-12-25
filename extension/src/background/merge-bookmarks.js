// Pure bookmark synchronisation logic (no chrome.* dependencies).
//
// The bookmark tree is modelled as a map of globally unique nodes (`guid`).
// Each device keeps the mapping localId <-> guid in chrome.storage.local.
// Nodes carry `updatedAt` + `updatedBy` so concurrent edits resolve with
// last-writer-wins (ties broken deterministically by `updatedBy` and content).
// Deletions become tombstones (`deletedAt`) that are kept for a retention
// window so offline devices cannot resurrect removed bookmarks.
//
// Sibling order is stored as fractional `order` numbers. Existing orders are
// preserved unless siblings are actually reordered; new nodes get a value
// between their neighbours, or the whole sibling list is renumbered when the
// gap becomes too small.

import { stableStringify } from '../shared/canonical.js';

export const BOOKMARK_STATE_VERSION = 1;
export const ROOT_DEFS = [
  { guid: 'root:bar', key: 'bar', title: 'Bookmarks Bar', order: 0 },
  { guid: 'root:other', key: 'other', title: 'Other Bookmarks', order: 1 },
  { guid: 'root:mobile', key: 'mobile', title: 'Mobile Bookmarks', order: 2 },
];
export const ROOT_GUIDS = ROOT_DEFS.map((r) => r.guid);
export const ROOT_BY_GUID = new Map(ROOT_DEFS.map((r) => [r.guid, r]));
export const DEFAULT_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const ORDER_STEP = 1024;
const MIN_ORDER_GAP = 1e-4;

export function isRootGuid(guid) {
  return ROOT_BY_GUID.has(guid);
}

export function createEmptyBookmarkState(now = Date.now()) {
  const nodes = {};
  for (const def of ROOT_DEFS) {
    nodes[def.guid] = {
      guid: def.guid,
      parentGuid: null,
      title: def.title,
      url: null,
      dateAdded: 0,
      order: def.order,
      updatedAt: 0,
      updatedBy: '',
      deletedAt: null,
      isRoot: true,
    };
  }
  return { version: BOOKMARK_STATE_VERSION, updatedAt: now, nodes };
}

export function rootGuidForNode(guid, nodes) {
  let cur = nodes?.[guid];
  for (let hops = 0; cur && hops < 256; hops += 1) {
    if (isRootGuid(cur.guid)) return cur.guid;
    if (!cur.parentGuid) return null;
    cur = nodes[cur.parentGuid];
  }
  return null;
}

/** Non-deleted children of a folder, in display order. */
export function sortChildGuids(state, parentGuid) {
  const nodes = state?.nodes || {};
  const children = [];
  for (const node of Object.values(nodes)) {
    if (node.deletedAt || node.parentGuid !== parentGuid) continue;
    if (isRootGuid(node.guid)) continue;
    children.push(node);
  }
  children.sort(
    (a, b) =>
      (a.order ?? 0) - (b.order ?? 0) ||
      (a.dateAdded ?? 0) - (b.dateAdded ?? 0) ||
      (a.guid < b.guid ? -1 : a.guid > b.guid ? 1 : 0),
  );
  return children.map((n) => n.guid);
}

/**
 * Compare the local bookmark tree against the last synced snapshot and produce
 * a complete local state document (current nodes with `updatedAt` only bumped
 * for changed nodes, plus tombstones for local removals).
 *
 * @param {object|null} prev previous synced state (may be null on first sync)
 * @param {Array<{guid:string,parentGuid:string|null,title:string,url:string|null,dateAdded:number,localIndex:number}>} current
 * @param {{now:number, deviceId:string, rootsSupported?:Iterable<string>}} opts
 * @returns {{state: object, changed: boolean}}
 */
export function diffLocalBookmarks(prev, current, { now, deviceId, rootsSupported } = {}) {
  const prevNodes = prev?.nodes || {};
  const supported = new Set(rootsSupported || ROOT_GUIDS);
  const currentByGuid = new Map();
  for (const node of current || []) {
    if (!node || !node.guid) continue;
    currentByGuid.set(node.guid, node);
  }

  const out = {};
  let changed = false;

  // 1. Roots (canonical fields, never edited locally).
  for (const def of ROOT_DEFS) {
    if (!supported.has(def.guid)) continue;
    const p = prevNodes[def.guid];
    out[def.guid] = {
      guid: def.guid,
      parentGuid: null,
      title: def.title,
      url: null,
      dateAdded: p?.dateAdded ?? 0,
      order: def.order,
      updatedAt: p?.updatedAt ?? 0,
      updatedBy: p?.updatedBy ?? '',
      deletedAt: null,
      isRoot: true,
    };
  }

  // 2. Current nodes.
  const byParent = new Map();
  for (const node of current || []) {
    if (!node || !node.guid || isRootGuid(node.guid)) continue;
    const p = prevNodes[node.guid];
    const live = p && !p.deletedAt ? p : null;
    const url = node.url || null;
    const outNode = {
      guid: node.guid,
      parentGuid: node.parentGuid,
      title: node.title ?? '',
      url,
      dateAdded: live ? live.dateAdded : node.dateAdded || now,
      order: live && live.parentGuid === node.parentGuid ? live.order : null,
      updatedAt: live ? live.updatedAt : now,
      updatedBy: live ? live.updatedBy : deviceId,
      deletedAt: null,
    };
    if (!live || live.parentGuid !== node.parentGuid || live.title !== outNode.title || (live.url || null) !== url) {
      changed = true;
      if (live) {
        outNode.updatedAt = now;
        outNode.updatedBy = deviceId;
      }
    }
    out[node.guid] = outNode;
    if (!byParent.has(node.parentGuid)) byParent.set(node.parentGuid, []);
    byParent.get(node.parentGuid).push(node);
  }

  // Drop nodes that live under a root we do not support on this platform.
  // (Callers usually filter already; this keeps the merge state clean.)
  const supportedCache = new Map();
  const isSupportedGuid = (guid) => {
    if (supportedCache.has(guid)) return supportedCache.get(guid);
    const root = rootGuidForNode(guid, out);
    const ok = root != null && supported.has(root);
    supportedCache.set(guid, ok);
    return ok;
  };
  for (const guid of Object.keys(out)) {
    if (isRootGuid(guid)) continue;
    if (!isSupportedGuid(guid)) {
      delete out[guid];
      changed = true;
    }
  }

  // 3. Sibling ordering per parent.
  for (const [parentGuid, rawGroup] of byParent.entries()) {
    if (!out[parentGuid] && !isRootGuid(parentGuid)) continue;
    const group = rawGroup
      .filter((n) => out[n.guid])
      .sort((a, b) => (a.localIndex ?? 0) - (b.localIndex ?? 0));
    if (group.length === 0) continue;
    const seq = group.map((n) => n.guid);

    const prevChildren = sortChildGuids(prev, parentGuid).filter(
      (guid) => prevNodes[guid] && !prevNodes[guid].deletedAt && isSupportedGuid(guid),
    );
    const existing = seq.filter((guid) => {
      const p = prevNodes[guid];
      return p && !p.deletedAt && p.parentGuid === parentGuid;
    });
    const prevExisting = prevChildren.filter((guid) => existing.includes(guid));
    const reordered = existing.join('\u0000') !== prevExisting.join('\u0000');

    if (reordered) {
      seq.forEach((guid, index) => {
        const n = out[guid];
        const nextOrder = (index + 1) * ORDER_STEP;
        if (n.order !== nextOrder || n.updatedAt !== now) {
          changed = true;
          n.order = nextOrder;
          n.updatedAt = now;
          n.updatedBy = deviceId;
        }
      });
      continue;
    }

    // Assign fractional orders to runs of new / moved-in nodes.
    let fallbackRenumber = false;
    let i = 0;
    while (i < seq.length) {
      const node = out[seq[i]];
      if (node.order !== null && node.order !== undefined) {
        i += 1;
        continue;
      }
      let j = i;
      while (j < seq.length && (out[seq[j]].order === null || out[seq[j]].order === undefined)) j += 1;
      const leftOrder = i > 0 ? out[seq[i - 1]].order : 0;
      const rightNode = j < seq.length ? out[seq[j]] : null;
      const rightOrder = rightNode ? rightNode.order : leftOrder + ORDER_STEP * (j - i + 1);
      if (rightOrder - leftOrder < MIN_ORDER_GAP * (j - i + 1)) {
        fallbackRenumber = true;
        break;
      }
      const count = j - i;
      for (let k = 0; k < count; k += 1) {
        const n = out[seq[i + k]];
        n.order = leftOrder + ((rightOrder - leftOrder) * (k + 1)) / (count + 1);
        n.updatedAt = now;
        n.updatedBy = deviceId;
        changed = true;
      }
      i = j;
    }
    if (fallbackRenumber) {
      seq.forEach((guid, index) => {
        const n = out[guid];
        n.order = (index + 1) * ORDER_STEP;
        n.updatedAt = now;
        n.updatedBy = deviceId;
      });
      changed = true;
    }
  }

  // 4. Tombstones for removed local bookmarks.
  for (const [guid, p] of Object.entries(prevNodes)) {
    if (!p || isRootGuid(guid) || p.deletedAt) continue;
    if (currentByGuid.has(guid)) continue;
    const root = rootGuidForNode(guid, prevNodes);
    if (!root || !supported.has(root)) continue;
    out[guid] = {
      guid,
      parentGuid: p.parentGuid ?? null,
      title: p.title ?? '',
      url: p.url || null,
      dateAdded: p.dateAdded || 0,
      order: typeof p.order === 'number' ? p.order : 0,
      updatedAt: now,
      updatedBy: deviceId,
      deletedAt: now,
    };
    changed = true;
  }

  return {
    state: { version: BOOKMARK_STATE_VERSION, updatedAt: now, nodes: out },
    changed,
  };
}

function cloneNode(node) {
  return {
    guid: node.guid,
    parentGuid: node.parentGuid ?? null,
    title: node.title ?? '',
    url: node.url || null,
    dateAdded: node.dateAdded ?? 0,
    order: typeof node.order === 'number' ? node.order : 0,
    updatedAt: node.updatedAt ?? 0,
    updatedBy: node.updatedBy ?? '',
    deletedAt: node.deletedAt ?? null,
    ...(node.isRoot ? { isRoot: true } : {}),
  };
}

/**
 * Merge two bookmark state documents (remote + local contribution).
 * Deterministic and commutative apart from `now` used for pruning/updatedAt.
 */
export function mergeBookmarkStates(remote, local, { now = Date.now(), tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS } = {}) {
  const remoteNodes = remote?.nodes || {};
  const localNodes = local?.nodes || {};
  const merged = {};
  const guids = new Set([...Object.keys(remoteNodes), ...Object.keys(localNodes)]);

  for (const guid of guids) {
    const r = remoteNodes[guid];
    const l = localNodes[guid];
    let winner;
    if (r && l) winner = pickWinner(r, l);
    else winner = l || r;
    if (!winner) continue;
    if (winner.deletedAt && now - winner.deletedAt > tombstoneTtlMs) {
      if (!isRootGuid(guid)) continue;
    }
    merged[guid] = cloneNode({ ...winner, guid });
  }

  // Roots always exist with canonical fields.
  const empty = createEmptyBookmarkState(now);
  for (const def of ROOT_DEFS) {
    const existing = merged[def.guid];
    merged[def.guid] = {
      ...empty.nodes[def.guid],
      dateAdded: existing?.dateAdded ?? 0,
      updatedAt: existing?.updatedAt ?? 0,
      updatedBy: existing?.updatedBy ?? '',
    };
  }

  // Drop live nodes that are orphaned (unreachable from a root). Tombstones
  // are kept until their retention window expires so deletions propagate.
  const childrenByParent = new Map();
  for (const node of Object.values(merged)) {
    if (isRootGuid(node.guid) || node.deletedAt) continue;
    if (!childrenByParent.has(node.parentGuid)) childrenByParent.set(node.parentGuid, []);
    childrenByParent.get(node.parentGuid).push(node.guid);
  }
  const reachable = new Set();
  const queue = [...ROOT_GUIDS];
  while (queue.length) {
    const guid = queue.shift();
    if (reachable.has(guid)) continue;
    const node = merged[guid];
    if (!node || (node.deletedAt && !isRootGuid(guid))) continue;
    reachable.add(guid);
    for (const childGuid of childrenByParent.get(guid) || []) queue.push(childGuid);
  }
  for (const guid of Object.keys(merged)) {
    const node = merged[guid];
    if (!reachable.has(guid) && !node.deletedAt) delete merged[guid];
  }

  const nodes = {};
  for (const guid of Object.keys(merged).sort()) nodes[guid] = cloneNode(merged[guid]);

  return {
    version: BOOKMARK_STATE_VERSION,
    updatedAt: Math.max(remote?.updatedAt || 0, local?.updatedAt || 0, now),
    nodes,
  };
}

function pickWinner(a, b) {
  const au = a.updatedAt || 0;
  const bu = b.updatedAt || 0;
  if (au !== bu) return au > bu ? a : b;
  const aKey = `${a.updatedBy || ''}\u0000${a.deletedAt ? '1' : '0'}\u0000${stableStringify(a)}`;
  const bKey = `${b.updatedBy || ''}\u0000${b.deletedAt ? '1' : '0'}\u0000${stableStringify(b)}`;
  return aKey >= bKey ? a : b;
}

/** Canonical string for comparing two states. */
export function canonicalBookmarkState(state) {
  return stableStringify(state?.nodes ? state : createEmptyBookmarkState(0));
}

/** Count live (non-deleted, non-root) bookmarks and folders. */
export function countBookmarks(state) {
  let bookmarks = 0;
  let folders = 0;
  for (const node of Object.values(state?.nodes || {})) {
    if (node.deletedAt || isRootGuid(node.guid)) continue;
    if (node.url) bookmarks += 1;
    else folders += 1;
  }
  return { bookmarks, folders };
}

/** Restrict a state to the roots supported by a platform. */
export function restrictStateToRoots(state, rootsSupported) {
  const supported = new Set(rootsSupported || ROOT_GUIDS);
  const nodes = {};
  for (const [guid, node] of Object.entries(state?.nodes || {})) {
    if (isRootGuid(guid)) {
      if (supported.has(guid)) nodes[guid] = cloneNode(node);
      continue;
    }
    const root = rootGuidForNode(guid, state.nodes);
    if (root && supported.has(root)) nodes[guid] = cloneNode(node);
  }
  return { version: BOOKMARK_STATE_VERSION, updatedAt: state?.updatedAt || 0, nodes };
}
