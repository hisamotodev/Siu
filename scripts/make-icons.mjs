// Generates the extension PNG icons without external dependencies.
// Usage: node scripts/make-icons.mjs

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'extension', 'icons');
fs.mkdirSync(outDir, { recursive: true });

const SIZES = [16, 32, 48, 128];

function crc32(buffer) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function inTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/** Returns alpha 0..1 for the arrow glyph at normalised coords (0..1). */
function arrowAlpha(nx, ny) {
  // Top arrow: bar pointing right
  if (ny >= 0.33 && ny <= 0.42 && nx >= 0.2 && nx <= 0.62) return 1;
  if (inTriangle(nx, ny, 0.6, 0.24, 0.8, 0.375, 0.6, 0.51)) return 1;
  // Bottom arrow: bar pointing left
  if (ny >= 0.58 && ny <= 0.67 && nx >= 0.38 && nx <= 0.8) return 1;
  if (inTriangle(nx, ny, 0.4, 0.49, 0.2, 0.625, 0.4, 0.76)) return 1;
  return 0;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = 0.22;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      // Rounded rectangle signed distance
      const dx = Math.max(Math.abs(nx - 0.5) - (0.5 - radius), 0);
      const dy = Math.max(Math.abs(ny - 0.5) - (0.5 - radius), 0);
      const dist = Math.sqrt(dx * dx + dy * dy);
      const edge = 1.2 / size;
      let alpha = dist <= radius ? 1 : dist >= radius + edge ? 0 : 1 - (dist - radius) / edge;
      if (alpha <= 0) continue;

      // Diagonal gradient #2563eb -> #7c3aed
      const t = Math.min(1, Math.max(0, (nx + ny) / 2));
      let r = Math.round(0x25 + (0x7c - 0x25) * t);
      let g = Math.round(0x63 + (0x3a - 0x63) * t);
      let b = Math.round(0xeb + (0xed - 0xeb) * t);

      const arrow = arrowAlpha(nx, ny);
      if (arrow > 0) {
        r = 255;
        g = 255;
        b = 255;
      }
      const offset = (y * size + x) * 4;
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

for (const size of SIZES) {
  const png = renderIcon(size);
  const file = path.join(outDir, `icon-${size}.png`);
  fs.writeFileSync(file, png);
  console.log(`wrote ${path.relative(root, file)} (${png.length} bytes)`);
}
