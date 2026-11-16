// CueNote backend.
// Developer mode (default): local only (127.0.0.1), no sign-in, also serves the demo lesson and web player.
// Hosted mode (CUENOTE_MODE=hosted): API only for the employee extension, employee sign-in required for AI
// notes and Word/PDF exports, per-employee usage limits, requests only from approved extension IDs.
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_NOTES_PROVIDER, getProvider, validateNotesDocument } from './lib/notes/providers.mjs';
import { exportNotes } from './lib/export/index.mjs';
import { BETTER_MODEL, describeAi, FREE_TIER_MODELS, isAllowedPage, loadAiConfig } from './lib/ai/config.mjs';
import { diagramForNotes, NOTE_DETAIL, NOTE_LANGUAGES, notesForSegment, ProviderError, summaryForMeeting } from './lib/ai/gemini.mjs';
import { createAuth, loadAuthConfig } from './lib/hosted/auth.mjs';
import { loadLimits } from './lib/hosted/limits.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const HOSTED = process.env.CUENOTE_MODE === 'hosted';
const HOST = process.env.HOST ?? (HOSTED ? '0.0.0.0' : '127.0.0.1');
const PORT = Number(process.env.PORT ?? 4173);
const TLS = process.env.TLS_CERT_FILE && process.env.TLS_KEY_FILE
  ? { cert: readFileSync(process.env.TLS_CERT_FILE), key: readFileSync(process.env.TLS_KEY_FILE) } : null;

// Hosted mode fails closed: it will not start without employee sign-in configured.
let authConfig;
try {
  authConfig = loadAuthConfig(process.env);
} catch (err) {
  console.error(`${err.message}. Refusing to start.`);
  process.exit(1);
}
if (HOSTED && authConfig.mode !== 'oidc') {
  console.error('CUENOTE_MODE=hosted requires AUTH_MODE=oidc (employee sign-in). Refusing to start.');
  process.exit(1);
}
if (!HOSTED && authConfig.mode !== 'none') {
  console.error('Employee sign-in (AUTH_MODE=oidc) is only used with CUENOTE_MODE=hosted.');
  process.exit(1);
}
const auth = HOSTED ? createAuth(authConfig) : null;
const limits = loadLimits(process.env);
const allowedOrigins = HOSTED ? authConfig.extensionIds.map((id) => `chrome-extension://${id}`) : [];
const PUBLIC_URL = process.env.PUBLIC_URL ?? `${TLS ? 'https' : 'http'}://${HOST}:${PORT}/`;
const VERSION = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
// --no-ai: never contact an AI provider from this process, even if .env holds a key.
const NO_AI = process.argv.includes('--no-ai');
const aiConfig = () => loadAiConfig(root, NO_AI ? { ...process.env, AI_PROVIDER: 'none' } : process.env);

const MOUNTS = [
  ['/generated/', join(root, 'generated')],
  ['/vendor/', join(root, 'vendor')],
  ['/shared/', join(root, 'shared')],
  ['/icons/', join(root, 'extension', 'icons')],
  // The desktop app's windows (served only by its built-in server) and the audio worklet it shares with the extension.
  ['/desktop/capture-worklet.js', join(root, 'extension', 'capture-worklet.js')],
  ['/desktop/', join(root, 'desktop', 'ui')],
  ['/', join(root, 'app')],
];
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webm': 'video/webm', '.vtt': 'text/vtt; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.wav': 'audio/wav',
};

const loadLesson = (id) => {
  const lesson = JSON.parse(readFileSync(join(root, 'content', 'demo-lesson', 'lesson.json'), 'utf8'));
  if (lesson.id !== id) throw Object.assign(new Error('Lesson not found'), { status: 404 });
  return lesson;
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function serveStatic(req, res, pathname) {
  const [prefix, dir] = MOUNTS.find(([p]) => pathname.startsWith(p));
  // A mount can also be one file (served only at exactly its own path).
  const single = existsSync(dir) && statSync(dir).isFile();
  if (single && pathname !== prefix) return sendJson(res, 404, { error: 'Not found' });
  let file = single ? dir : normalize(join(dir, decodeURIComponent(pathname.slice(prefix.length)) || 'index.html'));
  if (!file.startsWith(dir + sep) && file !== dir) return sendJson(res, 403, { error: 'Forbidden' });
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) return sendJson(res, 404, { error: 'Not found' });

  const size = statSync(file).size;
  const headers = { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range) {
    let start = range[1] === '' ? size - Number(range[2]) : Number(range[1]);
    let end = range[1] !== '' && range[2] !== '' ? Number(range[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(end, size - 1);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

async function readJsonBody(req, limit = 1_000_000) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
  }
  return JSON.parse(body);
}

// Batches of up to 5 minutes (30 s, 1, 2, 3 or 5 min): 5 min of 16 kHz mono WAV is about 12.8 MB as base64, and a
// request with its frames stays under Gemini's 20 MB limit for inline data.
const MAX_SEGMENT_SEC = 300;
const MAX_FRAMES = 12;
const MAX_CUES = 60;
const MAX_AUDIO_B64 = 14_000_000;
const isB64 = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/=]+$/.test(s);

function validateSegment(s) {
  const bad = (msg) => Object.assign(new Error(`Invalid segment: ${msg}`), { status: 400 });
  if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end <= s.start || s.end - s.start > MAX_SEGMENT_SEC + 5) throw bad('times');
  if (s.audio && (s.audio.mime !== 'audio/wav' || !isB64(s.audio.data, MAX_AUDIO_B64))) throw bad('audio');
  const frames = Array.isArray(s.frames) ? s.frames : [];
  if (frames.length > MAX_FRAMES || !frames.every((f) => Number.isFinite(f.t) && f.mime === 'image/jpeg' && isB64(f.data, 2_000_000))) throw bad('frames');
  if (!s.audio && !frames.length) throw bad('empty');
  const meeting = s.mode === 'meeting';
  // Meetings (desktop app): small pictures of the meeting window, to see names and who is speaking (up to 60 a batch),
  // and when the note-taker spoke, measured from their own microphone ([[from, to], ...] in meeting time).
  const cues = meeting && Array.isArray(s.cues) ? s.cues : [];
  if (cues.length > MAX_CUES || !cues.every((f) => Number.isFinite(f.t) && f.mime === 'image/jpeg' && isB64(f.data, 400_000))) throw bad('cues');
  const youSpoke = meeting && Array.isArray(s.youSpoke) ? s.youSpoke : null;
  if (youSpoke && (youSpoke.length > 500 || !youSpoke.every((r) => Array.isArray(r) && r.length === 2 && r.every(Number.isFinite) && r[1] >= r[0]))) throw bad('youSpoke');
  // "meeting": audio (Google Meet in the extension; any meeting in the desktop app), written up as meeting notes.
  return { start: s.start, end: s.end, audio: s.audio ?? null, frames, mode: meeting ? 'meeting' : 'video', ...(meeting ? { cues, youSpoke } : {}) };
}

/** Hosted mode: the signed-in employee, or a 401. Developer mode: a fixed local user. */
function requireUser(req) {
  if (!HOSTED) return { sub: 'local', email: 'local' };
  const user = auth.verifySession(req.headers.authorization);
  if (!user) throw Object.assign(new Error('Sign in to use CueNote AI notes and Word/PDF exports.'), { status: 401, error: 'auth_required' });
  return user;
}

/** Per-employee usage limits apply to the hosted backend only; the local developer server is unlimited. */
function enforceLimit(limiter, user) {
  if (!HOSTED) return;
  const r = limiter(user.sub);
  if (!r.ok) throw Object.assign(new Error(r.message), { status: 429, error: 'usage_limit', retryAfterSec: r.retryAfterSec });
}

const handler = async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  try {
    let m;
    if (HOSTED) {
      // Only approved copies of the extension may call the API (browsers send their origin).
      const origin = req.headers.origin;
      if (origin && allowedOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      } else if (origin && url.pathname !== '/api/health') {
        return sendJson(res, 403, { error: 'forbidden', message: 'This origin is not allowed.' });
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '600' });
        return res.end();
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, mode: HOSTED ? 'hosted' : 'developer', version: VERSION });
    }
    if (!HOSTED && req.method === 'GET' && url.pathname === '/setup') return serveStatic(req, res, '/setup.html');
    if (!HOSTED && req.method === 'GET' && url.pathname === '/api/setup-info') {
      // For the one-time "add CueNote to your own Chrome" page: the folder to choose in Load unpacked.
      // (No CORS headers here, so other sites' pages cannot read it.)
      return sendJson(res, 200, { version: VERSION, extensionDir: process.env.CUENOTE_EXTENSION_DIR ?? join(root, 'dist', 'extension') });
    }
    if (!HOSTED && req.method === 'POST' && url.pathname === '/api/shutdown') {
      // "Stop CueNote" from the launcher on this PC. It needs the token the launcher started this server with; a web
      // page cannot send that header (it would need a CORS preflight, which this server does not answer).
      const token = process.env.CUENOTE_SHUTDOWN_TOKEN;
      if (!token || req.headers['x-cuenote-token'] !== token) return sendJson(res, 403, { error: 'forbidden' });
      sendJson(res, 200, { ok: true });
      console.log('Stopping (asked by Stop CueNote).');
      return setTimeout(() => process.exit(0), 100);
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/config') {
      return sendJson(res, 200, HOSTED ? await auth.publicConfig() : { mode: 'none' });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/exchange') {
      if (!HOSTED) return sendJson(res, 404, { error: 'not_found', message: 'No sign-in on the local server.' });
      const session = await auth.exchange(await readJsonBody(req, 20_000));
      console.log(`Sign-in: ${session.email}`);
      return sendJson(res, 200, session);
    }
    if (HOSTED && !url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found' });
    if (HOSTED && /^\/api\/(lessons|ai-notes-provider)/.test(url.pathname)) return sendJson(res, 404, { error: 'not_found' });
    if (req.method === 'GET' && (m = /^\/api\/lessons\/([\w-]+)$/.exec(url.pathname))) {
      return sendJson(res, 200, loadLesson(m[1]));
    }
    if (req.method === 'GET' && url.pathname === '/api/ai-notes-provider') {
      // Lets the player label the "AI notes" choice (demo or saved replay) until a real model is connected.
      const { name, simulated, replay = false, label } = getProvider(url.searchParams.get('provider') ?? AI_NOTES_PROVIDER, root);
      return sendJson(res, 200, { name, simulated, replay, label });
    }
    if (req.method === 'GET' && (m = /^\/api\/lessons\/([\w-]+)\/notes$/.exec(url.pathname))) {
      const lesson = loadLesson(m[1]);
      const provider = getProvider(url.searchParams.get('provider') ?? AI_NOTES_PROVIDER, root);
      return sendJson(res, 200, validateNotesDocument(await provider.generateNotes({ lesson })));
    }
    if (req.method === 'POST' && (m = /^\/api\/export\/(md|docx|pdf)$/.exec(url.pathname))) {
      enforceLimit(limits.exports, requireUser(req));
      // Full-resolution screenshots make exports larger than AI batches.
      const doc = validateNotesDocument(await readJsonBody(req, 64_000_000));
      const file = await exportNotes(doc, m[1], { appUrl: PUBLIC_URL });
      res.writeHead(200, {
        'Content-Type': file.contentType,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Content-Length': file.data.length,
      });
      return res.end(file.data);
    }
    if (req.method === 'GET' && url.pathname === '/api/ai/status') {
      return sendJson(res, 200, describeAi(aiConfig()));
    }
    if (req.method === 'POST' && (url.pathname === '/api/ai/segment' || url.pathname === '/api/ai/diagram' || url.pathname === '/api/ai/summary')) {
      const user = requireUser(req);
      enforceLimit(limits.ai, user);
      let config = aiConfig();
      const body = await readJsonBody(req, 30_000_000);
      // "Better" (meeting notes): the stronger free-tier model for this request.
      if (body.quality === 'better' && FREE_TIER_MODELS.includes(BETTER_MODEL)) config = { ...config, model: BETTER_MODEL };
      if (!isAllowedPage(body.pageUrl, config)) {
        return sendJson(res, 403, { error: 'page_not_allowed',
          message: HOSTED ? 'AI notes are not available on this site.'
            : `AI notes are not enabled for this site. Allowed: ${config.allowedSites.join(', ') || 'none'} (ALLOWED_SITES in the backend .env).` });
      }
      if (!config.ready) return sendJson(res, 503, { error: 'not_configured', message: config.problems.join(' ') });
      const { generatedBy } = describeAi(config);
      if (url.pathname === '/api/ai/segment') {
        const segment = validateSegment(body.segment);
        console.log(`AI segment ${segment.start.toFixed(1)}-${segment.end.toFixed(1)}s for ${user.email} -> ${config.isTestDouble ? 'local test double' : 'Gemini'} ${config.model}`
          + ` (audio ${segment.audio ? Math.round(segment.audio.data.length * 0.75 / 1024) + 'KB' : 'none'}, ${segment.frames.length} frames)`);
        const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
        const { sections, notices, restored, participants } = await notesForSegment(config, segment, {
          previousHeadings: (body.previousHeadings ?? []).filter((s) => typeof s === 'string').slice(-40),
          language: NOTE_LANGUAGES.includes(body.language) ? body.language : 'English',
          detail: NOTE_DETAIL.includes(body.detail) ? body.detail : 'concise',
          // Meetings: the note-taker's name, and the people already identified earlier in this meeting.
          you: text(body.you, 80),
          participants: (Array.isArray(body.participants) ? body.participants : []).map((p) => text(p, 80)).filter(Boolean).slice(0, 30),
        });
        console.log(`AI segment ${segment.start.toFixed(1)}-${segment.end.toFixed(1)}s <- ${sections.length} sections, ${notices} on-screen notices, ${restored} restored by safeguard`
          + `${segment.mode === 'meeting' ? `, ${segment.cues.length} meeting pictures, ${participants.length} speakers` : ''}`);
        return sendJson(res, 200, { sections, generatedBy, notices, restored, participants });
      }
      const sections = (Array.isArray(body.sections) ? body.sections : [])
        .filter((s) => Number.isFinite(s?.t) && typeof s.heading === 'string' && Array.isArray(s.points))
        .slice(0, 100)
        .map((s) => ({ t: s.t, heading: s.heading.slice(0, 200), points: s.points.filter((p) => typeof p?.text === 'string').slice(0, 20) }));
      if (url.pathname === '/api/ai/summary') {
        // The end-of-meeting summary is built from the notes text; no audio is sent again.
        if (!sections.length) return sendJson(res, 400, { error: 'too_few_notes', message: 'There are no meeting notes to summarize yet.' });
        console.log(`AI summary from ${sections.length} sections -> ${config.isTestDouble ? 'local test double' : 'Gemini'} ${config.model}`);
        const language = NOTE_LANGUAGES.includes(body.language) ? body.language : 'English';
        return sendJson(res, 200, { summary: await summaryForMeeting(config, String(body.title ?? 'Meeting').slice(0, 200), sections, language), generatedBy });
      }
      if (sections.length < 2) return sendJson(res, 400, { error: 'too_few_notes', message: 'At least two note sections are needed for a diagram.' });
      console.log(`AI diagram from ${sections.length} sections -> ${config.isTestDouble ? 'local test double' : 'Gemini'} ${config.model}`);
      return sendJson(res, 200, { diagram: await diagramForNotes(config, String(body.title ?? 'Training video'), sections), generatedBy });
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    if (err instanceof ProviderError) {
      console.log(`AI provider error: ${err.code} ${err.message}`);
      return sendJson(res, err.status, { error: err.code, message: err.message, retryAfterSec: err.retryAfterSec });
    }
    if (!err.status) console.error(err);
    // Hosted errors use a code plus a readable message; developer errors keep the plain message.
    sendJson(res, err.status ?? 500, err.error
      ? { error: err.error, message: err.message, ...(err.retryAfterSec ? { retryAfterSec: err.retryAfterSec } : {}) }
      : { error: HOSTED && !err.status ? 'server_error' : err.message });
  }
};

const server = TLS ? createHttpsServer(TLS, handler) : createServer(handler);
server.listen(PORT, HOST, () => console.log(HOSTED
  ? `CueNote hosted backend listening on ${TLS ? 'https' : 'http'}://${HOST}:${PORT}/ (sign-in required, limits on)`
  : `Training notes demo: http://${HOST}:${PORT}/${NO_AI ? ' (AI requests disabled)' : ''}`));
