// Employee sign-in for the hosted CueNote backend (OpenID Connect, authorization code + PKCE).
// The extension gets a one-time code from the company identity provider (Entra ID, Okta, Google Workspace, ...)
// and sends it here. This server exchanges it (any client secret stays here), verifies the ID token
// (RS256 signature against the provider's published keys, issuer, audience, expiry, nonce), checks the
// employee's email domain, and returns a short-lived CueNote session token (HMAC-signed).
import { createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

const b64urlJson = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const fail = (status, error, message) => Object.assign(new Error(message), { status, error });

export function loadAuthConfig(env = process.env) {
  if ((env.AUTH_MODE ?? 'none') === 'none') return { mode: 'none' };
  if (env.AUTH_MODE !== 'oidc') throw new Error(`AUTH_MODE must be "oidc" (or "none" for local development), got "${env.AUTH_MODE}"`);
  const missing = ['AUTH_ISSUER', 'AUTH_CLIENT_ID', 'AUTH_ALLOWED_DOMAINS', 'AUTH_EXTENSION_IDS', 'SESSION_SECRET'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Hosted sign-in is not configured: set ${missing.join(', ')}`);
  if (env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const issuer = env.AUTH_ISSUER.replace(/\/+$/, '');
  if (!/^https:\/\//.test(issuer) && env.AUTH_ALLOW_HTTP_ISSUER !== '1') throw new Error('AUTH_ISSUER must be https');
  return {
    mode: 'oidc',
    issuer,
    clientId: env.AUTH_CLIENT_ID,
    clientSecret: env.AUTH_CLIENT_SECRET || null,
    scope: env.AUTH_SCOPE || 'openid email profile',
    prompt: env.AUTH_PROMPT || null,
    allowedDomains: env.AUTH_ALLOWED_DOMAINS.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
    extensionIds: env.AUTH_EXTENSION_IDS.split(',').map((d) => d.trim()).filter((d) => /^[a-p]{32}$/.test(d)),
    sessionSecret: env.SESSION_SECRET,
    sessionHours: Number(env.SESSION_HOURS || 8),
  };
}

export function createAuth(config, { fetchImpl = fetch } = {}) {
  let discovery = null;
  let jwks = null;
  let jwksAt = 0;

  async function discover() {
    if (discovery) return discovery;
    const res = await fetchImpl(`${config.issuer}/.well-known/openid-configuration`);
    if (!res.ok) throw fail(502, 'idp_unreachable', 'The company sign-in service could not be reached.');
    discovery = await res.json();
    return discovery;
  }

  async function keyFor(kid) {
    // Keys are cached for 10 minutes and refetched once when an unknown key id appears (key rotation).
    if (!jwks || Date.now() - jwksAt > 600_000 || !jwks.keys.some((k) => k.kid === kid)) {
      const res = await fetchImpl((await discover()).jwks_uri);
      if (!res.ok) throw fail(502, 'idp_unreachable', 'The company sign-in keys could not be fetched.');
      jwks = await res.json();
      jwksAt = Date.now();
    }
    const jwk = jwks.keys.find((k) => k.kid === kid && k.kty === 'RSA');
    return jwk ? createPublicKey({ key: jwk, format: 'jwk' }) : null;
  }

  async function verifyIdToken(idToken, nonce) {
    const parts = String(idToken).split('.');
    if (parts.length !== 3) throw fail(401, 'auth_required', 'Sign-in returned an invalid token.');
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (header.alg !== 'RS256') throw fail(401, 'auth_required', 'Sign-in token uses an unsupported algorithm.');
    const key = await keyFor(header.kid);
    if (!key || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) {
      throw fail(401, 'auth_required', 'Sign-in token signature is not valid.');
    }
    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== (await discover()).issuer) throw fail(401, 'auth_required', 'Sign-in token has the wrong issuer.');
    if (!aud.includes(config.clientId)) throw fail(401, 'auth_required', 'Sign-in token is for another app.');
    if (!(claims.exp > now - 60) || (claims.nbf && claims.nbf > now + 60)) throw fail(401, 'auth_required', 'Sign-in token has expired.');
    if (nonce && claims.nonce !== nonce) throw fail(401, 'auth_required', 'Sign-in response did not match this request.');
    const email = String(claims.email ?? claims.preferred_username ?? claims.upn ?? '').toLowerCase();
    if (!email.includes('@') || claims.email_verified === false) throw fail(403, 'forbidden', 'Your account has no verified company email.');
    if (!config.allowedDomains.includes(email.split('@')[1])) throw fail(403, 'forbidden', 'CueNote is only available to company accounts.');
    return { sub: String(claims.sub), email };
  }

  /** Exchanges the one-time code from the extension for a CueNote session. */
  async function exchange({ code, codeVerifier, redirectUri, nonce }) {
    const m = /^https:\/\/([a-p]{32})\.chromiumapp\.org\/cuenote$/.exec(String(redirectUri));
    if (!m || !config.extensionIds.includes(m[1])) throw fail(403, 'forbidden', 'This copy of CueNote is not approved for this server.');
    if (typeof code !== 'string' || typeof codeVerifier !== 'string') throw fail(400, 'bad_request', 'Missing sign-in code.');
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: config.clientId, code_verifier: codeVerifier });
    if (config.clientSecret) body.set('client_secret', config.clientSecret);
    const res = await fetchImpl((await discover()).token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const tokens = await res.json().catch(() => ({}));
    if (!res.ok || !tokens.id_token) throw fail(401, 'auth_required', `Sign-in failed: ${tokens.error_description ?? tokens.error ?? res.status}`);
    const user = await verifyIdToken(tokens.id_token, nonce);
    const expiresAt = Date.now() + config.sessionHours * 3_600_000;
    return { token: issueSession({ ...user, exp: expiresAt }), email: user.email, expiresAt };
  }

  function issueSession(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${createHmac('sha256', config.sessionSecret).update(body).digest('base64url')}`;
  }

  /** Returns { sub, email } for a valid session token from the Authorization header, else null. */
  function verifySession(authorization) {
    const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    if (!token) return null;
    const [body, mac] = token.split('.');
    if (!body || !mac) return null;
    const expected = createHmac('sha256', config.sessionSecret).update(body).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const payload = b64urlJson(body);
    return payload.exp > Date.now() ? { sub: payload.sub, email: payload.email } : null;
  }

  async function publicConfig() {
    const d = await discover();
    return { mode: 'oidc', authorizationEndpoint: d.authorization_endpoint, clientId: config.clientId, scope: config.scope, prompt: config.prompt };
  }

  return { exchange, verifySession, publicConfig, verifyIdToken };
}
