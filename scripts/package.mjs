// Packages extension/ into dist/helium-titanium-sync-<version>.zip using a
// tiny built-in ZIP writer (stored entries, no compression).
// Usage: node scripts/package.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = path.join(root, 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
const distDir = path.join(root, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const outFile = path.join(distDir, `helium-titanium-sync-${manifest.version}.zip`);

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function walk(dir, base = dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, base));
    else files.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
  }
  return files;
}

const envClientId = String(process.env.HT_SYNC_CLIENT_ID || '').trim();
if (envClientId && !/^[A-Za-z0-9._-]{6,100}$/.test(envClientId)) {
  console.error('HT_SYNC_CLIENT_ID must look like a GitHub OAuth App Client ID');
  process.exit(1);
}

const files = walk(extensionDir);
const localParts = [];
const centralParts = [];
let offset = 0;

for (const file of files) {
  let data = fs.readFileSync(file.full);
  if (envClientId && file.rel === 'src/shared/build-config.js') {
    const source = data.toString('utf8');
    const pattern = /export const DEFAULT_CLIENT_ID = '[^']*';/;
    if (!pattern.test(source)) {
      console.error('DEFAULT_CLIENT_ID declaration not found in build-config.js');
      process.exit(1);
    }
    data = Buffer.from(source.replace(pattern, `export const DEFAULT_CLIENT_ID = '${envClientId}';`), 'utf8');
  }
  const name = Buffer.from(file.rel, 'utf8');
  const crc = crc32(data);

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  localParts.push(local, name, data);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(offset, 42);
  centralParts.push(central, name);

  offset += local.length + name.length + data.length;
}

const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

fs.writeFileSync(outFile, Buffer.concat([...localParts, ...centralParts, end]));
console.log(`wrote ${path.relative(root, outFile)} (${files.length} files, ${fs.statSync(outFile).size} bytes)`);
