// Public build-time configuration.
//
// NEVER put secrets here (no client secret, no tokens, no passphrases).
// A GitHub OAuth App "Client ID" is public information and may be baked in at
// build time if you distribute the extension for a specific OAuth App.
// Users can also enter it in the options page.

export const DEFAULT_CLIENT_ID = '';
