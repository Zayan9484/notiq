// Build-time configuration. scripts/build-extension.mjs rewrites this file in dist/; employees never edit it
// and never enter a server address or key. These defaults are the local developer setup.
export const CONFIG = {
  profile: 'developer',
  // The CueNote backend: holds the AI key, writes AI notes, builds Word/PDF exports.
  backend: 'http://127.0.0.1:4173',
  // Employee sign-in (OpenID Connect). null = no sign-in (local developer backend only).
  auth: null,
};
