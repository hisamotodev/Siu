import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aadForPath,
  createVault,
  decryptJson,
  deriveKeyBytes,
  encryptJson,
  importAesKey,
  unlockVault,
} from '../extension/src/shared/crypto.js';

const ITER = 1000;
const PASS = 'correct horse battery staple';

test('vault create + unlock roundtrip', async () => {
  const { meta, keyBytes } = await createVault(PASS, { iterations: ITER, createdBy: 'dev-a' });
  assert.equal(meta.format, 'siu-vault-v1');
  assert.equal(meta.kdf, 'PBKDF2-SHA256');
  assert.equal(meta.iterations, ITER);
  assert.equal(keyBytes.length, 32);
  assert.equal('passphrase' in meta, false);

  const unlocked = await unlockVault(meta, PASS);
  assert.deepEqual(unlocked, keyBytes);
});

test('vault unlock rejects wrong passphrase', async () => {
  const { meta } = await createVault(PASS, { iterations: ITER });
  await assert.rejects(() => unlockVault(meta, 'wrong passphrase!'), (err) => {
    assert.equal(err.code, 'INVALID_PASSPHRASE');
    return true;
  });
});

test('weak passphrase is rejected', async () => {
  await assert.rejects(() => createVault('short', { iterations: ITER }), (err) => {
    assert.equal(err.code, 'WEAK_PASSPHRASE');
    return true;
  });
});

test('encryptJson / decryptJson roundtrip with path-bound AAD', async () => {
  const { keyBytes } = await createVault(PASS, { iterations: ITER });
  const key = await importAesKey(keyBytes);
  const payload = { hello: 'ワールド', n: 42, nested: { list: [1, 2, 3] } };

  const env = await encryptJson(key, payload, 'data/bookmarks.enc');
  assert.equal(env.format, 'siu-enc-v1');
  assert.equal(env.alg, 'AES-256-GCM');
  assert.equal(JSON.stringify(env).includes('ワールド'), false);

  const decrypted = await decryptJson(key, env, 'data/bookmarks.enc');
  assert.deepEqual(decrypted, payload);

  // Raw key bytes are accepted too.
  const decrypted2 = await decryptJson(keyBytes, env, 'data/bookmarks.enc');
  assert.deepEqual(decrypted2, payload);
});

test('ciphertext is bound to its repository path', async () => {
  const { keyBytes } = await createVault(PASS, { iterations: ITER });
  const env = await encryptJson(keyBytes, { a: 1 }, 'data/bookmarks.enc');
  await assert.rejects(
    () => decryptJson(keyBytes, env, 'data/tabs/dev-a.enc'),
    (err) => err.code === 'DECRYPT_FAILED',
  );
  assert.notDeepEqual(aadForPath('data/a.enc'), aadForPath('data/b.enc'));
});

test('tampered ciphertext fails authentication', async () => {
  const { keyBytes } = await createVault(PASS, { iterations: ITER });
  const env = await encryptJson(keyBytes, { a: 1 }, 'data/bookmarks.enc');
  const raw = Buffer.from(env.data, 'base64');
  raw[0] ^= 0xff;
  const tampered = { ...env, data: raw.toString('base64') };
  await assert.rejects(
    () => decryptJson(keyBytes, tampered, 'data/bookmarks.enc'),
    (err) => err.code === 'DECRYPT_FAILED',
  );
});

test('different passphrases derive different keys; same passphrase + salt is deterministic', async () => {
  const salt = new Uint8Array(16).fill(7);
  const a = await deriveKeyBytes(PASS, salt, ITER);
  const b = await deriveKeyBytes(PASS, salt, ITER);
  const c = await deriveKeyBytes(PASS + '!', salt, ITER);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('decrypting with a wrong key fails', async () => {
  const one = await createVault(PASS, { iterations: ITER });
  const two = await createVault('another long passphrase', { iterations: ITER });
  const env = await encryptJson(one.keyBytes, { secret: true }, 'data/x.enc');
  await assert.rejects(
    () => decryptJson(two.keyBytes, env, 'data/x.enc'),
    (err) => err.code === 'DECRYPT_FAILED',
  );
});

test('large payloads are gzip-compressed in the envelope and roundtrip', async () => {
  const { keyBytes } = await createVault(PASS, { iterations: ITER });
  const big = {
    items: Array.from({ length: 2000 }, (_, i) => ({
      url: `https://example${i}.example/`,
      title: 'Example Title '.repeat(3),
    })),
  };
  const env = await encryptJson(keyBytes, big, 'data/history/shard-0.enc');
  assert.equal(env.zip, 'gzip');
  assert.ok(env.data.length < JSON.stringify(big).length);
  assert.deepEqual(await decryptJson(keyBytes, env, 'data/history/shard-0.enc'), big);
});

test('malformed vault metadata (extreme iterations / bad salt) is rejected', async () => {
  const { meta } = await createVault(PASS, { iterations: ITER });
  await assert.rejects(
    () => unlockVault({ ...meta, iterations: 10_000_000 }, PASS),
    (e) => e.code === 'BAD_ITERATIONS',
  );
  await assert.rejects(
    () => unlockVault({ ...meta, iterations: 0 }, PASS),
    (e) => e.code === 'BAD_ITERATIONS',
  );
  await assert.rejects(
    () => unlockVault({ ...meta, salt: 'AAAA' }, PASS),
    (e) => e.code === 'BAD_VAULT',
  );
  await assert.rejects(() => unlockVault({ ...meta, format: 'x' }, PASS), (e) => e.code === 'BAD_VAULT');
});
