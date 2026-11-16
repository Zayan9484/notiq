// Checks the colleague test kit the way a colleague would get it, with NO external requests: unzips the kit into a
// fresh folder and runs it with its own Node, in a temporary %LOCALAPPDATA% (the real one is not touched).
// It must install itself, keep the server running after its Chrome window closes, register its start with Windows
// (under a TEST registry key, removed afterwards), serve the one-time setup page for the user's own Chrome,
// start again windowless (CueNote Background.exe), and stop with --stop. AI goes to the local test double;
// the user's own Chrome is never opened.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGemini } from '../lib/testing/fakes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const zip = join(root, 'dist', 'packages', `CueNote-TestKit-${version}.zip`);
const RUN_KEY = 'HKCU\\Software\\CueNoteTest\\Run';
const SERVER = 'http://127.0.0.1:4173';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const health = () => fetch(`${SERVER}/api/health`).then((r) => r.json()).catch(() => null);
const runKeyValue = () => /CueNote\s+REG_SZ\s+(.*)/.exec(spawnSync('reg', ['query', RUN_KEY, '/v', 'CueNote'], { encoding: 'utf8' }).stdout ?? '')?.[1]?.trim() ?? null;

if (!existsSync(zip)) execFileSync(process.execPath, [join(root, 'scripts', 'package-testkit.mjs')], { stdio: 'inherit' });
if (await health()) {
  console.log('Port 4173 is in use (a CueNote server is running): stop it and run this check again.');
  process.exit(1);
}

const run = join(root, 'tmp', 'testkit-run');
rmSync(run, { recursive: true, force: true });
mkdirSync(run, { recursive: true });
execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${zip}' -DestinationPath '${run}'`]);
const kit = join(run, 'CueNote-TestKit');
const files = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : files.push(relative(kit, p)); } };
walk(kit);
check('the kit holds CueNote.exe, CueNote Background.exe, the guide, its own Node runtime, server and extension; no key, .env or secrets',
  ['CueNote.exe', 'CueNote Background.exe', join('app', 'Start CueNote.cmd'), 'READ ME FIRST.html', join('runtime', 'node.exe'), join('app', 'server.mjs'), join('app', 'launcher.mjs'),
    join('app', 'app', 'setup.html'), join('app', 'extension', 'manifest.json'), join('app', 'extension', 'inject.js')].every((f) => files.includes(f))
  && !files.some((f) => /\.env|\.pem$|secrets|gemini-key/i.test(f)), `${files.length} files, ${(statSync(zip).size / 1e6).toFixed(1)} MB zipped`);
const manifest = JSON.parse(readFileSync(join(kit, 'app', 'extension', 'manifest.json'), 'utf8'));
check(`the kit's extension is version ${version}, talks to the local server and covers YouTube, Meet and the LMS`, manifest.version === version
  && manifest.host_permissions.includes('http://127.0.0.1:4173/*') && manifest.host_permissions.includes('https://meet.google.com/*') && !!manifest.key, manifest.host_permissions.join(', '));

const gemini = await startFakeGemini();
writeFileSync(join(kit, 'gemini-key.txt'), 'local-test-key-not-a-real-credential\n');
const local = join(run, 'localappdata');
mkdirSync(local, { recursive: true });
const env = { ...process.env, LOCALAPPDATA: local, GEMINI_API_BASE: gemini.base, CUENOTE_RUN_KEY: RUN_KEY };
const DATA = join(local, 'CueNote');
const INSTALL = join(DATA, 'program');
const runExe = (exe, args, cwd) => new Promise((resolveRun) => {
  const p = spawn(exe, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  p.stdout.on('data', (d) => { text += d; });
  p.stderr.on('data', (d) => { text += d; });
  const timer = setTimeout(() => p.kill(), 90000);
  p.on('exit', (code) => { clearTimeout(timer); resolveRun({ code, text }); });
});

try {
  // ---- A colleague's first run, started the way they start it: CueNote.exe ---------------------------
  const out = await runExe(join(kit, 'CueNote.exe'), ['--check'], kit);
  console.log(out.text.split('\n').map((l) => `    | ${l}`).join('\n'));
  const report = /CHECK (OK|FAILED) (\{.*\})/.exec(out.text);
  const info = report ? JSON.parse(report[2]) : {};
  const expectedId = /extension ID ([a-p]{32})/.exec(execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'),
    '--profile', 'developer', '--backend', 'http://127.0.0.1:4173', '--key-file', join(root, 'secrets', 'cuenote-testkit.pem'), '--out', 'dist/testkit-id-check'], { encoding: 'utf8' }))?.[1];
  rmSync(join(root, 'dist', 'testkit-id-check'), { recursive: true, force: true });
  check('CueNote.exe sets it up: the CueNote window loads the extension (fixed ID) and its panel reaches the server with AI ready',
    out.code === 0 && report?.[1] === 'OK' && info.extensionId === expectedId && /Google Gemini/.test(info.provider ?? '') && info.server === SERVER, JSON.stringify(info));
  check('CueNote is installed in its own folder on this PC (the unzipped kit can be deleted), without the key file',
    ['CueNote.exe', 'CueNote Background.exe', join('runtime', 'node.exe'), join('app', 'server.mjs'), join('app', 'extension', 'manifest.json')].every((f) => existsSync(join(INSTALL, f)))
    && readFileSync(join(INSTALL, 'version.txt'), 'utf8').trim() === version && !existsSync(join(INSTALL, 'gemini-key.txt'))
    && info.extensionDir === join(INSTALL, 'app', 'extension'), info.extensionDir);
  check('the Gemini key is saved per user (not in the installed folder)', /GEMINI_API_KEY=local-test-key/.test(readFileSync(join(DATA, 'settings.env'), 'utf8')));
  check('AI notes are allowed on YouTube, Google Meet and the Demo Moodle portal',
    ['youtube.com', 'meet.google.com', 'lms.example.test'].every((s) => info.allowedSites?.includes(s)), (info.allowedSites ?? []).join(', '));

  // ---- Its Chrome window is closed: CueNote keeps running ------------------------------------------------
  const after = await health();
  check('after its Chrome window closes, CueNote keeps running in the background (this version)', after?.ok && after.version === version, JSON.stringify(after));
  check('it is set to start when Windows starts (CueNote Background.exe, no window)', runKeyValue() === `"${join(INSTALL, 'CueNote Background.exe')}"`, runKeyValue() ?? 'not set');

  // ---- The one-time page for the user's own Chrome ----------------------------------------------------------
  const setupHtml = await fetch(`${SERVER}/setup`).then((r) => r.text()).catch(() => '');
  const setupInfo = await fetch(`${SERVER}/api/setup-info`).then((r) => r.json()).catch(() => ({}));
  check('the setup page for the user\'s own Chrome is served, with the installed extension folder to choose',
    /Add CueNote to this Chrome/.test(setupHtml) && setupInfo.extensionDir === join(INSTALL, 'app', 'extension') && setupInfo.version === version, setupInfo.extensionDir);
  const icon = await fetch(`${SERVER}/icons/cuenote-48.png`).then((r) => r.ok && r.headers.get('content-type')).catch(() => null);
  check('the setup page\'s icon is served', icon === 'image/png', String(icon));

  // ---- Nobody else can stop it ---------------------------------------------------------------------------------
  const noToken = await fetch(`${SERVER}/api/shutdown`, { method: 'POST' }).then((r) => r.status).catch(() => null);
  const preflight = await fetch(`${SERVER}/api/shutdown`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-cuenote-token' } })
    .then((r) => r.headers.get('access-control-allow-origin')).catch(() => 'error');
  check('only CueNote itself can stop the server (no token: refused; web pages get no CORS permission)', noToken === 403 && preflight === null && (await health())?.ok, `${noToken}, CORS ${preflight}`);

  // ---- Stop CueNote ---------------------------------------------------------------------------------------------------
  const stop = await runExe(join(INSTALL, 'CueNote.exe'), ['--stop'], INSTALL);
  await sleep(500);
  check('"Stop CueNote" stops it and its start with Windows', stop.code === 0 && !(await health()) && runKeyValue() === null && /CueNote is stopped/.test(stop.text), stop.text.trim().split('\n').at(-1));

  // ---- Windows sign-in: CueNote Background.exe starts it with no window --------------------------------------------------
  const bg = await runExe(join(INSTALL, 'CueNote Background.exe'), [], INSTALL);
  for (let i = 0; i < 50 && !(await health()); i++) await sleep(100);
  const bgHealth = await health();
  const bgStatus = await fetch(`${SERVER}/api/ai/status`).then((r) => r.json()).catch(() => ({}));
  check('CueNote Background.exe starts it again, windowless, with the saved key (as at Windows sign-in)',
    bg.code === 0 && bg.text.trim() === '' && bgHealth?.ok && bgHealth.version === version && bgStatus.ready === true, JSON.stringify({ code: bg.code, ready: bgStatus.ready }));

  // ---- Opening CueNote again from the installed copy reuses the running server -------------------------------------------
  const again = await runExe(join(INSTALL, 'CueNote.exe'), ['--check'], INSTALL);
  check('opening CueNote again (desktop shortcut) reuses the running server and works', again.code === 0 && /CHECK OK/.test(again.text) && /already running on this PC/.test(again.text)
    && (await health())?.ok);
} finally {
  await runExe(join(INSTALL, 'CueNote.exe'), ['--stop'], INSTALL).catch(() => {});
  spawnSync('reg', ['delete', 'HKCU\\Software\\CueNoteTest', '/f'], { stdio: 'ignore' });
  gemini.close();
}
check('the test left nothing running and removed its registry key', !(await health()) && spawnSync('reg', ['query', 'HKCU\\Software\\CueNoteTest'], { stdio: 'ignore' }).status !== 0);

// The .exe carries the CueNote icon (what Explorer and the desktop shortcut show).
const iconPng = join(root, 'tmp', 'verify', 'testkit-exe-icon.png');
mkdirSync(dirname(iconPng), { recursive: true });
execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing;
  [System.Drawing.Icon]::ExtractAssociatedIcon('${join(kit, 'CueNote.exe')}').ToBitmap().Save('${iconPng}')`]);
check('CueNote.exe has the CueNote icon', readFileSync(iconPng).length > 200, iconPng.replace(root, '.'));

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} test-kit checks passed (unzipped kit, its own Node, temporary LOCALAPPDATA, test registry key, test double).`);
process.exit(failed ? 1 : 0);
