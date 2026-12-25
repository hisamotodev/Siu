// Strong passphrase generation for the E2E vault.
// Uses WebCrypto randomness (crypto.getRandomValues) with unbiased rejection
// sampling and has no dependency on chrome.* so it can be unit-tested in Node.

// 256 simple lowercase English words (8 bits of entropy per word).
// Every word is 3-6 letters and easy to type or read aloud.
export const PASSPHRASE_WORDLIST = [
'able', 'acid', 'acre', 'aged', 'also', 'aqua', 'arch', 'area',
  'army', 'atom', 'aunt', 'auto', 'avid', 'away', 'axis', 'baby',
  'back', 'bake', 'balm', 'band', 'bank', 'bark', 'barn', 'base',
  'bath', 'bead', 'beam', 'bean', 'bear', 'beat', 'beef', 'been',
  'bell', 'belt', 'bench', 'bend', 'bent', 'best', 'bike', 'bill',
  'bind', 'bird', 'bite', 'blue', 'boat', 'body', 'boil', 'bold',
  'bolt', 'bone', 'book', 'boom', 'boot', 'born', 'boss', 'bowl',
  'bulk', 'bull', 'burn', 'bush', 'busy', 'cafe', 'cage', 'cake',
  'calf', 'call', 'calm', 'came', 'camp', 'cane', 'cape', 'card',
  'care', 'cart', 'case', 'cash', 'cast', 'cave', 'cell', 'cent',
  'chat', 'chef', 'chew', 'chin', 'chip', 'chop', 'city', 'clad',
  'clam', 'clan', 'clap', 'claw', 'clay', 'clip', 'club', 'clue',
  'coal', 'coat', 'code', 'coil', 'coin', 'cold', 'colt', 'comb',
  'come', 'cone', 'cook', 'cool', 'cope', 'copy', 'cord', 'core',
  'cork', 'corn', 'cost', 'cozy', 'crab', 'crew', 'crop', 'crow',
  'cube', 'cuff', 'cult', 'curb', 'cure', 'curl', 'cute', 'dale',
  'dame', 'damp', 'dare', 'dark', 'dart', 'dash', 'data', 'date',
  'dawn', 'days', 'deal', 'dean', 'dear', 'debt', 'deck', 'deed',
  'deep', 'deer', 'desk', 'dial', 'dice', 'diet', 'dime', 'dine',
  'dire', 'dirt', 'dish', 'disk', 'dive', 'dock', 'does', 'doll',
  'dome', 'done', 'door', 'dose', 'dove', 'down', 'doze', 'drab',
  'drag', 'draw', 'drew', 'drip', 'drop', 'drum', 'dual', 'duck',
  'duel', 'duke', 'dull', 'dump', 'dune', 'dusk', 'dust', 'duty',
  'each', 'earl', 'earn', 'ease', 'east', 'easy', 'echo', 'edge',
  'edit', 'else', 'emit', 'envy', 'epic', 'even', 'ever', 'exam',
  'exit', 'face', 'fact', 'fade', 'fail', 'fair', 'fake', 'fall',
  'fame', 'fang', 'fare', 'farm', 'fast', 'fate', 'fawn', 'fear',
  'feat', 'feed', 'feel', 'feet', 'fell', 'felt', 'fend', 'fern',
  'fest', 'file', 'fill', 'film', 'find', 'fine', 'fire', 'firm',
  'fish', 'fist', 'five', 'flag', 'flat', 'flaw', 'flea', 'fled',
  'flee', 'flew', 'flex', 'flip', 'flow', 'foam', 'foil', 'fold',
  'folk', 'fond', 'font', 'food', 'fool', 'foot', 'ford', 'fork',
];

export const DEFAULT_WORD_COUNT = 10; // 10 * 8 bits = ~80 bits of entropy
export const DEFAULT_SEPARATOR = '-';
// 57 unambiguous characters (no 0/O, 1/l/I), ~5.83 bits per character.
export const RANDOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
export const RANDOM_PASSWORD_LENGTH = 24; // ~140 bits of entropy
export const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 chars, 5 bits each
export const RECOVERY_CODE_LENGTH = 24; // 120 bits, displayed as groups of 4

let pool = null;
let cursor = 0;

function defaultRandomByte() {
  if (!pool || cursor >= pool.length) {
    pool = new Uint8Array(64);
    crypto.getRandomValues(pool);
    cursor = 0;
  }
  return pool[cursor++];
}

/** Uniform integer in [0, maxExclusive) using rejection sampling. */
export function randomInt(maxExclusive, randomByte = defaultRandomByte) {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0 || maxExclusive > 256) {
    throw new RangeError('maxExclusive must be an integer between 1 and 256');
  }
  const limit = Math.floor(256 / maxExclusive) * maxExclusive;
  for (let attempt = 0; attempt < 10000; attempt += 1) {
    const byte = randomByte();
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new RangeError('randomByte must return an integer in 0..255');
    }
    if (byte < limit) return byte % maxExclusive;
  }
  throw new Error('random source failed');
}

/**
 * Generate a word-based passphrase (default: 10 words = ~80 bits).
 * Example: "able-clay-frog-...-axis"
 */
export function generatePassphrase({
  wordCount = DEFAULT_WORD_COUNT,
  separator = DEFAULT_SEPARATOR,
  randomByte,
} = {}) {
  if (!Number.isInteger(wordCount) || wordCount < 2 || wordCount > 64) {
    throw new RangeError('wordCount must be an integer between 2 and 64');
  }
  const words = [];
  for (let i = 0; i < wordCount; i += 1) {
    words.push(PASSPHRASE_WORDLIST[randomInt(PASSPHRASE_WORDLIST.length, randomByte)]);
  }
  return words.join(separator);
}

/** Generate a random character password (default: 24 chars = ~140 bits). */
export function generateRandomPassword({
  length = RANDOM_PASSWORD_LENGTH,
  alphabet = RANDOM_ALPHABET,
  randomByte,
} = {}) {
  if (!Number.isInteger(length) || length < 8 || length > 256) {
    throw new RangeError('length must be an integer between 8 and 256');
  }
  if (typeof alphabet !== 'string' || alphabet.length < 2 || alphabet.length > 256) {
    throw new RangeError('alphabet must have 2..256 characters');
  }
  const unique = new Set(alphabet);
  if (unique.size !== alphabet.length) throw new RangeError('alphabet characters must be unique');
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[randomInt(alphabet.length, randomByte)];
  }
  return out;
}

/** Generate a recovery code like ABCD-EFGH-... (24 chars, ~120 bits). */
export function generateRecoveryCode({ randomByte } = {}) {
  let raw = '';
  for (let i = 0; i < RECOVERY_CODE_LENGTH; i += 1) {
    raw += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length, randomByte)];
  }
  return raw.replace(/(.{4})/g, '$1-').replace(/-$/, '');
}

/** Normalise user-entered recovery codes (case-insensitive, ignores dashes/spaces). */
export function normalizeRecoveryCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function isValidRecoveryCode(code) {
  const n = normalizeRecoveryCode(code);
  return n.length === RECOVERY_CODE_LENGTH && [...n].every((ch) => RECOVERY_ALPHABET.includes(ch));
}

export function passphraseEntropyBits(style = 'words', { wordCount = DEFAULT_WORD_COUNT, length = RANDOM_PASSWORD_LENGTH } = {}) {
  if (style === 'random') return Math.round(length * Math.log2(RANDOM_ALPHABET.length) * 10) / 10;
  return wordCount * Math.log2(PASSPHRASE_WORDLIST.length);
}
