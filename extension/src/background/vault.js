// Vault lifecycle: `vault.json` holds only public KDF parameters, the random
// salt, an encrypted verifier and optional recovery-key wrapping. The
// passphrase / derived key never leave the device.

import {
  addRecoveryToVaultMeta,
  createVault,
  decryptJson,
  encryptJson,
  importAesKey,
  unlockVault,
  unlockVaultAny,
} from '../shared/crypto.js';
import { GitHubError } from './github.js';

export const VAULT_FILE = 'vault.json';
const DATA_FILES = ['data/bookmarks.enc', 'data/devices.enc'];
const DATA_DIRS = [
  'data/history',
  'data/tabs',
  'data/extensions',
  'data/inbox',
  'data/backups/bookmarks',
];

function repoArgs(repo) {
  return [repo.owner, repo.name];
}

export function parseVaultMeta(text) {
  try {
    const meta = JSON.parse(text);
    if (!meta || typeof meta !== 'object' || meta.format !== 'siu-vault-v1') {
      throw new Error('bad format');
    }
    return meta;
  } catch {
    throw new GitHubError('リポジトリ内の vault.json が壊れています。', { code: 'BAD_VAULT_FILE' });
  }
}

/** Fetch vault.json from the repo. Returns null when the vault is not initialised yet. */
export async function fetchVaultMeta(client, repo) {
  const file = await client.getFile(...repoArgs(repo), VAULT_FILE, { ref: repo.branch });
  if (!file) return null;
  return parseVaultMeta(file.content);
}

export async function createVaultInRepo(client, repo, passphrase, { deviceId = '', iterations } = {}) {
  const existing = await fetchVaultMeta(client, repo);
  if (existing) {
    throw new GitHubError('このリポジトリには既に暗号化保管庫が存在します。既存のパスフレーズで解除してください。', {
      code: 'VAULT_EXISTS',
    });
  }
  const { meta, keyBytes, recoveryCode } = await createVault(passphrase, {
    ...(iterations ? { iterations } : {}),
    createdBy: deviceId,
    now: Date.now(),
    withRecovery: true,
  });
  try {
    await client.putFile(...repoArgs(repo), VAULT_FILE, {
      content: JSON.stringify(meta, null, 2) + '\n',
      message: 'Initialize encrypted sync vault',
      branch: repo.branch,
    });
  } catch (err) {
    if (err?.code === 'CONFLICT') {
      throw new GitHubError('他の端末が先に保管庫を作成しました。既存のパスフレーズで解除してください。', {
        code: 'VAULT_EXISTS',
      });
    }
    throw err;
  }
  return { meta, keyBytes, recoveryCode };
}

/** Unlock with either the passphrase or a recovery code. */
export async function joinVault(client, repo, secret) {
  const meta = await fetchVaultMeta(client, repo);
  if (!meta) {
    throw new GitHubError('このリポジトリにはまだ保管庫がありません。先に新規作成してください。', {
      code: 'VAULT_NOT_FOUND',
    });
  }
  const { keyBytes, method } = await unlockVaultAny(meta, secret);
  return { meta, keyBytes, method };
}

/** Add or replace a recovery code wrapping the currently unlocked vault key. */
export async function addRecoveryInRepo(client, repo, keyBytes, { now = Date.now() } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const file = await client.getFile(...repoArgs(repo), VAULT_FILE, { ref: repo.branch });
      if (!file) throw new GitHubError('保管庫が見つかりません。', { code: 'VAULT_NOT_FOUND' });
      const meta = parseVaultMeta(file.content);
      const { meta: newMeta, recoveryCode } = await addRecoveryToVaultMeta(meta, keyBytes, { now });
      await client.putFile(...repoArgs(repo), VAULT_FILE, {
        content: JSON.stringify(newMeta, null, 2) + '\n',
        message: 'Add recovery code',
        sha: file.sha,
        branch: repo.branch,
      });
      return { meta: newMeta, recoveryCode };
    } catch (err) {
      lastError = err;
      if (err?.code !== 'CONFLICT' && err?.code !== 'VAULT_NOT_FOUND') throw err;
      if (err?.code === 'VAULT_NOT_FOUND') throw err;
    }
  }
  throw lastError || new GitHubError('vault.json の更新に失敗しました。', { code: 'CONFLICT' });
}

/** List all existing encrypted data files (path + sha). */
export async function listRepoDataPaths(client, repo) {
  const out = [];
  for (const file of DATA_FILES) {
    const fetched = await client.getFile(...repoArgs(repo), file, { ref: repo.branch });
    if (fetched) out.push({ path: file, sha: fetched.sha });
  }
  for (const dir of DATA_DIRS) {
    const list = await client.listDir(...repoArgs(repo), dir, repo.branch);
    for (const item of list || []) {
      if (item.type === 'file' && item.name.endsWith('.enc')) {
        out.push({ path: item.path, sha: item.sha });
      }
    }
  }
  return out;
}

/**
 * Re-encrypt every data file with a new passphrase-derived key, then update
 * vault.json. Uses best-effort rollback if a write fails mid-way.
 */
export async function rotateVaultInRepo(
  client,
  repo,
  { oldPassphrase, newPassphrase, deviceId = '', now = Date.now() },
) {
  const vaultFile = await client.getFile(...repoArgs(repo), VAULT_FILE, { ref: repo.branch });
  if (!vaultFile) throw new GitHubError('保管庫が見つかりません。', { code: 'VAULT_NOT_FOUND' });
  const oldMeta = parseVaultMeta(vaultFile.content);
  const oldKeyBytes = await unlockVault(oldMeta, oldPassphrase);
  const oldKey = await importAesKey(oldKeyBytes);

  const paths = await listRepoDataPaths(client, repo);
  const prepared = [];
  for (const { path: filePath } of paths) {
    const fetched = await client.getFile(...repoArgs(repo), filePath, { ref: repo.branch });
    if (!fetched) continue;
    let envelope;
    try {
      envelope = JSON.parse(fetched.content);
    } catch {
      throw new GitHubError(`${filePath} の形式が不正です。`, { code: 'BAD_FILE' });
    }
    const plain = await decryptJson(oldKey, envelope, filePath);
    prepared.push({ path: filePath, sha: fetched.sha, oldContent: fetched.content, plain });
  }

  const { meta: newMeta, keyBytes: newKeyBytes, recoveryCode } = await createVault(newPassphrase, {
    iterations: oldMeta.iterations,
    createdBy: deviceId,
    now,
    withRecovery: true,
  });
  const newKey = await importAesKey(newKeyBytes);
  const rotated = [];

  try {
    for (const item of prepared) {
      let sha = item.sha;
      let done = false;
      let lastError = null;
      for (let attempt = 0; attempt < 5 && !done; attempt += 1) {
        try {
          const envelope = await encryptJson(newKey, item.plain, item.path);
          await client.putFile(...repoArgs(repo), item.path, {
            content: JSON.stringify(envelope),
            message: 'Rotate encryption key',
            sha,
            branch: repo.branch,
          });
          done = true;
        } catch (err) {
          lastError = err;
          if (err?.code !== 'CONFLICT') throw err;
          const fresh = await client.getFile(...repoArgs(repo), item.path, { ref: repo.branch });
          if (!fresh) throw err;
          // Another device updated the file with the old key; merge by re-encrypting its latest plaintext.
          item.plain = await decryptJson(oldKey, JSON.parse(fresh.content), item.path);
          sha = fresh.sha;
        }
      }
      if (!done) throw lastError || new GitHubError('鍵ローテーション中の競合を解決できませんでした。', { code: 'CONFLICT' });
      rotated.push(item);
    }

    let vaultDone = false;
    let lastVaultError = null;
    for (let attempt = 0; attempt < 5 && !vaultDone; attempt += 1) {
      const fresh = await client.getFile(...repoArgs(repo), VAULT_FILE, { ref: repo.branch });
      try {
        await client.putFile(...repoArgs(repo), VAULT_FILE, {
          content: JSON.stringify(newMeta, null, 2) + '\n',
          message: 'Rotate encryption key',
          sha: fresh?.sha,
          branch: repo.branch,
        });
        vaultDone = true;
      } catch (err) {
        lastVaultError = err;
        if (err?.code !== 'CONFLICT') throw err;
      }
    }
    if (!vaultDone) throw lastVaultError || new GitHubError('vault.json の更新に失敗しました。', { code: 'CONFLICT' });
  } catch (err) {
    // Best-effort rollback: restore old ciphertexts so the old key keeps working.
    for (const item of rotated.reverse()) {
      try {
        const fresh = await client.getFile(...repoArgs(repo), item.path, { ref: repo.branch });
        if (!fresh) continue;
        await client.putFile(...repoArgs(repo), item.path, {
          content: item.oldContent,
          message: 'Rollback key rotation',
          sha: fresh.sha,
          branch: repo.branch,
        });
      } catch {
        // ignore rollback failures
      }
    }
    throw err;
  }

  return { meta: newMeta, keyBytes: newKeyBytes, recoveryCode };
}

/** Delete every encrypted data file (keeps vault.json so the vault stays usable). */
export async function deleteAllDataFiles(client, repo) {
  const paths = await listRepoDataPaths(client, repo);
  let deleted = 0;
  for (const item of paths) {
    try {
      await client.deleteFile(...repoArgs(repo), item.path, {
        message: 'Reset sync data',
        sha: item.sha,
        branch: repo.branch,
      });
      deleted += 1;
    } catch (err) {
      if (err?.code === 'NOT_FOUND') continue;
      if (err?.code === 'CONFLICT') {
        const fresh = await client.getFile(...repoArgs(repo), item.path, { ref: repo.branch });
        if (!fresh) continue;
        await client.deleteFile(...repoArgs(repo), item.path, {
          message: 'Reset sync data',
          sha: fresh.sha,
          branch: repo.branch,
        });
        deleted += 1;
        continue;
      }
      throw err;
    }
  }
  return deleted;
}
