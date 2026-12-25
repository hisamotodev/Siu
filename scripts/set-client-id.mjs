// Sets the public GitHub OAuth App Client ID in extension/src/shared/build-config.js.
// Usage: node scripts/set-client-id.mjs <client-id>
//
// This only touches a public identifier. Never commit a client secret.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'extension', 'src', 'shared', 'build-config.js');

const clientId = String(process.argv[2] || '').trim();
if (!/^[A-Za-z0-9._-]{6,100}$/.test(clientId)) {
  console.error('Usage: node scripts/set-client-id.mjs <github-oauth-app-client-id>');
  process.exit(1);
}

const source = fs.readFileSync(target, 'utf8');
const pattern = /export const DEFAULT_CLIENT_ID = '[^']*';/;
if (!pattern.test(source)) {
  console.error('DEFAULT_CLIENT_ID declaration not found in build-config.js');
  process.exit(1);
}
fs.writeFileSync(target, source.replace(pattern, `export const DEFAULT_CLIENT_ID = '${clientId}';`));
console.log(`Client ID updated in ${path.relative(root, target)}`);
