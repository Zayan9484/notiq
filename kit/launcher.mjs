// CueNote launcher (run by CueNote.exe and "CueNote Background.exe" with the bundled Node runtime).
//   CueNote.exe            Sets up and starts CueNote: installs it on this PC (%LOCALAPPDATA%\CueNote\program, so the
//                          unzipped folder can be deleted), starts the server in the background, has it start again
//                          when Windows starts, and opens Chrome in its own CueNote profile with the extension loaded.
//                          Closing that window does NOT stop CueNote: it keeps running for any Chrome on this PC.
//                          The first time, the user's own Chrome opens a one-time page to add CueNote there too.
//   CueNote.exe --stop     Stops the server and its start with Windows ("Stop CueNote" shortcut) until CueNote is
//                          opened again.
//   --server               Only makes sure the server runs (CueNote Background.exe, at Windows sign-in). No window.
//   --check                Headless self-test (scripts/verify-testkit.mjs): no shortcuts, no own-Chrome page, and
//                          start-with-Windows only under the test registry key CUENOTE_RUN_KEY.
// The Gemini key is saved per user in %LOCALAPPDATA%\CueNote\settings.env (asked once; gemini-key.txt next to
// CueNote.exe wins). Without a key CueNote still works for own notes, screenshots and exports.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = dirname(fileURLToPath(import.meta.url));
const SELF = dirname(APP);                     // the folder holding CueNote.exe: the unzipped kit or the installed copy
const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const MODE = args.includes('--stop') ? 'stop' : args.includes('--server') ? 'server' : 'open';
const PORT = 4173;
const SERVER = `http://127.0.0.1:${PORT}`;
const VERSION = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')).version;
const DATA = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'CueNote');
const INSTALL = join(DATA, 'program');
const RUN_KEY = process.env.CUENOTE_RUN_KEY ?? (CHECK ? null : 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
mkdirSync(DATA, { recursive: true });
const say = (m) => { if (MODE !== 'server') console.log(`  ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

if (MODE !== 'server') console.log(`\n  CueNote ${VERSION}\n  ${'-'.repeat(8 + VERSION.length)}`);

// ---- Server control ---------------------------------------------------------------------------
const health = () => fetch(`${SERVER}/api/health`).then((r) => r.json()).catch(() => null);
const tokenFile = join(DATA, 'server.token');

/** Stops the CueNote server on this PC (if one runs). False if one runs that cannot be stopped this way (an older CueNote). */
async function stopServer() {
  if (!(await health())?.ok) return true;
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '';
  await fetch(`${SERVER}/api/shutdown`, { method: 'POST', headers: { 'x-cuenote-token': token } }).catch(() => null);
  for (let i = 0; i < 50 && (await health())?.ok; i++) await sleep(100);
  return !(await health())?.ok;
}

/** Starts the installed server in the background (no window); it keeps running when this launcher ends. */
async function startServer(key) {
  const token = randomBytes(24).toString('hex');
  writeFileSync(tokenFile, token);
  const log = openSync(join(DATA, 'server.log'), 'a');
  const child = spawn(join(INSTALL, 'runtime', 'node.exe'), [join(INSTALL, 'app', 'server.mjs')], {
    cwd: join(INSTALL, 'app'),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      PORT: String(PORT),
      // AI notes on YouTube, Google Meet and the Demo Moodle portal (lessons with an embedded YouTube video).
      ALLOWED_SITES: 'youtube.com,meet.google.com,lms.example.test',
      CUENOTE_SHUTDOWN_TOKEN: token,
      CUENOTE_EXTENSION_DIR: join(INSTALL, 'app', 'extension'),
      ...(key ? { GEMINI_API_KEY: key, AI_PROVIDER: 'gemini' } : { AI_PROVIDER: 'none' }),
    },
  });
  child.unref();
  for (let i = 0; i < 100 && !(await health())?.ok; i++) await sleep(100);
  return !!(await health())?.ok;
}

function setStartWithWindows(on) {
  if (!RUN_KEY || process.platform !== 'win32') return false;
  const cmd = on
    ? ['add', RUN_KEY, '/v', 'CueNote', '/t', 'REG_SZ', '/d', `"${join(INSTALL, 'CueNote Background.exe')}"`, '/f']
    : ['delete', RUN_KEY, '/v', 'CueNote', '/f'];
  return spawnSync('reg', cmd, { stdio: 'ignore' }).status === 0;
}

// ---- Gemini key ---------------------------------------------------------------------------------
const settingsFile = join(DATA, 'settings.env');
// Keys come in more than one format: accept any 20+ characters without spaces.
const readKey = (file) => (existsSync(file) ? /^(?:GEMINI_API_KEY=)?\s*(\S{20,})\s*$/m.exec(readFileSync(file, 'utf8'))?.[1] ?? null : null);

// ---- Stop CueNote -------------------------------------------------------------------------------
if (MODE === 'stop') {
  const stopped = await stopServer();
  setStartWithWindows(false);
  say(stopped ? 'CueNote is stopped. It starts again when you open CueNote.' : 'An older CueNote is running: close its window to stop it.');
  process.exit(stopped ? 0 : 1);
}

// ---- Background start (Windows sign-in) -----------------------------------------------------------
if (MODE === 'server') {
  const running = await health();
  if (running?.ok && running.version === VERSION) process.exit(0);
  if (running?.ok && !(await stopServer())) process.exit(1);
  process.exit((await startServer(readKey(settingsFile))) ? 0 : 1);
}

// ---- Open CueNote ---------------------------------------------------------------------------------
let key = readKey(settingsFile);
let keyChanged = false;
const kitKey = readKey(join(SELF, 'gemini-key.txt'));
if (kitKey && kitKey !== key) {
  key = kitKey;
  keyChanged = true;
  writeFileSync(settingsFile, `GEMINI_API_KEY=${key}\n`);
  say('Using the Gemini key from gemini-key.txt (saved for next time).');
}
if (!key && !CHECK) {
  say('AI notes need a Gemini API key (free from https://aistudio.google.com/apikey).');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('  Paste your key and press Enter (or just press Enter to continue without AI notes): ')).trim();
  rl.close();
  if (/^\S{20,}$/.test(answer)) {
    key = answer;
    keyChanged = true;
    writeFileSync(settingsFile, `GEMINI_API_KEY=${key}\n`);
    say('Key saved for next time.');
  } else {
    say('Continuing without AI notes: your own notes, screenshots and exports still work.');
  }
}

// Install (or update) CueNote in its own folder on this PC, so it keeps working when the unzipped folder is gone.
const installedVersion = existsSync(join(INSTALL, 'version.txt')) ? readFileSync(join(INSTALL, 'version.txt'), 'utf8').trim() : null;
const running = await health();
if (!samePath(SELF, INSTALL) && (installedVersion !== VERSION || !existsSync(join(INSTALL, 'app', 'server.mjs')))) {
  if (running?.ok && !(await stopServer())) {
    say('An older CueNote is still running. Close its window, then open CueNote again.');
    process.exit(1);
  }
  rmSync(join(INSTALL, 'app'), { recursive: true, force: true });
  mkdirSync(INSTALL, { recursive: true });
  for (const item of ['CueNote.exe', 'CueNote Background.exe', 'READ ME FIRST.html', 'runtime', 'app']) {
    if (existsSync(join(SELF, item))) cpSync(join(SELF, item), join(INSTALL, item), { recursive: true });
  }
  writeFileSync(join(INSTALL, 'version.txt'), `${VERSION}\n`);
  say(`${installedVersion ? `Updated CueNote from ${installedVersion} to ${VERSION}` : 'Installed CueNote'} in ${INSTALL}`);
}

// The server: keep one that runs this version (unless the key changed), else (re)start it.
const now = await health();
if (now?.ok && now.version === VERSION && !keyChanged) {
  say('CueNote is already running on this PC: using it.');
} else {
  if (now?.ok && !(await stopServer())) {
    say('An older CueNote is still running. Close its window, then open CueNote again.');
    process.exit(1);
  }
  if (!(await startServer(key))) { say(`The CueNote server did not start (see ${join(DATA, 'server.log')}).`); process.exit(1); }
  say(`CueNote is running in the background at ${SERVER}${key ? '' : ' (AI notes off: no key)'}.`);
}
if (setStartWithWindows(true)) say('It starts by itself when Windows starts. To turn it off, use the "Stop CueNote" shortcut.');

// Desktop shortcuts to the installed copy: open CueNote, and stop it.
if (!CHECK && process.platform === 'win32') {
  const marker = join(DATA, 'shortcuts-version');
  if (!existsSync(marker) || readFileSync(marker, 'utf8').trim() !== VERSION) {
    const q = (p) => p.replace(/'/g, "''");
    const exe = join(INSTALL, 'CueNote.exe');
    const link = (name, argsText) => `$s = $sh.CreateShortcut((Join-Path $d '${name}.lnk')); $s.TargetPath = '${q(exe)}'; $s.Arguments = '${argsText}';`
      + ` $s.WorkingDirectory = '${q(INSTALL)}'; $s.IconLocation = '${q(exe)},0'; $s.Save();`;
    const ps = `$d = [Environment]::GetFolderPath('Desktop'); $sh = New-Object -ComObject WScript.Shell; ${link('CueNote', '')} ${link('Stop CueNote', '--stop')}`;
    if (spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' }).status === 0) {
      writeFileSync(marker, VERSION);
      say('Desktop shortcuts: "CueNote" and "Stop CueNote".');
    }
  }
}

// ---- Chrome (or Edge) -------------------------------------------------------------------------------
const pf = process.env.ProgramFiles ?? 'C:/Program Files';
const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)';
const browser = [
  join(pf, 'Google/Chrome/Application/chrome.exe'),
  join(pf86, 'Google/Chrome/Application/chrome.exe'),
  join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
  join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
  join(pf, 'Microsoft/Edge/Application/msedge.exe'),
].find((p) => existsSync(p));
if (!browser) { say('Google Chrome (or Microsoft Edge) was not found on this PC.'); process.exit(1); }
const extensionDir = join(INSTALL, 'app', 'extension');

// The first time: the user's own Chrome opens the one-time page that adds CueNote there too.
const setupMarker = join(DATA, 'own-chrome-setup-shown');
if (!CHECK && !existsSync(setupMarker)) {
  spawn(browser, [`${SERVER}/setup`], { detached: true, stdio: 'ignore' }).unref();
  writeFileSync(setupMarker, VERSION);
  say('Your own Chrome shows a one-time page to add CueNote there too (any time later: open http://127.0.0.1:4173/setup).');
}

// CueNote's own window: Chrome in its own CueNote profile with the extension loaded over the DevTools pipe.
const guide = pathToFileURL(join(INSTALL, 'READ ME FIRST.html')).href;
const chrome = spawn(browser, [
  `--user-data-dir=${join(DATA, CHECK ? 'chrome-check' : 'chrome-profile')}`,
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--no-first-run', '--no-default-browser-check',
  // Loading the extension over the DevTools pipe would otherwise make every site see an automated browser
  // (navigator.webdriver), and YouTube can then refuse to play. This window is used by hand like any other.
  '--disable-blink-features=AutomationControlled',
  ...(CHECK ? ['--headless=new'] : []),
  CHECK ? 'about:blank' : guide,
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

// Chrome DevTools Protocol over the pipe (messages end with \0): load the extension, then keep the pipe open.
let nextId = 1;
const pending = new Map();
let buf = '';
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((resolveCall, reject) => {
  const id = nextId++;
  pending.set(id, { resolve: resolveCall, reject });
  chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
});

let extensionId;
try {
  ({ id: extensionId } = await cdp('Extensions.loadUnpacked', { path: extensionDir }));
} catch (err) {
  say(`Chrome would not load the extension (${err.message}).`);
  say('Your PC may block developer extensions by company policy; ask IT, or use the hosted version later.');
  chrome.kill();
  process.exit(1);
}
say(`CueNote window open (extension ${extensionId}).`);

if (CHECK) {
  // Open the panel page and confirm it reaches the server; the server keeps running afterwards.
  const { targetId } = await cdp('Target.createTarget', { url: `chrome-extension://${extensionId}/sidepanel.html` });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  let report = null;
  for (let i = 0; i < 60 && !report?.ready; i++) {
    await sleep(250);
    report = (await cdp('Runtime.evaluate', { returnByValue: true, expression:
      `({ ready: document.body.dataset.ready === 'true', provider: document.getElementById('ai-provider')?.textContent, server: document.getElementById('server-origin')?.textContent })` }, sessionId)).result.value;
  }
  const status = await fetch(`${SERVER}/api/ai/status`).then((r) => r.json()).catch(() => ({}));
  console.log(`CHECK ${report?.ready && !/unreachable/i.test(report.provider) ? 'OK' : 'FAILED'} ${JSON.stringify({ extensionId, ...report, allowedSites: status.allowedSites, extensionDir, install: INSTALL })}`);
  await cdp('Browser.close').catch(() => {});
  process.exit(report?.ready ? 0 : 1);
}

say('');
say('Pin CueNote in Chrome: puzzle-piece icon > pin CueNote, then click its icon on a video.');
say('CueNote keeps running after you close this Chrome window. To stop it: "Stop CueNote" on the desktop.');
// This console closes with the CueNote window; the server carries on.
chrome.on('exit', () => process.exit(0));
