// Vault lifecycle: `vault.json` holds only public KDF parameters, the random
// salt and an encrypted verifier. The passphrase / derived key never leave the
// device.

import { createVault, unlockVault } from '../shared/crypto.js';
import { GitHubError } from './github.js';

export const VAULT_FILE = 'vault.json';

export function parseVaultMeta(text) {
  try {
    const meta = JSON.parse(text);
    if (!meta || typeof meta !== 'object' || meta.format !== 'htsync-vault-v1') {
      throw new Error('bad format');
    }
    return meta;
  } catch {
    throw new GitHubError('リポジトリ内の vault.json が壊れています。', { code: 'BAD_VAULT_FILE' });
  }
}

/** Fetch vault.json from the repo. Returns null when the vault is not initialised yet. */
export async function fetchVaultMeta(client, repo) {
  const file = await client.getFile(repo.owner, repo.name, VAULT_FILE, { ref: repo.branch });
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
  const { meta, keyBytes } = await createVault(passphrase, {
    ...(iterations ? { iterations } : {}),
    createdBy: deviceId,
    now: Date.now(),
  });
  try {
    await client.putFile(repo.owner, repo.name, VAULT_FILE, {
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
  return { meta, keyBytes };
}

export async function joinVault(client, repo, passphrase) {
  const meta = await fetchVaultMeta(client, repo);
  if (!meta) {
    throw new GitHubError('このリポジトリにはまだ保管庫がありません。先に新規作成してください。', {
      code: 'VAULT_NOT_FOUND',
    });
  }
  const keyBytes = await unlockVault(meta, passphrase);
  return { meta, keyBytes };
}
