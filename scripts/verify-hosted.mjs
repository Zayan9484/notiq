// End-to-end check of the EMPLOYEE build against a HOSTED-mode backend, all on this machine:
//  - backend: server.mjs with CUENOTE_MODE=hosted over HTTPS, reached by Chrome as https://cuenote.test
//  - sign-in: a fake company identity provider (OpenID Connect) on a local HTTPS port
//  - video: the fake YouTube page; AI: the local fake Gemini (test double)
// Covers: no localhost in the employee build, sign-in through Chrome's sign-in window, refused requests
// (no token, other origins, wrong domain, unapproved extension, tampered token), usage limits, Word export,
// and offline behaviour (own notes and Markdown keep working).
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeIdp, startFakeYouTube } from '../lib/testing/fakes.mjs';
import { captureDownloads, markdownFrom } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'hosted');
const out = join(root, 'tmp', 'verify', 'hosted');
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// The backend's own calls to the local fake sign-in service use its self-signed certificate.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const tls = makeCert(join(tmp, 'certs'), ['cuenote.test', 'www.youtube.com', '127.0.0.1']);
const CLIENT_ID = 'cuenote-test-client';
let idpEmail = 'test.employee@example.com';
const yt = await startFakeYouTube({ tls, video: join(root, 'generated', 'demo-lesson', 'lesson.webm') });
const gemini = await startFakeGemini();
const { createServer: createNet } = await import('node:net');
const freePort = () => new Promise((r) => { const srv = createNet().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => r(p)); }); });
const idpPort = await freePort();
const ISSUER = `https://127.0.0.1:${idpPort}`;
const realIdp = await startFakeIdp({ tls, issuer: ISSUER, clientId: CLIENT_ID, email: () => idpEmail, port: idpPort });

// Employee build with a fixed test key, so the extension ID (and sign-in redirect) is known.
const keyFile = join(tmp, 'extension-test-key.pem');
writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
const build = execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--profile', 'employee', '--backend', 'https://cuenote.test',
  '--key-file', keyFile, '--out', 'dist/extension-hosted-test'], { encoding: 'utf8' });
const extensionId = /extension ID ([a-p]{32})/.exec(build)[1];
const extDir = join(root, 'dist', 'extension-hosted-test');

const ownFiles = readdirSync(extDir, { recursive: true }).filter((f) => !String(f).startsWith('vendor') && /\.(js|json|html|css)$/.test(f));
const localRefs = ownFiles.filter((f) => /127\.0\.0\.1|localhost/.test(readFileSync(join(extDir, f), 'utf8')));
check('employee build has no localhost/127.0.0.1 in its own files, manifest or permissions', localRefs.length === 0, localRefs.join(', ') || `${ownFiles.length} files checked`);

const backendPort = await freePort();
const BACKEND_ENV = {
  ...process.env, CUENOTE_MODE: 'hosted', PORT: String(backendPort), HOST: '127.0.0.1',
  TLS_CERT_FILE: tls.certFile, TLS_KEY_FILE: tls.keyFile, PUBLIC_URL: 'https://cuenote.test/',
  AUTH_MODE: 'oidc', AUTH_ISSUER: ISSUER, AUTH_CLIENT_ID: CLIENT_ID, AUTH_ALLOWED_DOMAINS: 'example.com',
  AUTH_EXTENSION_IDS: extensionId, SESSION_SECRET: randomBytes(32).toString('hex'),
  AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com',
  LIMIT_AI_PER_MINUTE: '2', LIMIT_AI_PER_DAY: '100',
};
const serverLog = [];
const startBackend = () => {
  const s = spawn(process.execPath, ['server.mjs'], { cwd: root, env: BACKEND_ENV, stdio: 'pipe' });
  s.stdout.on('data', (d) => serverLog.push(d.toString()));
  s.stderr.on('data', (d) => serverLog.push(d.toString()));
  return new Promise((res, rej) => {
    s.stdout.on('data', (d) => d.toString().includes('listening on https://') && res(s));
    s.on('exit', (c) => rej(new Error(`backend exited ${c}: ${serverLog.join('')}`)));
  });
};
let backend = await startBackend();
const api = (path, init = {}) => fetch(`https://127.0.0.1:${backendPort}${path}`, init);

// ---- Direct API checks: nothing works without a signed-in employee ----------------------
const segment = { start: 0, end: 5, frames: [{ t: 1, mime: 'image/jpeg', data: '/9j/' }] };
const post = (path, body, headers = {}) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const health = await (await api('/api/health')).json();
const noToken = await post('/api/ai/segment', { pageUrl: 'https://www.youtube.com/watch?v=x', segment });
const noTokenExport = await post('/api/export/docx', { lessonId: 'x', title: 'x', sections: [], learnerNotes: [{ t: 1, text: 'x' }] });
const badOrigin = await api('/api/auth/config', { headers: { Origin: 'https://evil.example' } });
const demoPage = await api('/');
check('hosted backend: health is public; AI and exports need sign-in; other origins and the demo page are refused',
  health.mode === 'hosted' && noToken.status === 401 && (await noToken.json()).error === 'auth_required'
  && noTokenExport.status === 401 && badOrigin.status === 403 && demoPage.status === 404 && gemini.requests.length === 0);

// A code for the given email and redirect, obtained the way Chrome would (PKCE), for direct checks.
async function codeFor(redirectUri) {
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(`${ISSUER}/authorize`);
  url.search = new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirectUri, state: 's', nonce: 'n',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
  const res = await fetch(url, { redirect: 'manual' });
  return { code: new URL(res.headers.get('location')).searchParams.get('code'), verifier };
}
const redirect = `https://${extensionId}.chromiumapp.org/cuenote`;
idpEmail = 'someone@other-company.com';
let c = await codeFor(redirect);
const wrongDomain = await post('/api/auth/exchange', { code: c.code, codeVerifier: c.verifier, redirectUri: redirect, nonce: 'n' });
idpEmail = 'test.employee@example.com';
const otherExt = `https://${'a'.repeat(32)}.chromiumapp.org/cuenote`;
c = await codeFor(otherExt);
const unapproved = await post('/api/auth/exchange', { code: c.code, codeVerifier: c.verifier, redirectUri: otherExt, nonce: 'n' });
c = await codeFor(redirect);
const goodSession = await (await post('/api/auth/exchange', { code: c.code, codeVerifier: c.verifier, redirectUri: redirect, nonce: 'n' })).json();
const [body, mac] = goodSession.token.split('.');
const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), email: 'boss@example.com' })).toString('base64url');
const tampered = await post('/api/ai/segment', { pageUrl: 'https://www.youtube.com/watch?v=x', segment }, { Authorization: `Bearer ${forged}.${mac}` });
check('sign-in refuses other email domains, unapproved extension IDs and tampered tokens',
  wrongDomain.status === 403 && unapproved.status === 403 && goodSession.email === 'test.employee@example.com' && tampered.status === 401 && gemini.requests.length === 0,
  `${wrongDomain.status}/${unapproved.status}/${tampered.status}`);

// ---- The employee extension end to end ------------------------------------------------
const chrome = await launchChrome({
  extensions: [extDir],
  extraArgs: [
    `--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${yt.port},MAP cuenote.test 127.0.0.1:${backendPort},MAP *.youtube.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND`,
    '--ignore-certificate-errors',
  ],
});
try {
  check('extension ID matches the build key (the sign-in redirect relies on it)', chrome.extensionIds[0] === extensionId, extensionId);
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'https://www.youtube.com/watch?v=AAA' });
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  const panelUrl = `chrome-extension://${extensionId}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}`;
  const panel = await chrome.newPage({ width: 417, height: 900, url: panelUrl });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const vis = (id) => panel.eval(`!!document.getElementById('${id}')?.checkVisibility()`);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const text = (id) => panel.eval(`document.getElementById('${id}').textContent`);

  await click('open-settings');
  check('Settings shows the company server and "Not signed in"; no URL or key to enter',
    (await text('server-origin')) === 'https://cuenote.test' && (await text('account-status')) === 'Not signed in'
    && await vis('sign-in') && !(await panel.eval(`!!document.querySelector('input[type=url], input[type=password], input[type=text]')`)));
  await click('open-settings');

  // Start: sign in through Chrome's sign-in window, then the share prompt, then capture.
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '15'; s.dispatchEvent(new Event('change')); })()`);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility() || document.getElementById('ai-error').checkVisibility()`, 20000);
  const signedIn = await panel.eval(`chrome.storage.session.get('cuenote.session').then((r) => r['cuenote.session']?.email ?? null)`);
  check('Start signs the employee in through Chrome\'s sign-in window (company identity provider)',
    signedIn === 'test.employee@example.com' && realIdp.log.includes('/authorize') && await vis('consent'), signedIn ?? await text('ai-error'));
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 0; return v.play(); })()`);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 40000);
  check('AI notes arrive through the hosted backend with the employee session', gemini.requests.some((r) => r.kind === 'segment')
    && serverLog.join('').includes('for test.employee@example.com'));

  // Usage limit: 2 AI batches per minute; the third is refused visibly and capture stops, notes kept.
  await panel.waitFor(`document.getElementById('quota-banner').checkVisibility()`, 60000);
  const banner = await text('quota-banner');
  const afterLimit = await panel.eval(`({ capturing: document.getElementById('capture-indicator').checkVisibility(), sections: document.querySelectorAll('.nd-section').length })`);
  check('usage limit is enforced per employee and shown in the panel; capture stops, notes are kept',
    /limit of 2 AI note batches per minute/.test(banner) && !afterLimit.capturing && afterLimit.sections >= 1, banner.slice(0, 80));
  await page.eval(`document.querySelector('video').pause()`);
  writeFileSync(join(out, 'panel-hosted.png'), await panel.screenshot());

  // Word export through the hosted backend, captured as the downloaded file.
  await panel.eval(`(() => { window.__downloads = {}; const blobs = new Map(); const make = URL.createObjectURL;
    URL.createObjectURL = (b) => { const u = make(b); blobs.set(u, b); return u; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { const blob = blobs.get(this.href);
      if (!blob || !this.download) return click.call(this);
      blob.arrayBuffer().then((buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
        window.__downloads[this.download.split('.').pop()] = btoa(s); }); }; })()`);
  await panel.eval(`document.querySelector('[data-export="docx"]').click()`);
  await panel.waitFor(`window.__downloads.docx`, 60000);
  const docx = Buffer.from(await panel.eval(`window.__downloads.docx`), 'base64');
  check('Word export works through the hosted backend for the signed-in employee', docx.subarray(0, 2).toString() === 'PK' && docx.includes('word/document.xml'));

  // ---- Offline: stop the backend ----------------------------------------------------------
  backend.kill();
  await sleep(500);
  await panel.goto(panelUrl);
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const offline = await panel.eval(`({ note: document.getElementById('offline-note').checkVisibility() ? document.getElementById('offline-note').textContent : '',
    start: document.getElementById('ai-start').disabled, sections: document.querySelectorAll('.nd-section').length })`);
  check('server offline: the panel says so plainly and AI notes are unavailable; earlier notes still show',
    /Can't reach the CueNote server/.test(offline.note) && offline.start && offline.sections >= 1, offline.note.slice(0, 60));
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 5; return v.play(); })()`);
  await sleep(800);
  await click('add-note');
  await panel.waitFor(`document.getElementById('note-editor').checkVisibility()`);
  const pausedWhileWriting = await page.eval(`document.querySelector('video').paused`);
  await panel.eval(`(() => { const t = document.getElementById('note-text'); t.value = 'Written while the server was offline'; t.dispatchEvent(new Event('input')); })()`);
  await click('save-note');
  await sleep(500);
  const mine = await panel.eval(`[...document.querySelectorAll('.nd-learner .learner-text')].map((n) => n.textContent)`);
  check('server offline: writing your own note still pauses the video and saves it', pausedWhileWriting && mine.includes('Written while the server was offline')
    && !(await page.eval(`document.querySelector('video').paused`)));
  await captureDownloads(panel);
  const md = await markdownFrom(panel);
  await panel.eval(`document.querySelector('[data-export="pdf"]').click()`);
  await panel.waitFor(`/need the CueNote server/.test(document.getElementById('export-status').textContent)`, 10000);
  check('server offline: Markdown export works (built in the extension); Word/PDF explain they need the server',
    md.includes('Written while the server was offline') && md.includes('https://www.youtube.com/watch?v=AAA&t=5s') && !(await panel.eval(`!!window.__downloads.pdf`)));
  writeFileSync(join(out, 'panel-offline.png'), await panel.screenshot());

  // Sign out (session is memory-only and cleared).
  backend = await startBackend();
  await panel.goto(panelUrl);
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  await click('open-settings');
  await panel.waitFor(`document.getElementById('sign-out').checkVisibility()`, 5000);
  await click('sign-out');
  await sleep(300);
  check('Sign out clears the session', (await text('account-status')) === 'Not signed in'
    && (await panel.eval(`chrome.storage.session.get(null).then((r) => Object.keys(r).length)`)) === 0);
} finally {
  await chrome.close();
  backend.kill();
  yt.close();
  gemini.close();
  realIdp.close();
}
writeFileSync(join(out, 'backend-log.txt'), serverLog.join(''));
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} hosted checks passed (employee build, local HTTPS backend, fake sign-in, test double).`);
process.exit(failed ? 1 : 0);
