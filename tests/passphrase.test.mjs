import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_WORD_COUNT,
  PASSPHRASE_WORDLIST,
  RANDOM_ALPHABET,
  RANDOM_PASSWORD_LENGTH,
  generatePassphrase,
  generateRandomPassword,
  passphraseEntropyBits,
  randomInt,
} from '../extension/src/shared/passphrase.js';

test('wordlist has exactly 256 unique simple lowercase words', () => {
  assert.equal(PASSPHRASE_WORDLIST.length, 256);
  assert.equal(new Set(PASSPHRASE_WORDLIST).size, 256);
  for (const word of PASSPHRASE_WORDLIST) {
    assert.match(word, /^[a-z]{3,6}$/);
  }
});

test('default word passphrase has 10 words and ~80 bits of entropy', () => {
  const phrase = generatePassphrase();
  const words = phrase.split('-');
  assert.equal(words.length, DEFAULT_WORD_COUNT);
  for (const word of words) assert.ok(PASSPHRASE_WORDLIST.includes(word));
  assert.ok(phrase.length >= 10);
  assert.equal(passphraseEntropyBits('words'), 80);
  assert.ok(generatePassphrase() !== phrase);
});

test('passphrase generator is deterministic with an injected random source', () => {
  const bytes = [0, 1, 2, 3];
  let i = 0;
  const phrase = generatePassphrase({ wordCount: 4, randomByte: () => bytes[i++] });
  assert.equal(
    phrase,
    [PASSPHRASE_WORDLIST[0], PASSPHRASE_WORDLIST[1], PASSPHRASE_WORDLIST[2], PASSPHRASE_WORDLIST[3]].join('-'),
  );
});

test('randomInt rejects biased bytes (rejection sampling)', () => {
  // 57-character alphabet: bytes >= 228 must be rejected.
  const sequence = [255, 228, 229, 0, 56, 57];
  let i = 0;
  const first = randomInt(57, () => sequence[i++]);
  assert.equal(first, 0); // 255, 228, 229 rejected; 0 accepted
  const second = randomInt(57, () => sequence[i++]);
  assert.equal(second, 56);
  const third = randomInt(57, () => sequence[i++]);
  assert.equal(third, 0); // 57 % 57 === 0
});

test('random password uses unambiguous alphabet and requested length', () => {
  const pw = generateRandomPassword();
  assert.equal(pw.length, RANDOM_PASSWORD_LENGTH);
  for (const ch of pw) assert.ok(RANDOM_ALPHABET.includes(ch));
  assert.equal(/[0O1lI]/.test(pw), false);
  assert.ok(generateRandomPassword() !== pw);
  assert.equal(passphraseEntropyBits('random'), Math.round(pw.length * Math.log2(RANDOM_ALPHABET.length) * 10) / 10);
});

test('generator validates arguments', () => {
  assert.throws(() => generatePassphrase({ wordCount: 1 }), RangeError);
  assert.throws(() => generatePassphrase({ wordCount: 65 }), RangeError);
  assert.throws(() => generateRandomPassword({ length: 4 }), RangeError);
  assert.throws(() => generateRandomPassword({ alphabet: 'aa' }), RangeError);
  assert.throws(() => randomInt(0), RangeError);
});

test('options page exposes generator and password-manager friendly forms', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const html = fs.readFileSync(path.join(root, 'extension/src/options/options.html'), 'utf8');
  assert.match(html, /id="btn-generate"/);
  assert.match(html, /id="generator-style"/);
  assert.match(html, /id="vault-create-form"/);
  assert.match(html, /id="vault-unlock-form"/);
  assert.match(html, /autocomplete="new-password"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(html, /name="siu-vault-passphrase"/);
});
