// Small encoding helpers shared by the service worker, UI pages and unit tests.
// No dependency on the `chrome.*` APIs so this module also runs under Node.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8Encode(value) {
  return textEncoder.encode(String(value));
}

export function utf8Decode(bytes) {
  return textDecoder.decode(bytes);
}

export function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(String(base64));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function randomBytes(length) {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

export function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return bytesToHex(randomBytes(16));
}

export function isProbablyUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8192) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
