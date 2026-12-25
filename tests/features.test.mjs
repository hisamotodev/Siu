import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addRecoveryToVaultMeta,
  createVault,
  decryptJson,
  encryptJson,
  importAesKey,
  unlockVault,
  unlockVaultAny,
  unlockVaultWithRecovery,
} from '../extension/src/shared/crypto.js';
import {
  filterUrlList,
  isExcludedUrl,
  parseExcludedDomains,
} from '../extension/src/shared/url-filter.js';
import {
  buildBookmarksHtml,
  parseBookmarksHtml,
} from '../extension/src/shared/bookmark-html.js';
import {
  generateRecoveryCode,
  isValidRecoveryCode,
  normalizeRecoveryCode,
} from '../extension/src/shared/passphrase.js';
import {
  mergeShardWithLocal,
  removeDeviceFromShard,
  shardIndexForUrl,
} from '../extension/src/background/history-sync.js';
import {
  deleteAllDataFiles,
  createVaultInRepo,
  fetchVaultMeta,
  rotateVaultInRepo,
} from '../extension/src/background/vault.js';
import {
  buildTabsSnapshot,
  normalizeRecentlyClosed,
  tabsSnapshotHash,
} from '../extension/src/background/tabs.js';
import {
  getInbox,
  normalizeInbox,
  removeFromInbox,
  sendToInbox,
} from '../extension/src/background/inbox.js';

class FakeClient {
  constructor() {
    this.files = new Map();
    this.counter = 0;
  }
  async getFile(owner, repo, filePath) {
    const file = this.files.get(filePath);
    return file ? { content: file.content, sha: file.sha } : null;
  }
  async putFile(owner, repo, filePath, { content, sha }) {
    const existing = this.files.get(filePath);
    if (existing && sha !== existing.sha) {
      const err = new Error('sha conflict');
      err.code = 'CONFLICT';
      throw err;
    }
    if (!existing && sha) {
      const err = new Error('sha conflict');
      err.code = 'CONFLICT';
      throw err;
    }
    const newSha = `s${++this.counter}`;
    this.files.set(filePath, { content: String(content), sha: newSha });
    return { sha: newSha };
  }
  async listDir(owner, repo, dir) {
    const out = [];
    for (const [p, f] of this.files) {
      if (!p.startsWith(dir + '/')) continue;
      const rest = p.slice(dir.length + 1);
      if (rest.includes('/')) continue;
      out.push({ name: rest, path: p, sha: f.sha, type: 'file', size: f.content.length });
    }
    return out.length ? out : null;
  }
  async deleteFile(owner, repo, filePath, { sha }) {
    const f = this.files.get(filePath);
    if (!f) {
      const err = new Error('not found');
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (sha && sha !== f.sha) {
      const err = new Error('conflict');
      err.code = 'CONFLICT';
      throw err;
    }
    this.files.delete(filePath);
  }
}

test('excluded domain patterns are normalized and matched by host/suffix', () => {
  assert.deepEqual(
    parseExcludedDomains('https://Bank.Example.com/path\n*.foo.org, bad domain\nbank.example.com'),
    ['bank.example.com', 'foo.org'],
  );
  assert.equal(isExcludedUrl('https://bank.example.com/account', ['bank.example.com']), true);
  assert.equal(isExcludedUrl('https://sub.bank.example.com/', ['bank.example.com']), true);
  assert.equal(isExcludedUrl('https://notbank.example.com/', ['bank.example.com']), false);
  assert.equal(isExcludedUrl('not a url', ['bank.example.com']), false);
  const items = [{ url: 'https://a.example/' }, { url: 'https://bank.example.com/' }];
  assert.deepEqual(filterUrlList(items, ['bank.example.com']).map((i) => i.url), ['https://a.example/']);
  assert.equal(filterUrlList(items, []).length, 2);
});

test('bookmark HTML export/import roundtrip', () => {
  const roots = [
    {
      title: 'Bookmarks Bar',
      children: [
        { title: 'Example & Co', url: 'https://example.com/?a=1&b=2' },
        {
          title: 'Folder "A"',
          children: [{ title: 'Inner <Link>', url: 'https://inner.example/' }],
        },
      ],
    },
    { title: 'Other Bookmarks', children: [] },
  ];
  const html = buildBookmarksHtml(roots);
  assert.ok(html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>'));
  assert.ok(html.includes('HREF="https://example.com/?a=1&amp;b=2"'));
  const parsed = parseBookmarksHtml(html);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].title, 'Bookmarks Bar');
  assert.equal(parsed[0].children[0].url, 'https://example.com/?a=1&b=2');
  assert.equal(parsed[0].children[0].title, 'Example & Co');
  assert.equal(parsed[0].children[1].title, 'Folder "A"');
  assert.equal(parsed[0].children[1].children[0].title, 'Inner <Link>');
  assert.equal(parsed[0].children[1].children[0].url, 'https://inner.example/');

  const unsafe = parseBookmarksHtml(
    '<DL><DT><A HREF="javascript:alert(1)">bad</A><DT><A HREF="https://ok.example/">ok</A></DL>',
  );
  assert.deepEqual(unsafe.map((i) => i.url), ['https://ok.example/']);
});

test('recovery codes unlock the vault key and can be rotated', async () => {
  const { meta, keyBytes, recoveryCode } = await createVault('recovery test passphrase', {
    iterations: 1000,
    withRecovery: true,
  });
  assert.ok(isValidRecoveryCode(recoveryCode));
  assert.match(recoveryCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){5}$/);
  assert.equal(normalizeRecoveryCode(recoveryCode.toLowerCase().replace(/-/g, ' ')).length, 24);
  assert.deepEqual(await unlockVaultWithRecovery(meta, recoveryCode), keyBytes);
  assert.deepEqual(await unlockVaultWithRecovery(meta, recoveryCode.toLowerCase().replace(/-/g, '')), keyBytes);
  const anyRecovery = await unlockVaultAny(meta, recoveryCode);
  assert.equal(anyRecovery.method, 'recovery');
  assert.deepEqual(anyRecovery.keyBytes, keyBytes);
  const anyPass = await unlockVaultAny(meta, 'recovery test passphrase');
  assert.equal(anyPass.method, 'passphrase');
  await assert.rejects(() => unlockVaultAny(meta, 'wrong secret'), (e) => e.code === 'INVALID_PASSPHRASE');
  await assert.rejects(() => unlockVaultWithRecovery(meta, generateRecoveryCode().replace(/./, 'A') + 'X'), (e) => e.code === 'INVALID_RECOVERY_CODE');

  // Replacing the recovery code invalidates the old one.
  const replaced = await addRecoveryToVaultMeta(meta, keyBytes, { now: 1000 });
  await assert.rejects(() => unlockVaultWithRecovery(replaced.meta, recoveryCode));
  assert.deepEqual(await unlockVaultWithRecovery(replaced.meta, replaced.recoveryCode), keyBytes);
});

test('key rotation re-encrypts all data files, rotates vault.json, and keeps new recovery', async () => {
  const client = new FakeClient();
  const repo = { owner: 'tester', name: 'siu-vault', branch: 'main' };
  const OLD = 'old passphrase long enough';
  const NEW = 'new passphrase long enough';
  const created = await createVaultInRepo(client, repo, OLD, { deviceId: 'dev-a', iterations: 1000 });
  // createVaultInRepo uses default iterations; generate fixture files with its key.
  const oldKey = created.keyBytes;
  const files = {
    'data/bookmarks.enc': { version: 1, updatedAt: 1, nodes: {} },
    'data/devices.enc': { version: 1, devices: {} },
    'data/history/shard-0.enc': { version: 1, shard: 0, entries: {} },
    'data/tabs/dev-a.enc': { version: 1, deviceId: 'dev-a', tabs: [] },
  };
  for (const [path, value] of Object.entries(files)) {
    const env = await encryptJson(oldKey, value, path);
    await client.putFile(repo.owner, repo.name, path, { content: JSON.stringify(env), branch: 'main' });
  }
  await assert.rejects(
    () => rotateVaultInRepo(client, repo, { oldPassphrase: 'wrong', newPassphrase: NEW }),
  );
  const rotated = await rotateVaultInRepo(client, repo, {
    oldPassphrase: OLD,
    newPassphrase: NEW,
    deviceId: 'dev-a',
  });
  assert.ok(rotated.recoveryCode);
  assert.notDeepEqual(rotated.keyBytes, oldKey);
  assert.deepEqual((await unlockVault(await fetchVaultMeta(client, repo), NEW)), rotated.keyBytes);
  assert.deepEqual(await unlockVaultWithRecovery(rotated.meta, rotated.recoveryCode), rotated.keyBytes);
  await assert.rejects(() => unlockVault(rotated.meta, OLD));

  const newKey = await importAesKey(rotated.keyBytes);
  for (const path of Object.keys(files)) {
    const env = JSON.parse((await client.getFile(repo.owner, repo.name, path)).content);
    const plain = await decryptJson(newKey, env, path);
    assert.deepEqual(plain, files[path]);
    const oldKeyAes = await importAesKey(oldKey);
    await assert.rejects(() => decryptJson(oldKeyAes, env, path));
  }

  const deleted = await deleteAllDataFiles(client, repo);
  assert.equal(deleted, 4);
  assert.ok((await client.getFile(repo.owner, repo.name, 'vault.json')) !== null);
  assert.equal((await client.getFile(repo.owner, repo.name, 'data/bookmarks.enc')), null);
});

test('removeDeviceFromShard removes only that device\'s sources', () => {
  const url = 'https://example.com/';
  const idx = shardIndexForUrl(url);
  const src = (count) => ({ url, title: 'Example', lastVisitTime: 1000, visitCount: count, typedCount: 0 });
  let shard = mergeShardWithLocal(null, [src(2)], 'dev-a', idx).shard;
  shard = mergeShardWithLocal(shard, [src(3)], 'dev-b', idx).shard;
  const res = removeDeviceFromShard(shard, 'dev-a', idx);
  assert.equal(res.changed, true);
  assert.equal(res.shard.entries[url].visitCount, 3);
  assert.deepEqual(Object.keys(res.shard.entries[url].sources), ['dev-b']);
  const again = removeDeviceFromShard(res.shard, 'dev-a', idx);
  assert.equal(again.changed, false);
  const cleared = removeDeviceFromShard(res.shard, 'dev-b', idx);
  assert.deepEqual(cleared.shard.entries, {});
});

test('recently closed tabs are normalized and included in snapshot hash', () => {
  const closed = normalizeRecentlyClosed([
    { url: 'chrome://settings/', title: 'ignored', closedAt: 1 },
    { url: 'https://a.example/', title: 'A', closedAt: 2 },
    { url: 'https://a.example/', title: 'A', closedAt: 3 },
    { url: 'https://b.example/', title: 'B', closedAt: 4 },
  ]);
  assert.deepEqual(closed.map((c) => c.url), ['https://a.example/', 'https://b.example/']);
  const snap = buildTabsSnapshot([], { deviceId: 'dev-a', deviceName: 'D', now: 1, recentlyClosed: closed });
  assert.equal(snap.recentlyClosed.length, 2);
  const hash = tabsSnapshotHash(snap);
  const changed = buildTabsSnapshot([], { deviceId: 'dev-a', deviceName: 'D', now: 2, recentlyClosed: [] });
  assert.notEqual(tabsSnapshotHash(changed), hash);
});

test('inbox send/read/remove roundtrip with encryption and filtering', async () => {
  const { keyBytes } = await createVault('inbox test passphrase', { iterations: 1000 });
  const client = new FakeClient();
  const repo = { owner: 'tester', name: 'siu-vault', branch: 'main' };
  const item = await sendToInbox({
    client,
    repo,
    key: keyBytes,
    cache: null,
    targetDeviceId: 'dev-b',
    fromDevice: { id: 'dev-a', name: 'Desktop' },
    url: 'https://example.com/page',
    title: 'Example Page',
    now: Date.now(),
  });
  assert.ok(item.id);
  const raw = client.files.get('data/inbox/dev-b.enc').content;
  assert.equal(raw.includes('Example Page'), false);
  assert.equal(raw.includes('example.com'), false);
  const items = await getInbox({ client, repo, key: keyBytes, deviceId: 'dev-b' });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Example Page');
  assert.equal(items[0].sentByName, 'Desktop');
  assert.deepEqual(await getInbox({ client, repo, key: keyBytes, deviceId: 'dev-b', excludePatterns: ['example.com'] }), []);
  const removed = await removeFromInbox({ client, repo, key: keyBytes, deviceId: 'dev-b', itemId: item.id });
  assert.equal(removed, true);
  assert.deepEqual(await getInbox({ client, repo, key: keyBytes, deviceId: 'dev-b' }), []);
});

test('normalizeInbox drops invalid, expired and duplicate entries', () => {
  const now = 1_700_000_000_000;
  const doc = {
    items: [
      { id: '1', url: 'https://ok.example/', title: 'OK', sentAt: now - 1000 },
      { id: '1', url: 'https://dup.example/', title: 'Dup', sentAt: now - 1000 },
      { id: '2', url: 'javascript:alert(1)', sentAt: now - 1000 },
      { id: '3', url: 'https://old.example/', sentAt: now - 40 * 24 * 3600 * 1000 },
    ],
  };
  const inbox = normalizeInbox(doc, 'dev-a', now);
  assert.deepEqual(inbox.items.map((i) => i.id), ['1']);
  assert.equal(inbox.items[0].url, 'https://ok.example/');
});
