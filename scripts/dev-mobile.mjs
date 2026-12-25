// Mobile (Titanium) development helper.
//
// Watches extension/ and rebuilds dist/siu-<version>.zip on every change, then
// serves the latest ZIP over your LAN so the phone can download it directly.
// Optional --adb also pushes it to /sdcard/Download/siu-dev.zip when adb and a
// device are available.
//
// Usage:
//   npm run dev:mobile              # LAN HTTP server on port 8787
//   npm run dev:mobile -- --adb     # also adb push to the phone on each build
//   PORT=9000 npm run dev:mobile    # custom port

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionDir = path.join(root, 'extension');
const args = new Set(process.argv.slice(2));
const useAdb = args.has('--adb');
const port = Number(process.env.PORT || 8787);

function build() {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'package.mjs')], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
  const zipPath = path.join(root, 'dist', `siu-${manifest.version}.zip`);
  if (!fs.existsSync(zipPath)) throw new Error(`ZIP not found: ${zipPath}`);
  if (useAdb) {
    const res = spawnSync('adb', ['push', zipPath, '/sdcard/Download/siu-dev.zip'], {
      encoding: 'utf8',
    });
    if (res.status === 0) {
      console.log('[adb] pushed -> /sdcard/Download/siu-dev.zip');
    } else {
      console.warn(
        `[adb] push skipped: ${(res.stderr || res.error?.message || 'adb not available').trim().split('\n')[0]}`,
      );
    }
  }
  return { zipPath, version: manifest.version, builtAt: Date.now() };
}

function lanUrls() {
  const urls = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) urls.push(`http://${entry.address}:${port}/`);
    }
  }
  return urls;
}

function installPage() {
  const version = latest.version;
  const time = new Date(latest.builtAt).toLocaleTimeString();
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Siu dev build</title>
<style>
  body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#0f1115;color:#e6e8ec;line-height:1.7}
  main{max-width:560px;margin:0 auto}
  h1{font-size:22px;margin:0 0 8px}
  .muted{color:#9aa4b2;font-size:13px}
  a.btn{display:block;text-align:center;background:#3b82f6;color:#fff;text-decoration:none;font-weight:700;padding:16px;border-radius:12px;margin:18px 0;font-size:17px}
  ol{padding-left:20px;font-size:14px}
  code{background:#1f2430;padding:2px 6px;border-radius:5px;font-size:13px}
  .card{background:#171a21;border:1px solid #2a2f3a;border-radius:12px;padding:16px;margin-top:14px;font-size:13.5px}
</style></head>
<body><main>
  <h1>Siu 開発ビルド</h1>
  <div class="muted">version ${version} · ${time} に再ビルド</div>
  <a class="btn" href="/siu.zip?t=${Date.now()}">最新の siu-dev.zip をダウンロード</a>
  <div class="card">
    <ol>
      <li>上のボタンで ZIP をダウンロード</li>
      <li>Titanium ブラウザの <code>Titanium Extension</code> のオプション画面を開く</li>
      <li>「Install from local CRX / ZIP」からダウンロードした <code>siu-dev.zip</code> を選択</li>
      <li>更新後は <code>chrome://extensions</code> で Siu を再読み込み</li>
    </ol>
  </div>
  <div class="card">
    初回のみ: <code>chrome://extensions</code> →「パッケージ化されていない拡張機能を読み込む」でフォルダを直接指定する方法もあります（ZIP 不要）。PC とスマホが同じ Wi-Fi に接続されている必要があります。
  </div>
</main></body></html>`;
}

let latest;
try {
  latest = build();
} catch (err) {
  console.error('[dev] initial build failed:', err.message);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname === '/siu.zip' || pathname === '/siu-dev.zip') {
    try {
      const data = fs.readFileSync(latest.zipPath);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="siu-dev.zip"',
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`build not ready: ${err.message}`);
    }
    return;
  }
  if (pathname === '/' || pathname === '/install') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(installPage());
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(port, '0.0.0.0', () => {
  const urls = lanUrls();
  console.log(`\n[dev] Siu dev server started (version ${latest.version})`);
  console.log(`[dev] open this URL on your phone (same Wi-Fi):`);
  if (urls.length === 0) console.log(`      http://<PC-IP>:${port}/`);
  for (const url of urls) console.log(`      ${url}`);
  console.log(`[dev] local: http://localhost:${port}/`);
  console.log('[dev] watching extension/ for changes... (Ctrl+C to stop)\n');
});

let timer = null;
try {
  fs.watch(extensionDir, { recursive: true }, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        latest = build();
        console.log(`[dev] rebuilt ${latest.version} at ${new Date().toLocaleTimeString()} -> reload on phone`);
      } catch (err) {
        console.error('[dev] build failed:', err.message);
      }
    }, 400);
  });
} catch (err) {
  console.warn('[dev] file watching unavailable:', err.message);
}

process.on('SIGINT', () => {
  server.close();
  process.exit(0);
});
