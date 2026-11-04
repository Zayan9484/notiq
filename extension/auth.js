// Employee sign-in (OpenID Connect, authorization code + PKCE) through Chrome's own sign-in window.
// The CueNote server says which identity provider to use, exchanges the one-time code (keeping any client
// secret on the server), checks the employee's account, and returns a short-lived CueNote session token.
// The token is kept in chrome.storage.session: memory only, gone when the browser closes.
const KEY = 'cuenote.session';

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function getSession() {
  const { [KEY]: session } = await chrome.storage.session.get(KEY);
  return session && session.expiresAt > Date.now() + 30_000 ? session : null;
}

export async function signOut() {
  await chrome.storage.session.remove(KEY);
}

/** Opens the company sign-in page. Resolves to { token, email, expiresAt } or throws with a readable message. */
export async function signIn(api) {
  const config = await api.authConfig();
  if (config.mode !== 'oidc') return null;
  const redirectUri = chrome.identity.getRedirectURL('cuenote');
  const verifier = random(32);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = random(16);
  const nonce = random(16);
  const url = new URL(config.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: config.scope,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(config.prompt ? { prompt: config.prompt } : {}),
  }).toString();

  let result;
  try {
    result = await chrome.identity.launchWebAuthFlow({ url: url.href, interactive: true });
  } catch (err) {
    throw new Error(`Sign-in was cancelled or failed (${err.message}).`);
  }
  const back = new URL(result);
  if (back.searchParams.get('error')) throw new Error(`Sign-in failed: ${back.searchParams.get('error_description') ?? back.searchParams.get('error')}`);
  if (back.searchParams.get('state') !== state || !back.searchParams.get('code')) throw new Error('Sign-in failed: unexpected response.');
  const session = await api.authExchange({ code: back.searchParams.get('code'), codeVerifier: verifier, redirectUri, nonce });
  await chrome.storage.session.set({ [KEY]: session });
  return session;
}
