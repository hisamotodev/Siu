// Public build-time configuration.
//
// The GitHub OAuth App "Client ID" is public information (NOT a secret).
// One OAuth App is registered by the extension publisher and its Client ID is
// baked into each distributed build, so end users simply click
// "GitHub でサインイン" and never type a Client ID.
//
// Maintainer / self-hoster setup (one time):
//   1. Create a GitHub OAuth App at https://github.com/settings/applications/new
//      and enable "Enable Device Flow". No callback URL is required.
//   2. Run `node scripts/set-client-id.mjs <client-id>` (or edit the value
//      below). The value is safe to commit — never put a client secret, token
//      or passphrase in this file or anywhere in the repository.
//
// Alternatively `HT_SYNC_CLIENT_ID=<id> npm run package` injects the Client ID
// into the packaged ZIP without modifying the source tree.

export const DEFAULT_CLIENT_ID = 'Ov23li7u5uYEEvyePO9i';

export function resolveClientId() {
  return String(DEFAULT_CLIENT_ID || '').trim();
}
