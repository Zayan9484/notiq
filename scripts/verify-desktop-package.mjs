// Checks the packaged NOTIQ desktop app (Synora in 0.10.x, CueNote Desktop before) the way a colleague gets it, with NO external requests: unzips
// dist/packages/NOTIQ-Desktop-<version>.zip, puts a test key next to NOTIQ.exe and double-clicks it (runs it), with
// the install folder, shortcut folders, data folder and start-with-Windows registry key all redirected to test places.
// It must install itself, save the key per user (not copy it), add the shortcuts, register its start with Windows,
// relaunch from the installed copy and come up with AI notes ready (local test double). Cleans up after itself.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGemini } from '../lib/testing/fakes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const zip = join(root, 'dist', 'packages', `NOTIQ-Desktop-${version}.zip`);
const PORT = 4197;
const DEBUG_PORT = 9340;
const RUN_KEY = 'HKCU\\Software\\CueNoteTest\\Run';
const UNINSTALL_KEY = 'HKCU\\Software\\CueNoteTest\\Uninstall\\NOTIQ';
const regValue = (key, name) => new RegExp(`${name}\\s+REG_\\w+\\s+(.*)`).exec(spawnSync('reg', ['query', key, '/v', name], { encoding: 'utf8' }).stdout ?? '')?.[1]?.trim() ?? null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

if (!existsSync(zip)) execFileSync(process.execPath, [join(root, 'scripts', 'package-desktop.mjs')], { stdio: 'inherit' });
const run = join(root, 'tmp', 'desktop-pkg-run');
rmSync(run, { recursive: true, force: true });
mkdirSync(run, { recursive: true });
execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${zip}' -DestinationPath '${run}'`]);
const unzipped = join(run, 'NOTIQ');
check('the zip holds NOTIQ.exe, the guide and the app, with only English Chromium menus and no key or secrets',
  ['NOTIQ.exe', 'READ ME FIRST.html', join('resources', 'app', 'desktop', 'main.mjs'), join('resources', 'app', 'server.mjs')].every((f) => existsSync(join(unzipped, f)))
  && readdirSync(join(unzipped, 'locales')).join() === 'en-US.pak' && !existsSync(join(unzipped, 'gemini-key.txt'))
  && !existsSync(join(unzipped, 'resources', 'app', 'lib', 'testing')) && !existsSync(join(unzipped, 'resources', 'app', 'desktop', 'ui', 'test-source.html')));

// The guide in the zip: NOTIQ's logo (not Synora's violet one, still there until 0.14.0), activity insights, uninstalling.
const guide = readFileSync(join(unzipped, 'READ ME FIRST.html'), 'utf8');
check('READ ME FIRST shows the NOTIQ logo and covers activity insights, Activity Recorder being replaced and uninstalling',
  /rotate\(180 399\.75 399\.75\)/.test(guide) && !/#8E55F2|#6A4FE0|#22C8EE/i.test(guide) && /Activity insights/.test(guide) && /Never recorded/.test(guide) && /Activity Recorder/.test(guide) && /Uninstall/.test(guide));

// The icon Windows shows for NOTIQ.exe (shortcuts, Start menu, taskbar) is the NOTIQ app icon, not Electron's.
const iconDiff = Number(spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.Drawing;
  $a = [System.Drawing.Icon]::ExtractAssociatedIcon('${join(unzipped, 'NOTIQ.exe')}').ToBitmap();
  $b = New-Object System.Drawing.Bitmap('${join(root, 'desktop', 'ui', 'icons', 'app-32.png')}');
  $sum = 0; for ($x = 0; $x -lt 32; $x++) { for ($y = 0; $y -lt 32; $y++) { $p = $a.GetPixel($x, $y); $q = $b.GetPixel($x, $y);
    $sum += [Math]::Abs($p.R - $q.R) + [Math]::Abs($p.G - $q.G) + [Math]::Abs($p.B - $q.B) + [Math]::Abs($p.A - $q.A) } }; [Math]::Round($sum / (32 * 32 * 4), 2)`], { encoding: 'utf8' }).stdout.trim());
check('NOTIQ.exe carries the NOTIQ app icon', Number.isFinite(iconDiff) && iconDiff < 8, `mean pixel difference ${iconDiff} (0-255)`);
// Its properties (Details tab): NOTIQ's names and version, not Electron's ("Copyright (C) 2015 GitHub, Inc." before 0.14.0).
const props = JSON.parse(spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `(Get-Item '${join(unzipped, 'NOTIQ.exe')}').VersionInfo | Select-Object ProductName, CompanyName, FileDescription, FileVersion, ProductVersion, LegalCopyright | ConvertTo-Json`], { encoding: 'utf8' }).stdout || '{}');
check('NOTIQ.exe\'s properties name NOTIQ, this version and a NOTIQ copyright (not Electron\'s or GitHub\'s)',
  props.ProductName === 'NOTIQ' && props.CompanyName === 'NOTIQ' && props.FileDescription === 'NOTIQ' && props.ProductVersion === version && props.FileVersion.startsWith(version)
  && /NOTIQ/.test(props.LegalCopyright) && !/GitHub|Electron/i.test(JSON.stringify(props)), JSON.stringify(props));

const install = join(run, 'Programs', 'NOTIQ');
const shortcuts = [join(run, 'Desktop'), join(run, 'StartMenu')];
// A stand-in for %APPDATA% with Synora's data folder ("CueNote Desktop"): its settings and a saved recording must move
// to NOTIQ's folder when NOTIQ is installed (the person's real %APPDATA% is never touched).
const appdata = join(run, 'appdata');
const oldData = join(appdata, 'CueNote Desktop');
const data = join(appdata, 'NOTIQ');
mkdirSync(join(oldData, 'recordings', 'rec-from-synora', 'images'), { recursive: true });
writeFileSync(join(oldData, 'settings.json'), JSON.stringify({ language: 'English', detail: 'concise', batchSec: 120, theme: 'light', yourName: 'Tester' }));
writeFileSync(join(oldData, 'recordings', 'rec-from-synora', 'notes.json'), JSON.stringify({ title: 'Saved in Synora', kind: 'meeting', createdAt: '2026-11-10T09:00:00.000Z', sections: [] }));
// The PC sound recorder is in the package and starts (header line only; stopped at once, nothing kept).
const recorder = join(unzipped, 'resources', 'app', 'desktop', 'bin', 'NotiqAudio.exe');
const recorderHeader = existsSync(recorder) ? await new Promise((resolveHeader) => {
  const p = spawn(recorder, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let text = '';
  p.stdout.on('data', (d) => { text += d.toString('latin1'); if (text.includes('\n')) { p.stdin.end(); resolveHeader(text.split('\n')[0]); } });
  setTimeout(() => { p.kill(); resolveHeader(text.split('\n')[0] || 'no header'); }, 5000);
}) : 'missing';
check('the package carries NOTIQ\'s own PC sound recorder, NotiqAudio.exe (no screen recording needed for sound), and it starts',
  recorderHeader === 'CUENOTE-AUDIO 48000' && !existsSync(join(unzipped, 'resources', 'app', 'desktop', 'native')), recorderHeader);

// Activity insights: the probe is in the package and starts (--check: nothing is looked at); the module comes without
// its C# source, tests or any records.
const probe = join(unzipped, 'resources', 'app', 'desktop', 'bin', 'NotiqProbe.exe');
const probeCheck = existsSync(probe) ? spawnSync(probe, ['--check'], { encoding: 'utf8', windowsHide: true, timeout: 20000 }) : null;
const appDir = join(unzipped, 'resources', 'app');
check('the package carries activity insights: NotiqProbe.exe starts, and the module comes without source, tests or records',
  probeCheck?.status === 0 && /"ok":\s*true/.test(probeCheck.stdout) && existsSync(join(appDir, 'activity', 'controller.mjs')) && existsSync(join(appDir, 'activity', 'service', 'main.mjs'))
  && existsSync(join(appDir, 'activity', 'rules', 'categories.json')) && !existsSync(join(appDir, 'activity', 'rules', 'apps.json')) && !['native', 'scripts', 'tmp'].some((d) => existsSync(join(appDir, 'activity', d))), probeCheck ? `${probeCheck.status} ${probeCheck.stdout}` : 'missing');

// The company tool (0.15.0) works from the unzipped package, without installing NOTIQ: a key pair, unattended.
const toolKeys = join(run, 'company-keys');
const toolRun = spawnSync(join(unzipped, 'NOTIQ.exe'), ['--company-keygen', '--out', toolKeys, '--passphrase-env', 'NOTIQ_TEST_PASSPHRASE', '--result', join(run, 'keygen.json')],
  { env: { ...process.env, CUENOTE_DESKTOP_TEST: '1', NOTIQ_TEST_PASSPHRASE: 'a made-up test passphrase', CUENOTE_DESKTOP_INSTALL_DIR: join(run, 'Programs', 'NOTIQ') }, windowsHide: true, timeout: 60000 });
const keygen = existsSync(join(run, 'keygen.json')) ? JSON.parse(readFileSync(join(run, 'keygen.json'), 'utf8')) : {};
check('the packaged NOTIQ.exe is also the company tool: --company-keygen makes the key files and installs nothing',
  toolRun.status === 0 && keygen.ok && /^[0-9a-f]{16}$/.test(keygen.keyId) && ['notiq-company-private-key.pem', 'notiq-company-public-key.txt', 'NOTIQ-company-policy.reg'].every((x) => existsSync(join(toolKeys, x)))
  && !existsSync(join(run, 'Programs', 'NOTIQ')) && existsSync(join(appDir, 'desktop', 'ui', 'company.html')) && existsSync(join(appDir, 'activity', 'crypto.mjs')), JSON.stringify({ status: toolRun.status, keygen }));

// The standalone Activity Recorder (0.4.2, the last one), installed in test places (test mode: no window, made-up readings).
// Installing NOTIQ must uninstall it (its program folder, shortcuts and registry entries) and move its records here.
const local = join(run, 'localappdata');
const recZip = join(root, 'dist', 'packages', 'Activity-Recorder-0.4.2.zip');
const RECORDER_KEY = 'HKCU\\Software\\ActivityRecorderTest';
const rec = { install: join(local, 'Programs', 'Activity Recorder'), data: join(local, 'Activity Recorder'), shortcuts: join(run, 'rec-shortcuts') };
const recEnv = { RECORDER_TEST: '1', RECORDER_FAKE: '1', RECORDER_DATA: rec.data, RECORDER_BROWSER_ROOTS: '[]', RECORDER_SECURITY: 'off',
  RECORDER_INSTALL_DIR: rec.install, RECORDER_SHORTCUT_DIRS: rec.shortcuts, RECORDER_RUN_KEY: 'Software\\ActivityRecorderTest\\Run',
  RECORDER_UNINSTALL_KEY: 'Software\\ActivityRecorderTest\\Uninstall\\ActivityRecorder', RECORDER_NODE: '', RECORDER_ROOT: '',
  CUENOTE_RECORDER_INSTALL_DIR: rec.install, CUENOTE_RECORDER_DATA: rec.data };
let recInstalled = false;
if (existsSync(recZip)) {
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${recZip}' -DestinationPath '${join(run, 'rec-unzipped')}'`]);
  mkdirSync(join(rec.data, 'data'), { recursive: true });
  mkdirSync(join(rec.data, 'reports'), { recursive: true });
  writeFileSync(join(rec.data, 'data', '2026-11-11.jsonl'), `${JSON.stringify({ k: 'web', t: '2026-11-11T12:20:35.000Z', domain: 'www.w3schools.com', browser: 'edge', profile: 'Default', how: 'link' })}\n`);
  writeFileSync(join(rec.data, 'reports', 'Activity-Recorder-2026-11-11-TEST-PC.pdf'), '%PDF-1.4 old');
  const r = spawnSync(join(run, 'rec-unzipped', 'Activity Recorder', 'ActivityRecorder.exe'), ['--install'], { env: { ...process.env, ...recEnv }, windowsHide: true, timeout: 60000 });
  recInstalled = r.status === 0 && existsSync(join(rec.install, 'ActivityRecorder.exe'));
}
check('(set-up) the standalone Activity Recorder 0.4.2 is installed in test places', recInstalled, existsSync(recZip) ? '' : 'dist/packages/Activity-Recorder-0.4.2.zip is missing');

// The colleague kit with the owner's key: gemini-key.txt next to NOTIQ.exe.
writeFileSync(join(unzipped, 'gemini-key.txt'), 'local-test-key-not-a-real-credential\n');
const gemini = await startFakeGemini();
const env = { ...process.env, CUENOTE_DESKTOP_TEST: '1', CUENOTE_DESKTOP_INSTALL_DIR: install, CUENOTE_DESKTOP_SHORTCUT_DIRS: shortcuts.join(';'),
  CUENOTE_RUN_KEY: RUN_KEY, CUENOTE_UNINSTALL_KEY: UNINSTALL_KEY, CUENOTE_DESKTOP_APPDATA: appdata, CUENOTE_DESKTOP_LOCALAPPDATA: local, CUENOTE_DESKTOP_PORT: String(PORT), GEMINI_API_BASE: gemini.base, ...recEnv };
delete env.NOTIQ_ACTIVITY_DATA;
delete env.CUENOTE_DESKTOP_DATA;
delete env.GEMINI_API_KEY;
const health = () => fetch(`http://127.0.0.1:${PORT}/api/health`).then((r) => r.json()).catch(() => null);
const runKeyValue = () => /NOTIQ\s+REG_SZ\s+(.*)/.exec(spawnSync('reg', ['query', RUN_KEY, '/v', 'NOTIQ'], { encoding: 'utf8' }).stdout ?? '')?.[1]?.trim() ?? null;

try {
  const first = spawn(join(unzipped, 'NOTIQ.exe'), [`--remote-debugging-port=${DEBUG_PORT}`], { env, stdio: 'ignore' });
  const firstExit = await new Promise((res) => { first.on('exit', (code) => res(code)); setTimeout(() => res('still running'), 60000); });
  for (let i = 0; i < 120 && !(await health())?.ok; i++) await sleep(500);
  const h = await health();
  check('double-clicking NOTIQ.exe installs it and hands over to the installed copy (which starts the app)', firstExit === 0 && h?.ok && h.version === version, JSON.stringify({ firstExit, h }));
  check('installed in its own folder (the unzipped one can be deleted), without the key file',
    existsSync(join(install, 'NOTIQ.exe')) && existsSync(join(install, 'resources', 'app', 'server.mjs')) && readFileSync(join(install, 'version.txt'), 'utf8').trim() === version
    && !existsSync(join(install, 'gemini-key.txt')));
  const settings = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8'));
  const status = await fetch(`http://127.0.0.1:${PORT}/api/ai/status`).then((r) => r.json()).catch(() => ({}));
  check('the key from gemini-key.txt is saved for this user and AI notes are ready', settings.key === 'local-test-key-not-a-real-credential' && status.ready === true, status.label ?? '');
  check('Synora\'s saved notes and settings moved to NOTIQ\'s folder (notes moved, not copied; the old folder says where they went)',
    existsSync(join(data, 'recordings', 'rec-from-synora', 'notes.json')) && !existsSync(join(oldData, 'recordings')) && settings.theme === 'light' && settings.yourName === 'Tester'
    && /moved the saved notes and settings/.test(existsSync(join(oldData, 'MOVED TO NOTIQ.txt')) ? readFileSync(join(oldData, 'MOVED TO NOTIQ.txt'), 'utf8') : ''),
    JSON.stringify({ moved: existsSync(join(data, 'recordings', 'rec-from-synora')), stillOld: existsSync(join(oldData, 'recordings')), theme: settings.theme }));
  const act = join(local, 'NOTIQ', 'activity');
  check('Activity Recorder was uninstalled (program folder, shortcuts, start-with-Windows and Settings › Apps entries) and its records and reports moved to NOTIQ',
    !existsSync(rec.install) && !existsSync(join(rec.shortcuts, 'Activity Recorder.lnk')) && spawnSync('reg', ['query', `${RECORDER_KEY}\\Run`, '/v', 'Activity Recorder'], { stdio: 'ignore' }).status !== 0
    && spawnSync('reg', ['query', `${RECORDER_KEY}\\Uninstall\\ActivityRecorder`], { stdio: 'ignore' }).status !== 0
    && !existsSync(rec.data) && existsSync(join(act, 'data', '2026-11-11.jsonl')) && existsSync(join(act, 'reports', 'Activity-Recorder-2026-11-11-TEST-PC.pdf')),
    JSON.stringify({ install: existsSync(rec.install), data: existsSync(rec.data), moved: existsSync(join(act, 'data')) }));
  check('"NOTIQ" shortcuts on the Desktop and in the Start menu', shortcuts.every((d) => existsSync(join(d, 'NOTIQ.lnk'))));
  check('it starts with Windows (in the background: tray icon and floating button only)', runKeyValue() === `"${join(install, 'NOTIQ.exe')}" --background`, runKeyValue() ?? 'not set');
  check('it is listed in Settings › Apps (NOTIQ, this version, its icon, an uninstall command)',
    regValue(UNINSTALL_KEY, 'DisplayName') === 'NOTIQ' && regValue(UNINSTALL_KEY, 'DisplayVersion') === version && regValue(UNINSTALL_KEY, 'Publisher') === 'NOTIQ'
    && regValue(UNINSTALL_KEY, 'UninstallString') === `"${join(install, 'NOTIQ.exe')}" --uninstall` && regValue(UNINSTALL_KEY, 'QuietUninstallString') === `"${join(install, 'NOTIQ.exe')}" --uninstall --keep-data`
    && regValue(UNINSTALL_KEY, 'DisplayIcon') === `${join(install, 'NOTIQ.exe')},0`, regValue(UNINSTALL_KEY, 'UninstallString') ?? 'not listed');

  // The running copy is the installed one, and its windows are there.
  const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json()).catch(() => []);
  const urls = list.filter((t) => t.type === 'page').map((t) => t.url.replace(`http://127.0.0.1:${PORT}`, ''));
  const processes = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Process NOTIQ -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -ExpandProperty Path | Sort-Object -Unique) -join ';'`], { encoding: 'utf8' }).stdout.trim();
  check('the app runs from the installed copy, with its notes window and floating button',
    // (A CueNote of the person's own, installed elsewhere on this PC, is left out of this check.)
    urls.includes('/desktop/notes.html') && urls.includes('/desktop/bubble.html')
    && processes.split(';').filter((p) => p.toLowerCase().startsWith(run.toLowerCase())).every((p) => p.toLowerCase() === join(install, 'NOTIQ.exe').toLowerCase())
    && processes.toLowerCase().includes(join(install, 'NOTIQ.exe').toLowerCase()), urls.join(', '));

  // Opening it again (Desktop shortcut) while it runs only brings it forward: one CueNote at a time.
  const again = spawn(join(install, 'NOTIQ.exe'), [], { env, stdio: 'ignore' });
  const againExit = await new Promise((res) => { again.on('exit', (code) => res(code)); setTimeout(() => res('still running'), 20000); });
  check('opening NOTIQ again while it runs does not start a second one', againExit === 0 && (await health())?.ok, String(againExit));

  // Quit from the app.
  const ws = new WebSocket(list.find((t) => t.url.includes('/desktop/bubble.html')).webSocketDebuggerUrl);
  await new Promise((res) => { ws.onopen = res; });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'window.cuenote.testQuit()', awaitPromise: true } }));
  for (let i = 0; i < 40 && (await health()); i++) await sleep(250);
  check('Quit NOTIQ stops it', !(await health()));

  // ---- Uninstalling (0.14.0): keeping the data, then (after installing again) deleting it while NOTIQ runs ----
  const gone = async (paths, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end && paths.some((p) => existsSync(p))) await sleep(500); return paths.every((p) => !existsSync(p)); };
  const runExe = (exe, args, limit = 150000) => new Promise((res) => { const c = spawn(exe, args, { env, stdio: 'ignore' }); const t = setTimeout(() => { c.kill(); res('timeout'); }, limit); c.on('exit', (code) => { clearTimeout(t); res(code); }); });
  const keepExit = await runExe(join(install, 'NOTIQ.exe'), ['--uninstall', '--keep-data']);
  const keepGone = await gone([install]);
  check('uninstall, keeping the data: the program folder, shortcuts, start-with-Windows and Settings › Apps entries are removed; notes, settings and activity records stay',
    keepExit === 0 && keepGone && shortcuts.every((d) => !existsSync(join(d, 'NOTIQ.lnk'))) && runKeyValue() === null && regValue(UNINSTALL_KEY, 'DisplayName') === null
    && existsSync(join(data, 'recordings', 'rec-from-synora', 'notes.json')) && existsSync(join(data, 'settings.json')) && existsSync(join(act, 'data', '2026-11-11.jsonl')),
    JSON.stringify({ keepExit, installLeft: existsSync(install), run: runKeyValue(), listed: regValue(UNINSTALL_KEY, 'DisplayName') }));

  // Installed again from the unzipped folder, it finds the kept notes and runs; uninstalling now must close it first.
  const again2 = spawn(join(unzipped, 'NOTIQ.exe'), [], { env, stdio: 'ignore' });
  await new Promise((res) => { again2.on('exit', res); setTimeout(res, 60000); });
  for (let i = 0; i < 120 && !(await health())?.ok; i++) await sleep(500);
  const reinstalled = (await health())?.ok === true && existsSync(join(install, 'NOTIQ.exe')) && regValue(UNINSTALL_KEY, 'DisplayName') === 'NOTIQ';
  const deleteExit = await runExe(join(install, 'NOTIQ.exe'), ['--uninstall', '--delete-data']);
  for (let i = 0; i < 40 && (await health()); i++) await sleep(250);
  const deleteGone = await gone([install, data, join(local, 'NOTIQ')]);
  check('installed again, then uninstalled while running, deleting the data: NOTIQ is closed first, then the program, notes, settings and activity records are removed (the old Synora folder is left alone)',
    reinstalled && deleteExit === 0 && !(await health()) && deleteGone && runKeyValue() === null && regValue(UNINSTALL_KEY, 'DisplayName') === null && existsSync(join(oldData, 'MOVED TO NOTIQ.txt')),
    JSON.stringify({ reinstalled, deleteExit, running: !!(await health()), left: [install, data, join(local, 'NOTIQ')].filter((p) => existsSync(p)) }));
} finally {
  spawnSync('powershell', ['-NoProfile', '-Command', `Get-Process NOTIQ -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${run.replace(/'/g, "''")}*' } | Stop-Process -Force`], { stdio: 'ignore' });
  spawnSync('reg', ['delete', 'HKCU\\Software\\CueNoteTest', '/f'], { stdio: 'ignore' });
  spawnSync('reg', ['delete', RECORDER_KEY, '/f'], { stdio: 'ignore' });
  spawnSync('powershell', ['-NoProfile', '-Command', `Get-Process ActivityRecorder, node, NotiqProbe -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '${run.replace(/'/g, "''")}*' } | Stop-Process -Force`], { stdio: 'ignore' });
  gemini.close();
}
check('the test left nothing running and removed its registry keys', !(await health()) && ['HKCU\\Software\\CueNoteTest', RECORDER_KEY].every((k) => spawnSync('reg', ['query', k], { stdio: 'ignore' }).status !== 0));
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} desktop package checks passed (unzipped package, test install folder and registry key, test double).`);
process.exit(failed ? 1 : 0);
