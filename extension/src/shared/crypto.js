// End-to-end encryption primitives.
//
// Design goals:
//  - The passphrase never leaves the device (not even hashed).
//  - Vault metadata (`vault.json`) stores only KDF parameters, a random salt and
//    an encrypted verifier. Everything else in the repository is AES-256-GCM
//    ciphertext.
//  - Every ciphertext is bound to its repository path via GCM additional data
//    (AAD), so files cannot be silently swapped or moved between paths.
//
// WebCrypto only, so this works in the MV3 service worker, extension pages and
// Node >= 20 (globalThis.crypto.subtle).

import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  randomBytes,
  utf8Decode,
  utf8Encode,
} from './bytes.js';

export const VAULT_FORMAT = 'htsync-vault-v1';
export const ENVELOPE_FORMAT = 'htsync-enc-v1';
export const ENVELOPE_ALG = 'AES-256-GCM';
export const KDF_NAME = 'PBKDF2-SHA256';
export const DEFAULT_ITERATIONS = 600000;
export const MIN_PASSPHRASE_LENGTH = 10;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const KEY_BYTES = 32;

const AAD_PREFIX = 'htsync:v1:';
const VAULT_CHECK_AAD = 'htsync:v1:__vault_check__';

export class CryptoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'CryptoError';
    this.code = code;
  }
}

export function aadForPath(path) {
  return utf8Encode(AAD_PREFIX + normalizePath(path));
}

function normalizePath(path) {
  return String(path).replace(/^\/+/, '').replace(/\\/g, '/');
}

/** Derive 32 raw key bytes from a passphrase using PBKDF2-HMAC-SHA256. */
export async function deriveKeyBytes(passphrase, saltBytes, iterations = DEFAULT_ITERATIONS) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new CryptoError('EMPTY_PASSPHRASE', 'パスフレーズを入力してください。');
  }
  const baseKey = await crypto.subtle.importKey(
    'raw',
    utf8Encode(passphrase.normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/** Import raw key bytes as a non-extractable AES-GCM CryptoKey. */
export async function importAesKey(rawKeyBytes) {
  if (!(rawKeyBytes instanceof Uint8Array) || rawKeyBytes.length !== KEY_BYTES) {
    throw new CryptoError('INVALID_KEY', '暗号化キーの形式が不正です。');
  }
  return crypto.subtle.importKey('raw', rawKeyBytes, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * Encrypt an arbitrary JSON-serialisable value.
 * `path` binds the ciphertext to its logical repository path (AAD).
 * Returns a JSON-serialisable envelope ready to be uploaded as-is.
 */
export async function encryptJson(rawKeyOrKey, value, path) {
  const key = await ensureKey(rawKeyOrKey);
  const plain = utf8Encode(JSON.stringify(value));
  const { iv, cipher } = await encryptRaw(key, plain, aadForPath(path));
  return {
    format: ENVELOPE_FORMAT,
    alg: ENVELOPE_ALG,
    iv: bytesToBase64(iv),
    data: bytesToBase64(cipher),
  };
}

async function encryptRaw(key, plainBytes, aadBytes) {
  const iv = randomBytes(IV_BYTES);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aadBytes, tagLength: 128 },
    key,
    plainBytes,
  );
  return { iv, cipher: new Uint8Array(cipher) };
}

/** Decrypt an envelope produced by encryptJson. Throws CryptoError on tamper/wrong key. */
export async function decryptJson(rawKeyOrKey, envelope, path) {
  const key = await ensureKey(rawKeyOrKey);
  if (!envelope || typeof envelope !== 'object') {
    throw new CryptoError('BAD_ENVELOPE', '暗号化データの形式が不正です。');
  }
  if (envelope.format !== ENVELOPE_FORMAT || envelope.alg !== ENVELOPE_ALG) {
    throw new CryptoError('UNSUPPORTED_ENVELOPE', '未対応の暗号化形式です。');
  }
  const iv = base64ToBytes(envelope.iv);
  const data = base64ToBytes(envelope.data);
  if (iv.length !== IV_BYTES) throw new CryptoError('BAD_ENVELOPE', 'IV が不正です。');
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: aadForPath(path), tagLength: 128 },
      key,
      data,
    );
    return JSON.parse(utf8Decode(new Uint8Array(plain)));
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError('DECRYPT_FAILED', '復号に失敗しました（パスフレーズ違い、またはデータ改ざん）。');
  }
}

async function ensureKey(rawKeyOrKey) {
  if (rawKeyOrKey instanceof Uint8Array) return importAesKey(rawKeyOrKey);
  if (rawKeyOrKey && rawKeyOrKey.type === 'secret' && rawKeyOrKey.algorithm?.name === 'AES-GCM') {
    return rawKeyOrKey;
  }
  // CryptoKey in some runtimes is an object without a `type === 'secret'` string.
  if (rawKeyOrKey && rawKeyOrKey.algorithm?.name === 'AES-GCM') return rawKeyOrKey;
  throw new CryptoError('INVALID_KEY', '暗号化キーが初期化されていません。');
}

/**
 * Create a brand-new vault: random salt, KDF params and an encrypted verifier.
 * Returns vault metadata (safe to store in plaintext in the repo) and raw key bytes.
 */
export async function createVault(
  passphrase,
  { iterations = DEFAULT_ITERATIONS, createdBy = '', now = Date.now() } = {},
) {
  assertPassphrasePolicy(passphrase);
  if (!Number.isInteger(iterations) || iterations < 1000) {
    throw new CryptoError('BAD_ITERATIONS', 'KDF の反復回数が不正です。');
  }
  const salt = randomBytes(SALT_BYTES);
  const keyBytes = await deriveKeyBytes(passphrase, salt, iterations);
  const key = await importAesKey(keyBytes);
  const checkPayload = utf8Encode(
    JSON.stringify({ magic: 'htsync-vault', version: 1, createdAt: now }),
  );
  const { iv, cipher } = await encryptRaw(key, checkPayload, utf8Encode(VAULT_CHECK_AAD));
  const meta = {
    format: VAULT_FORMAT,
    kdf: KDF_NAME,
    iterations,
    salt: bytesToBase64(salt),
    cipher: ENVELOPE_ALG,
    check: { iv: bytesToBase64(iv), data: bytesToBase64(cipher) },
    createdAt: now,
    createdBy,
  };
  return { meta, keyBytes };
}

/** Verify a passphrase against vault metadata and return raw key bytes. */
export async function unlockVault(meta, passphrase) {
  if (!meta || meta.format !== VAULT_FORMAT || meta.kdf !== KDF_NAME) {
    throw new CryptoError('BAD_VAULT', '保管庫のメタデータが不正です。');
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new CryptoError('EMPTY_PASSPHRASE', 'パスフレーズを入力してください。');
  }
  const salt = base64ToBytes(meta.salt);
  const keyBytes = await deriveKeyBytes(passphrase, salt, meta.iterations);
  const key = await importAesKey(keyBytes);
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64ToBytes(meta.check.iv),
        additionalData: utf8Encode(VAULT_CHECK_AAD),
        tagLength: 128,
      },
      key,
      base64ToBytes(meta.check.data),
    );
    const parsed = JSON.parse(utf8Decode(new Uint8Array(plain)));
    if (parsed?.magic !== 'htsync-vault') throw new Error('bad magic');
    return keyBytes;
  } catch {
    throw new CryptoError('INVALID_PASSPHRASE', 'パスフレーズが正しくありません。');
  }
}

/** Check whether raw key bytes unlock the given vault metadata. */
export async function verifyVaultKey(meta, rawKeyBytes) {
  try {
    if (!meta || meta.format !== VAULT_FORMAT) return false;
    const key = await importAesKey(rawKeyBytes);
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64ToBytes(meta.check.iv),
        additionalData: utf8Encode(VAULT_CHECK_AAD),
        tagLength: 128,
      },
      key,
      base64ToBytes(meta.check.data),
    );
    const parsed = JSON.parse(utf8Decode(new Uint8Array(plain)));
    return parsed?.magic === 'htsync-vault';
  } catch {
    return false;
  }
}

export function assertPassphrasePolicy(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new CryptoError(
      'WEAK_PASSPHRASE',
      `パスフレーズは ${MIN_PASSPHRASE_LENGTH} 文字以上にしてください。`,
    );
  }
}

export async function sha256Hex(input) {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digest));
}
