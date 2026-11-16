// NOTIQ desktop app (Electron; Synora in 0.10.x and CueNote Desktop before). A tray icon and a small floating button start AI notes on
// any window or the whole screen: what the PC plays (system sound), optionally the microphone, and frames of the chosen
// window, sent in batches to the built-in CueNote server (the same one the extension uses, here on 127.0.0.1:4174).
// Works with YouTube in any browser, Teams, Google Meet, Zoom or a local video: no extension needed.
//
// First run of the unzipped app: copies itself to %LOCALAPPDATA%\Programs\NOTIQ (so the zip folder can go),
// adds Desktop and Start menu shortcuts, starts with Windows (HKCU Run) and opens from there. The earlier Synora and
// CueNote installs' shortcuts, start-with-Windows entries and folders are removed (it refuses while one is running).
// Notes are saved per recording in %APPDATA%\NOTIQ\recordings\<id>\ (notes.json and images\). Until 0.10.x they were in
// %APPDATA%\CueNote Desktop: the first start of NOTIQ moves them (and copies the settings) to the NOTIQ folder.
//
// Test mode (CUENOTE_DESKTOP_TEST=1, scripts/verify-desktop.mjs): no install, no shortcuts, start with Windows only
// under CUENOTE_RUN_KEY; only CueNote's own test window can be chosen, without its thumbnail, and the "system
// sound" is the demo lesson's audio played inside the app (so nothing on the real PC is recorded).
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, Tray } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createActivityController, NOTICE_VERSION, printHtmlToPdf, readActivityConsent } from '../activity/controller.mjs';
import { migrateActivityRecorder, activityRecorderWaiting } from '../activity/migrate.mjs';
import { parsePublicKey } from '../activity/crypto.mjs';
import { companyReports, makeKeyFiles } from '../activity/company.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const TEST = process.env.CUENOTE_DESKTOP_TEST === '1';
const TEST_WINDOWS = ['CueNote test source', 'CueNote test meeting'];   // the only windows tests may choose
const BACKGROUND = process.argv.includes('--background');
const PORT = Number(process.env.CUENOTE_DESKTOP_PORT ?? 4174);
const BASE = `http://127.0.0.1:${PORT}`;
const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

app.setName('NOTIQ');
app.setAppUserModelId('com.notiq.desktop');
// Data folder: %APPDATA%\NOTIQ. Synora and CueNote Desktop (0.8-0.10) used %APPDATA%\CueNote Desktop; on NOTIQ's first
// start their saved notes are moved here (one rename on the same disk: nothing is copied or lost; a copy only if Windows
// refuses the rename) and the settings copied, and the old folder gets a note saying where they went.
// CUENOTE_DESKTOP_DATA (tests) uses another folder and moves nothing; CUENOTE_DESKTOP_APPDATA (tests) stands in for %APPDATA%.
const APPDATA = process.env.CUENOTE_DESKTOP_APPDATA ?? app.getPath('appData');
const OLD_DATA = join(APPDATA, 'CueNote Desktop');
app.setPath('userData', process.env.CUENOTE_DESKTOP_DATA ?? join(APPDATA, 'NOTIQ'));
const DATA = app.getPath('userData');
const RECORDINGS = join(DATA, 'recordings');
/** Whether Synora's folder still holds notes or settings to move (cheap: file checks only). */
function oldDataWaiting() {
  if (process.env.CUENOTE_DESKTOP_DATA || existsSync(join(OLD_DATA, 'MOVED TO NOTIQ.txt')) || existsSync(join(DATA, 'settings.json'))) return false;
  return existsSync(join(OLD_DATA, 'settings.json')) || existsSync(join(OLD_DATA, 'recordings'));
}
function moveOldData() {
  const oldSettings = join(OLD_DATA, 'settings.json');
  const oldRecordings = join(OLD_DATA, 'recordings');
  const note = join(OLD_DATA, 'MOVED TO NOTIQ.txt');
  if (!oldDataWaiting()) return null;
  mkdirSync(DATA, { recursive: true });
  const moved = { settings: false, recordings: 0, how: 'none' };
  if (existsSync(oldSettings)) { cpSync(oldSettings, join(DATA, 'settings.json')); moved.settings = true; }
  if (existsSync(oldRecordings) && (!existsSync(RECORDINGS) || readdirSync(RECORDINGS).length === 0)) {
    rmSync(RECORDINGS, { recursive: true, force: true });
    try { renameSync(oldRecordings, RECORDINGS); moved.how = 'moved'; } catch { cpSync(oldRecordings, RECORDINGS, { recursive: true }); moved.how = 'copied'; }
    moved.recordings = readdirSync(RECORDINGS).length;
  }
  writeFileSync(note, `NOTIQ ${VERSION} ${moved.how === 'copied' ? 'copied' : 'moved'} the saved notes and settings from this folder to ${DATA} on ${new Date().toISOString()}.\r\n`);
  return moved;
}
// Done when installing (once the old app has quit) and at each start (in case it was not done); never in tests.
let MOVED_DATA = null;
const moveOldDataOnce = () => { if (!process.env.CUENOTE_DESKTOP_DATA && !MOVED_DATA) MOVED_DATA = moveOldData(); return MOVED_DATA; };
mkdirSync(RECORDINGS, { recursive: true });
if (TEST && process.env.CUENOTE_DESKTOP_FAKE_MIC === '1') {
  // Meeting tests: a fake microphone (the real one is never used). This also fakes window capture, so the video
  // tests run without it and record CueNote's own test window for real.
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}
// Timers and audio keep running in windows that are hidden or behind others while recording.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Chromium stops drawing a window that other windows cover; CueNote's own windows keep drawing (and so does its
// test window, which tests record).
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// ---- Settings (the Gemini key and note preferences) ------------------------------------------------
const settingsFile = join(DATA, 'settings.json');
// theme: 'dark' (the default), 'light', or 'system' to follow Windows' own mode.
// yourName: how the note-taker is named in meeting notes; speakerView: look at the meeting window to see who speaks.
// videoOnly: video notes crop their screenshots to the playing video (the part of the window that keeps changing).
const DEFAULT_SETTINGS = { language: 'English', detail: 'concise', batchSec: 60, theme: 'dark', yourName: '', speakerView: true, meetingQuality: 'standard', videoOnly: true };
const THEMES = ['system', 'light', 'dark'];
const readSettings = () => { try { return { ...DEFAULT_SETTINGS, ...JSON.parse(readFileSync(settingsFile, 'utf8')) }; } catch { return { ...DEFAULT_SETTINGS }; } };
const writeSettings = (s) => writeFileSync(settingsFile, JSON.stringify(s, null, 2));
const readKeyFile = (file) => (existsSync(file) ? /^(?:GEMINI_API_KEY=)?\s*(\S{20,})\s*$/m.exec(readFileSync(file, 'utf8'))?.[1] ?? null : null);
// A key saved in Settings is used; otherwise the server's own configuration stands (no key: AI notes are off).
function applyKey(key) {
  if (key) Object.assign(process.env, { GEMINI_API_KEY: key, AI_PROVIDER: 'gemini' });
}

// ---- First run from the unzipped folder: install, then open the installed copy ---------------------------
const LOCAL = process.env.LOCALAPPDATA ?? app.getPath('appData');
const INSTALL = process.env.CUENOTE_DESKTOP_INSTALL_DIR ?? join(LOCAL, 'Programs', 'NOTIQ');

// ---- Activity insights (activity/): data in %LOCALAPPDATA%\NOTIQ\activity -------------------------------------
// Tests never touch the person's real activity folder or Activity Recorder install: in test mode the activity data is in the
// test data folder, and Activity Recorder is brought in only when the test points CUENOTE_RECORDER_* at its own test copies.
// CUENOTE_DESKTOP_LOCALAPPDATA (tests) stands in for %LOCALAPPDATA% when bringing Activity Recorder in.
const ACTIVITY_LOCAL = process.env.CUENOTE_DESKTOP_LOCALAPPDATA ?? LOCAL;
const ACTIVITY_DIR = process.env.NOTIQ_ACTIVITY_DATA ?? (TEST && !process.env.CUENOTE_DESKTOP_LOCALAPPDATA ? join(DATA, 'activity') : join(ACTIVITY_LOCAL, 'NOTIQ', 'activity'));
const RECORDER_ALLOWED = !TEST || !!(process.env.CUENOTE_RECORDER_INSTALL_DIR || process.env.CUENOTE_RECORDER_DATA);
function bringInActivityRecorder() {
  if (!RECORDER_ALLOWED || !activityRecorderWaiting(ACTIVITY_LOCAL)) return null;
  return migrateActivityRecorder({ local: ACTIVITY_LOCAL, activityDir: ACTIVITY_DIR, log });
}
/**
 * How NOTIQ is deployed: "personal" (the person sees their own activity insights) or "company" (records kept for the
 * organisation; this PC's NOTIQ shows that recording is on, but not the records). Set by IT in
 * HKLM\SOFTWARE\Policies\NOTIQ, value Mode (REG_SZ); NOTIQ_DEPLOYMENT in tests. Default: personal.
 */
function readDeploymentMode() {
  const fromEnv = process.env.NOTIQ_DEPLOYMENT;
  if (fromEnv) return fromEnv === 'company' ? 'company' : 'personal';
  if (TEST || process.platform !== 'win32') return 'personal';
  const r = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Policies\\NOTIQ', '/v', 'Mode'], { encoding: 'utf8', windowsHide: true });
  return /Mode\s+REG_SZ\s+company/i.test(r.stdout ?? '') ? 'company' : 'personal';
}
/**
 * The organisation's public key for company mode: HKLM\SOFTWARE\Policies\NOTIQ, value PublicKey (REG_SZ, base64 DER,
 * made by NOTIQ.exe --company-keygen); NOTIQ_COMPANY_PUBLIC_KEY in tests. { b64, keyId } or null if missing or unusable.
 */
function readCompanyKey() {
  let b64 = process.env.NOTIQ_COMPANY_PUBLIC_KEY;
  if (b64 === undefined && !TEST && process.platform === 'win32') {
    const q = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Policies\\NOTIQ', '/v', 'PublicKey'], { encoding: 'utf8', windowsHide: true });
    b64 = /PublicKey\s+REG_(?:EXPAND_)?SZ\s+(\S+)/i.exec(q.stdout ?? '')?.[1];
  }
  const parsed = b64 ? parsePublicKey(b64) : null;
  return parsed ? { b64: String(b64).replace(/\s+/g, ''), keyId: parsed.keyId } : null;
}
// Earlier installs of this app (Synora 0.10.x; CueNote Desktop 0.8-0.9): their shortcuts, start-with-Windows entries
// and folders go when NOTIQ is installed. Tests (CUENOTE_DESKTOP_INSTALL_DIR) leave the person's own installs alone.
const OLD_INSTALLS = process.env.CUENOTE_DESKTOP_INSTALL_DIR ? [] : [join(LOCAL, 'Programs', 'Synora'), join(LOCAL, 'Programs', 'CueNote')];
const RUN_NAME = 'NOTIQ';
const OLD_RUN_NAMES = ['Synora', 'CueNote Desktop'];
const OLD_SHORTCUTS = ['Synora.lnk', 'CueNote.lnk'];
const RUN_KEY = process.env.CUENOTE_RUN_KEY ?? (TEST ? null : 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
const exeDir = dirname(process.execPath);
const installedExe = join(INSTALL, basename(process.execPath));

function makeShortcuts() {
  for (const dir of shortcutDirs()) {
    mkdirSync(dir, { recursive: true });
    shell.writeShortcutLink(join(dir, 'NOTIQ.lnk'), 'create', { target: installedExe, cwd: INSTALL, icon: installedExe, iconIndex: 0, description: 'NOTIQ: activity insights and AI notes' });
    // The earlier apps' shortcuts, if any, would open the old app.
    for (const old of OLD_SHORTCUTS) rmSync(join(dir, old), { force: true });
  }
}
function setStartWithWindows(on) {
  if (!RUN_KEY || process.platform !== 'win32') return false;
  for (const old of OLD_RUN_NAMES) spawnSync('reg', ['delete', RUN_KEY, '/v', old, '/f'], { stdio: 'ignore' });   // the earlier apps' entries
  const args = on ? ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', `"${installedExe}" --background`, '/f'] : ['delete', RUN_KEY, '/v', RUN_NAME, '/f'];
  return spawnSync('reg', args, { stdio: 'ignore' }).status === 0;
}
// ---- Settings › Apps entry and uninstalling (0.14.0) ------------------------------------------------------------
// The entry is per user (HKCU), like the install. Tests redirect it with CUENOTE_UNINSTALL_KEY.
const UNINSTALL_KEY = process.env.CUENOTE_UNINSTALL_KEY ?? (TEST ? null : 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\NOTIQ');
function shortcutDirs() {
  return process.env.CUENOTE_DESKTOP_SHORTCUT_DIRS?.split(';')
    ?? [app.getPath('desktop'), join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
}
function registerUninstall() {
  if (!UNINSTALL_KEY || process.platform !== 'win32') return false;
  const set = (name, type, value) => spawnSync('reg', ['add', UNINSTALL_KEY, '/v', name, '/t', type, '/d', String(value), '/f'], { stdio: 'ignore' }).status === 0;
  return [
    set('DisplayName', 'REG_SZ', 'NOTIQ'), set('DisplayVersion', 'REG_SZ', VERSION), set('Publisher', 'REG_SZ', 'NOTIQ'),
    set('DisplayIcon', 'REG_SZ', `${installedExe},0`), set('InstallLocation', 'REG_SZ', INSTALL),
    set('UninstallString', 'REG_SZ', `"${installedExe}" --uninstall`), set('QuietUninstallString', 'REG_SZ', `"${installedExe}" --uninstall --keep-data`),
    set('NoModify', 'REG_DWORD', 1), set('NoRepair', 'REG_DWORD', 1),
  ].every(Boolean);
}
/**
 * Runs a PowerShell script, hidden, that outlives NOTIQ. Electron puts the processes it starts in a Windows job that
 * is closed when NOTIQ exits, which also ends a "detached" child (0.14.0's first package test: the program folder was
 * never removed). Windows' own WMI service starts this one, outside that job.
 */
function runAfterExit(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const launcher = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; `
    + `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}'; ProcessStartupInformation = $si }; exit $r.ReturnValue`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launcher], { windowsHide: true, timeout: 30000 });
  if (r.status !== 0) log('uninstall', `the clean-up step could not be started (${r.status ?? r.error?.message}); folders left in place`);
  return r.status === 0;
}
/** A folder this uninstaller may delete: it must be named NOTIQ (or be NOTIQ's activity folder). */
const ownFolder = (dir) => !!dir && (basename(dir) === 'NOTIQ' || (basename(dir) === 'activity' && basename(dirname(dir)) === 'NOTIQ'));

/**
 * NOTIQ.exe --uninstall [--keep-data | --delete-data]: asks which (unless given), closes a running NOTIQ (it saves its
 * last activity records), removes the shortcuts, the start-with-Windows entry, the Settings › Apps entry and the
 * program folder, and, with --delete-data, NOTIQ's notes and settings (%APPDATA%\NOTIQ) and activity records and
 * reports (%LOCALAPPDATA%\NOTIQ). In a company deployment the activity records stay (they are kept for the
 * organisation); IT uninstalls with the QuietUninstallString. Folders in use (the running program's own) are removed
 * by a hidden PowerShell step once this process has exited.
 */
async function uninstall() {
  await app.whenReady();
  const company = readDeploymentMode() === 'company';
  let deleteData = process.argv.includes('--delete-data') ? true : process.argv.includes('--keep-data') ? false : null;
  if (deleteData === null) {
    if (TEST) { app.exit(2); return; }   // tests always say which
    const choice = dialog.showMessageBoxSync({
      type: 'question', title: 'Uninstall NOTIQ', noLink: true, defaultId: 0, cancelId: 2,
      buttons: ['Uninstall, keep my data', 'Uninstall and delete my data', 'Cancel'],
      message: 'Uninstall NOTIQ?',
      detail: `Your saved notes and settings are in ${DATA}${company ? '.' : `, and your activity records and reports in ${ACTIVITY_DIR}.`}\n\n`
        + (company ? 'This device\'s activity records are kept for your organisation either way.\n\n' : '')
        + 'Keep them to use them again if you reinstall NOTIQ.',
    });
    if (choice === 2) { app.exit(0); return; }
    deleteData = choice === 1;
  }
  // A running NOTIQ holds the one-copy lock: asking for it tells that copy to quit (see 'second-instance').
  const until = Date.now() + 120000;
  while (!app.requestSingleInstanceLock() && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  if (Date.now() >= until) {
    if (!TEST) dialog.showErrorBox('NOTIQ', 'NOTIQ is still running and did not close. Quit it from its tray icon, then uninstall again.');
    app.exit(4);
    return;
  }
  for (const dir of shortcutDirs()) rmSync(join(dir, 'NOTIQ.lnk'), { force: true });
  if (RUN_KEY) spawnSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { stdio: 'ignore' });
  if (UNINSTALL_KEY) spawnSync('reg', ['delete', UNINSTALL_KEY, '/f'], { stdio: 'ignore' });
  const remove = [INSTALL];
  if (deleteData) {
    remove.push(DATA);
    remove.push(company ? null : dirname(ACTIVITY_DIR));   // %LOCALAPPDATA%\NOTIQ (activity records and reports)
  }
  const folders = remove.filter((d) => ownFolder(d) && existsSync(d));
  log('uninstall', `NOTIQ ${VERSION} uninstalled; ${deleteData ? 'data deleted' : 'data kept'}${company && deleteData ? ' (activity records kept: company deployment)' : ''}`);
  if (folders.length) {
    const quoted = folders.map((d) => `'${d.replace(/'/g, "''")}'`).join(', ');
    runAfterExit(`Wait-Process -Id ${process.pid} -Timeout 60 -ErrorAction SilentlyContinue; foreach ($d in @(${quoted})) { for ($i = 0; $i -lt 40 -and (Test-Path -LiteralPath $d); $i++) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath $d) { Start-Sleep -Milliseconds 500 } } }`);
  }
  if (!TEST) {
    dialog.showMessageBoxSync({ type: 'info', title: 'NOTIQ', message: 'NOTIQ was uninstalled.',
      detail: deleteData ? (company ? 'Your notes and settings were deleted. This device\'s activity records are kept for your organisation.' : 'Your notes, settings and activity records were deleted.')
        : `Your notes and settings are kept in ${DATA}${company ? '' : `, and your activity records in ${ACTIVITY_DIR}`}.` });
  }
  app.exit(0);
}

// ---- The company tool (0.15.0): for the organisation's own PC, never needed on employees' PCs --------------------
// NOTIQ.exe --company-tool                           a window: make the organisation's key pair; read sealed records
// NOTIQ.exe --company-keygen --out <folder> --passphrase-env <NAME> [--result <file>]
// NOTIQ.exe --company-report --records <folder> --key <private key file> --out <folder> [--day YYYY-MM-DD]
//           --passphrase-env <NAME> [--result <file>]
// The unattended forms take the passphrase from the named environment variable and write a JSON result. The tool has
// its own profile folder, does not install NOTIQ and runs beside a running NOTIQ.
const COMPANY_ARGS = ['--company-tool', '--company-keygen', '--company-report'];
async function companyTool() {
  app.setPath('userData', join(app.getPath('temp'), 'NOTIQ company tool'));
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  app.on('window-all-closed', () => {});   // printing opens and closes hidden windows
  await app.whenReady();
  const reportsFor = async ({ recordsDir, keyFile, passphrase, outDir, day }) => {
    if (!recordsDir || !keyFile || !outDir) throw new Error('Choose the records folder, the private key file and a folder for the reports.');
    return companyReports({ recordsDir, keyPem: readFileSync(keyFile, 'utf8'), passphrase, outDir, print: printHtmlToPdf, days: day ? [day] : null });
  };
  const passEnv = arg('--passphrase-env');
  if (passEnv) {
    const passphrase = process.env[passEnv] ?? '';
    let r;
    try {
      if (process.argv.includes('--company-keygen')) {
        if (!arg('--out')) throw new Error('--out <folder> is needed.');
        r = { ok: true, ...makeKeyFiles({ outDir: arg('--out'), passphrase }) };
      } else if (process.argv.includes('--company-report')) {
        r = { ok: true, ...(await reportsFor({ recordsDir: arg('--records'), keyFile: arg('--key'), passphrase, outDir: arg('--out'), day: arg('--day') })) };
      } else {
        r = { ok: false, message: 'Say --company-keygen or --company-report.' };
      }
    } catch (err) {
      r = { ok: false, message: err.message };
    }
    if (arg('--result')) writeFileSync(arg('--result'), JSON.stringify(r, null, 1));
    process.stdout.write(`${JSON.stringify(r)}\n`);
    app.exit(r.ok ? 0 : 1);
    return;
  }
  // The window. Its calls are answered only for this window.
  const win = new BrowserWindow({ width: 760, height: 820, minWidth: 560, minHeight: 600, title: 'NOTIQ company tool', icon: join(ROOT, 'desktop', 'ui', 'icons', 'app.ico'), autoHideMenuBar: true,
    backgroundColor: '#0E121A', show: !TEST, ...(TEST ? { x: -3600, y: 80, focusable: false, skipTaskbar: true } : {}),
    webPreferences: { preload: join(ROOT, 'desktop', 'preload.cjs'), contextIsolation: true, sandbox: true } });
  const mine = (e) => e.sender === win.webContents;
  const on = (channel, fn) => ipcMain.handle(channel, (e, ...a) => (mine(e) ? fn(...a) : Promise.reject(new Error('Not allowed'))));
  on('company:choose-folder', async (title) => (await dialog.showOpenDialog(win, { title, properties: ['openDirectory', 'createDirectory'] })).filePaths[0] ?? null);
  on('company:choose-file', async () => (await dialog.showOpenDialog(win, { title: 'The private key file', properties: ['openFile'], filters: [{ name: 'Private key', extensions: ['pem'] }] })).filePaths[0] ?? null);
  on('company:keygen', ({ outDir, passphrase }) => makeKeyFiles({ outDir, passphrase }));
  on('company:report', (opts) => reportsFor(opts));
  on('company:open', (p) => (TEST ? true : shell.openPath(String(p))));
  win.on('closed', () => app.quit());
  win.loadFile(join(ROOT, 'desktop', 'ui', 'company.html'));
  if (TEST) win.showInactive();
}

/** Whether the earlier Synora or CueNote desktop app is running from its install folder (it holds its files and data). */
function oldAppRunning() {
  if (!OLD_INSTALLS.length || process.platform !== 'win32') return false;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name = 'Synora.exe' OR Name = 'CueNote.exe'\" | ForEach-Object { $_.ExecutablePath }"],
  { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const paths = String(r.stdout ?? '').split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return paths.some((p) => OLD_INSTALLS.some((d) => p.startsWith(`${resolve(d).toLowerCase()}\\`)));
}

const installMode = (app.isPackaged || process.env.CUENOTE_DESKTOP_INSTALL_DIR) && !samePath(exeDir, INSTALL) && !process.argv.includes('--no-install');
if (process.argv.includes('--uninstall')) {
  uninstall();
} else if (COMPANY_ARGS.some((a) => process.argv.includes(a))) {
  companyTool();
} else if (installMode && app.isPackaged) {
  const installedVersion = existsSync(join(INSTALL, 'version.txt')) ? readFileSync(join(INSTALL, 'version.txt'), 'utf8').trim() : null;
  // NOTIQ running holds the one-copy lock: it must be quit to update, unless this very version is installed, in which
  // case opening it just brings it forward. The earlier Synora (or CueNote) must be quit too: it holds its files and the
  // saved notes that are moved to NOTIQ.
  const running = !app.requestSingleInstanceLock();
  if (!running) app.releaseSingleInstanceLock();
  const oldRunning = oldAppRunning();
  let ok = !oldRunning && !(running && installedVersion !== VERSION);
  if (ok) {
    moveOldDataOnce();
    bringInActivityRecorder();
    // A key file shipped next to the app (the colleague kit with the owner's key) is saved for this user, never copied.
    const kitKey = readKeyFile(join(exeDir, 'gemini-key.txt'));
    if (kitKey) writeSettings({ ...readSettings(), key: kitKey });
  }
  if (ok && installedVersion !== VERSION) {
    try {
      rmSync(join(INSTALL, 'resources'), { recursive: true, force: true });
      mkdirSync(INSTALL, { recursive: true });
      for (const item of readdirSync(exeDir)) if (item !== 'gemini-key.txt') cpSync(join(exeDir, item), join(INSTALL, item), { recursive: true });
      writeFileSync(join(INSTALL, 'version.txt'), `${VERSION}\n`);
    } catch {
      ok = false;
    }
  }
  if (ok) {
    makeShortcuts();
    setStartWithWindows(true);
    registerUninstall();
    // The earlier Synora and CueNote installs are no longer needed (they are not running: checked above).
    for (const dir of OLD_INSTALLS) if (existsSync(dir)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* left as is */ } }
    spawn(installedExe, process.argv.slice(1), { detached: true, stdio: 'ignore', env: process.env }).unref();
    app.exit(0);
  } else {
    // An older copy is running and holds its files.
    app.whenReady().then(() => {
      dialog.showErrorBox('NOTIQ', oldRunning
        ? 'Synora is still running. Quit it from its tray icon (right-click › Quit Synora), then open this again to install NOTIQ. Your saved notes are kept.'
        : 'NOTIQ is already running. Quit it from its tray icon (right-click › Quit NOTIQ), then open this again to update it.');
      app.exit(1);
    });
  }
} else if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  start();
}

// ---- Diagnostics: capture problems go to %APPDATA%\NOTIQ\logs\notiq.log (no notes, no sound) ----------------------
// A function, not a constant: install mode logs (bringing Activity Recorder in) before this part of the file has run.
function logFile() { return join(DATA, 'logs', 'notiq.log'); }
function log(kind, message) {
  try {
    mkdirSync(dirname(logFile()), { recursive: true });
    appendFileSync(logFile(),`${new Date().toISOString()} [${kind}] ${String(message).trim().slice(0, 2000)}\n`);
  } catch { /* logging never stops the app */ }
}

// ---- The PC's own sound: NotiqAudio.exe (Windows loopback, no screen recording) --------------------------------
// Tests point CUENOTE_AUDIO_HELPER at a stand-in script (a tone), so nothing on the real PC is recorded.
let soundProc = null;
function stopSystemAudio() {
  const p = soundProc;
  soundProc = null;
  if (!p) return;
  try { p.stdin.end(); } catch { /* gone */ }
  setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 1500);
}
function startSystemAudio(target, send) {
  stopSystemAudio();
  const fake = process.env.CUENOTE_AUDIO_HELPER;
  const exe = join(ROOT, 'desktop', 'bin', 'NotiqAudio.exe');
  if (!fake && !existsSync(exe)) return { ok: false, error: 'The PC sound recorder is missing from this copy of NOTIQ.' };
  const p = fake
    ? spawn(process.execPath, [fake], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    : spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  soundProc = p;
  let header = false;
  let rest = Buffer.alloc(0);
  p.stdout.on('data', (chunk) => {
    let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    if (!header) {
      const nl = buf.indexOf(10);
      if (nl < 0) { rest = Buffer.from(buf); return; }
      header = true;
      buf = buf.subarray(nl + 1);
    }
    const usable = buf.length - (buf.length % 4);
    rest = Buffer.from(buf.subarray(usable));
    if (usable && soundProc === p) send(target, 'system-audio', new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + usable)));
  });
  p.stderr.on('data', (d) => { log('sound', d); if (soundProc === p) send(target, 'system-audio-error', String(d).replace(/^(?:Notiq|CueNote)Audio:\s*/, '').trim()); });
  p.on('error', (err) => { log('sound', err.message); if (soundProc === p) send(target, 'system-audio-error', err.message); });
  p.on('exit', (code) => { if (soundProc === p && code) { log('sound', `recorder stopped (${code})`); send(target, 'system-audio-error', 'the PC sound recorder stopped'); } });
  return { ok: true, rate: 48000 };
}

// ---- The app --------------------------------------------------------------------------------------------
async function start() {
  // Saved notes and settings from Synora's folder, if they were not moved when installing (for example a run from source).
  if (oldDataWaiting() && !oldAppRunning()) moveOldDataOnce();
  // The standalone Activity Recorder, if it was not brought in when installing.
  bringInActivityRecorder();
  const settings = readSettings();
  applyKey(settings.key ?? null);
  // The built-in CueNote server (AI notes, Word/PDF/Markdown exports), allowed to take this app's recordings.
  Object.assign(process.env, { PORT: String(PORT), HOST: '127.0.0.1', CUENOTE_DESKTOP: '1' });
  await import(pathToFileURL(join(ROOT, 'server.mjs')).href);
  await app.whenReady();
  if (!TEST && app.isPackaged) setStartWithWindows(true);
  app.getGPUInfo('basic').then((g) => log('start', `NOTIQ ${VERSION}, Electron ${process.versions.electron}, Windows ${osRelease()}, `
    + `session ${process.env.SESSIONNAME ?? '?'}, GPUs ${(g.gpuDevice ?? []).map((d) => `${d.vendorId}:${d.deviceId}${d.active ? '*' : ''}`).join(' ')}`)).catch(() => {});

  let chosenSource = null;      // what getDisplayMedia records (set by the picker)
  let quitting = false;
  let status = { recording: false, paused: false, elapsed: 0, title: '', finishing: false };

  // The CueNote app icon (desktop/ui/icons, drawn from cuenote-app.svg by scripts/make-desktop-icons.mjs).
  const iconFile = (size) => join(ROOT, 'desktop', 'ui', 'icons', `app-${size}.png`);
  // Window icons (title bars, taskbar): the .ico holds every size, so small places get the bolder small mark.
  const icoFile = join(ROOT, 'desktop', 'ui', 'icons', 'app.ico');
  const icon = nativeImage.createFromPath(process.platform === 'win32' && existsSync(icoFile) ? icoFile : iconFile(256));
  const trayIcon = nativeImage.createEmpty();
  for (const [scaleFactor, size] of [[1, 16], [1.25, 20], [1.5, 24], [2, 32], [2.5, 40]]) {
    trayIcon.addRepresentation({ scaleFactor, buffer: readFileSync(iconFile(size)) });
  }
  // Light or dark, as chosen in Settings (or Windows' own mode); windows open in that colour, without a white flash.
  nativeTheme.themeSource = THEMES.includes(settings.theme) ? settings.theme : 'dark';
  const background = () => (nativeTheme.shouldUseDarkColors ? '#111318' : '#F7F7F4');
  const preload = join(ROOT, 'desktop', 'preload.cjs');
  const webPreferences = { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false };
  const forOurPages = (url) => url.startsWith(`${BASE}/`);

  // Recording: the chosen window or screen, with the PC's own sound (Windows loopback) unless testing.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 } });
    const video = sources.find((s) => s.id === chosenSource);
    // Tests can make Windows' screen recording fail, as it does on some PCs (graphics drivers, remote sessions).
    if (!video || !forOurPages(request.frame?.url ?? '') || process.env.CUENOTE_DESKTOP_FAIL_CAPTURE === '1') {
      // Turning the request down: the page's getDisplayMedia fails (Electron also throws here; that is expected).
      try { callback({}); } catch { /* the request is refused either way */ }
      return;
    }
    // Pictures only: the PC's sound comes from NotiqAudio.exe, which needs no screen recording.
    callback({ video });
  });
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(['media', 'display-capture', 'clipboard-sanitized-write'].includes(permission) && forOurPages(wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => ['media', 'display-capture', 'clipboard-sanitized-write'].includes(permission) && forOurPages(wc?.getURL() ?? ''));
  // Exports: tests save straight into the data folder; people get the usual Save dialog.
  if (TEST) session.defaultSession.on('will-download', (e, item) => item.setSavePath(join(DATA, 'exports', item.getFilename())));

  // ---- Windows ----
  // Tests run out of sight: every CueNote window sits off all screens (Windows still records it) and opens without
  // taking the keyboard focus, so nothing covers or interrupts the person using the PC.
  const OFF = TEST ? (() => {
    const all = screen.getAllDisplays().map((d) => d.bounds);
    return { x: Math.min(...all.map((b) => b.x)) - 5000, y: Math.min(...all.map((b) => b.y)) + 40 };
  })() : null;
  const at = (dx) => (OFF ? { x: OFF.x + dx, y: OFF.y } : {});
  const reveal = (w) => (TEST ? w.showInactive() : w.show());
  const notes = new BrowserWindow({ width: 1100, height: 760, minWidth: 760, minHeight: 540, show: false, title: 'NOTIQ', icon, autoHideMenuBar: true, backgroundColor: background(), ...at(0), webPreferences });
  notes.loadURL(`${BASE}/desktop/notes.html`);
  notes.on('close', (e) => { if (!quitting) { e.preventDefault(); notes.hide(); } });   // keeps recording when closed
  notes.once('ready-to-show', () => { if (!BACKGROUND) reveal(notes); });

  const area = screen.getPrimaryDisplay().workArea;
  const bubble = new BrowserWindow({
    width: 64, height: 64, x: area.x + area.width - 84, y: area.y + area.height - 104, ...at(600), show: !TEST,
    frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, hasShadow: false,
    maximizable: false, minimizable: false, fullscreenable: false, title: 'NOTIQ button', webPreferences,
  });
  bubble.setAlwaysOnTop(true, 'floating');
  bubble.setVisibleOnAllWorkspaces(true);
  bubble.loadURL(`${BASE}/desktop/bubble.html`);
  if (TEST) bubble.showInactive();

  let picker = null;
  function openPicker() {
    if (status.recording) return reveal(notes);
    if (picker && !picker.isDestroyed()) return TEST ? null : picker.focus();
    picker = new BrowserWindow({ width: 880, height: 860, minWidth: 640, minHeight: 600, title: 'New session · NOTIQ', icon, autoHideMenuBar: true, backgroundColor: background(),
      show: !TEST, ...at(1400), webPreferences });
    picker.loadURL(`${BASE}/desktop/picker.html`);
    if (TEST) picker.showInactive();
  }

  // Tests record only CueNote's own windows: a demo lesson, and a stand-in meeting (names on tiles, a speaking ring).
  // Off-screen, without focus or a taskbar button, and they cannot be closed or minimized; they close with the test.
  let testSource = null;
  let testMeeting = null;
  if (TEST) {
    const testWindow = (title, page, dx) => {
      const w = new BrowserWindow({ width: 640, height: 400, ...at(dx), title, show: false,
        alwaysOnTop: true, minimizable: false, closable: false, focusable: false, skipTaskbar: true, webPreferences: { backgroundThrottling: false } });
      w.on('page-title-updated', (e) => e.preventDefault());
      w.loadURL(`${BASE}/desktop/${page}`);
      w.showInactive();
      return w;
    };
    testSource = testWindow('CueNote test source', 'test-source.html', 2400);
    testMeeting = testWindow('CueNote test meeting', 'test-meeting.html', 3200);
  }

  // ---- Tray ----
  const tray = new Tray(trayIcon);
  nativeTheme.on('updated', () => {
    for (const w of [notes, picker]) if (w && !w.isDestroyed()) w.setBackgroundColor(background());
  });
  const send = (win, channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };
  const control = (action) => send(notes, 'control', { action });

  // ---- Activity insights: started with NOTIQ when turned on; stopped when NOTIQ quits ----
  const deployment = readDeploymentMode();
  // Company mode (0.15.0): records are sealed to the organisation's public key (policy PublicKey) in their own folder,
  // activity\company; the person's own earlier records stay where they are. Without a usable key nothing is recorded.
  const companyKey = deployment === 'company' ? readCompanyKey() : null;
  const waitingForKey = deployment === 'company' && !companyKey;
  const activityDir = deployment === 'company' ? join(ACTIVITY_DIR, 'company') : ACTIVITY_DIR;
  mkdirSync(activityDir, { recursive: true });
  if (waitingForKey) log('activity', 'company mode without a usable PublicKey policy: nothing is recorded');
  const activity = createActivityController({
    root: ROOT, dataDir: activityDir, probeExe: join(ROOT, 'desktop', 'bin', 'NotiqProbe.exe'), log,
    env: companyKey ? { NOTIQ_ACTIVITY_COMPANY_KEY: companyKey.b64 } : {},
    onStatus: () => { send(notes, 'activity-status', activityStatus()); updateTray(); },
  });
  function activityStatus() {
    const consent = readActivityConsent(activityDir);
    const s = activity.status;
    return { mode: deployment, on: !!consent, running: activity.running, acknowledged: deployment === 'personal' ? !!consent : !!consent?.acknowledged,
      text: s.text, apps: s.apps, sites: s.sites, problem: s.problem, folder: deployment === 'personal' ? activityDir : null,
      waiting: waitingForKey, keyId: companyKey?.keyId ?? null };
  }
  /** Starts the activity service and probe, except in company mode without the organisation's key. */
  function startActivity() { return waitingForKey ? false : activity.start(); }
  /** Writes the consent record (NOTIQ's notice); history before now is never read, also for profiles read earlier. */
  function writeActivityConsent(extra = {}) {
    const now = new Date().toISOString();
    writeFileSync(join(activityDir, 'consent.json'), JSON.stringify({ acceptedAt: now, noticeVersion: NOTICE_VERSION, ...extra }));
    const statePath = join(activityDir, 'state.json');
    try {
      const st = JSON.parse(readFileSync(statePath, 'utf8'));
      for (const h of Object.values(st.history ?? {})) h.lastMs = Math.max(h.lastMs ?? 0, Date.parse(now));
      writeFileSync(statePath, JSON.stringify(st, null, 2));
    } catch { /* no history read yet */ }
  }
  // In a company deployment recording follows the organisation's policy: NOTIQ records from the start, shows that it
  // does (notice until acknowledged, and an indicator), and keeps the records from this PC's NOTIQ windows.
  if (deployment === 'company' && !readActivityConsent(activityDir)) writeActivityConsent({ basis: 'organisation policy', acknowledged: false });
  let quitWithReport = false;

  let trayMenu = null;
  let trayReady = false;
  function updateTray() {
    if (!trayReady) return;
    const act = activity.running ? ' · activity recording on' : '';
    tray.setToolTip(status.recording ? `NOTIQ: ${status.paused ? 'paused' : 'taking notes'} · ${status.title}${act}` : `NOTIQ${act}`);
    tray.setContextMenu(trayMenu = Menu.buildFromTemplate([
      { label: activity.running ? 'Activity recording is on' : waitingForKey ? 'Activity: waiting for your organisation\'s key' : 'Activity insights are off', enabled: false },
      ...(activity.running && deployment === 'personal' ? [{ label: 'Activity insights…', click: () => { reveal(notes); send(notes, 'control', { action: 'activity' }); } }] : []),
      { type: 'separator' },
      ...(status.recording ? [
        { label: status.paused ? 'Resume notes' : 'Pause notes', click: () => control(status.paused ? 'resume' : 'pause') },
        { label: 'Stop notes', click: () => control('stop') },
      ] : [{ label: 'Start capturing…', click: openPicker }]),
      { label: 'Open NOTIQ', click: () => reveal(notes) },
      { label: 'Appearance', submenu: [['dark', 'Dark'], ['light', 'Light'], ['system', 'Same as Windows']].map(([theme, label]) => ({
        label, type: 'radio', checked: (readSettings().theme ?? 'dark') === theme, click: () => setTheme(theme),
      })) },
      { type: 'separator' },
      { label: bubble.isVisible() ? 'Hide floating button' : 'Show floating button', click: () => { bubble.isVisible() ? bubble.hide() : bubble.showInactive(); updateTray(); } },
      // Quitting saves today's activity report first (when activity insights are on).
      { label: 'Quit NOTIQ', click: () => { quitting = true; quitWithReport = true; app.quit(); } },
    ]));
  }
  function setTheme(theme) {
    if (!THEMES.includes(theme)) return;
    writeSettings({ ...readSettings(), theme });
    nativeTheme.themeSource = theme;
    updateTray();
  }
  tray.on('click', () => (status.recording ? reveal(notes) : openPicker()));
  trayReady = true;
  updateTray();

  // ---- What the pages may ask for ----
  const fromUs = (e) => forOurPages(e.senderFrame?.url ?? '');
  const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => (fromUs(e) ? fn(e, ...args) : Promise.reject(new Error('Not allowed'))));

  handle('sources', async () => {
    // Windows does not list (or record) minimized windows. In tests, bring the test window back if it was minimized.
    if (TEST && testSource?.isMinimized()) { testSource.restore(); await new Promise((r) => setTimeout(r, 500)); }
    const list = () => desktopCapturer.getSources({ types: ['window', 'screen'], fetchWindowIcons: !TEST, thumbnailSize: TEST ? { width: 0, height: 0 } : { width: 320, height: 200 } });
    // Windows sometimes lists no windows for a moment: look again before showing an empty list.
    let sources = await list();
    for (let i = 0; i < 5 && !sources.some((s) => s.id.startsWith('window:') && (!TEST || TEST_WINDOWS.includes(s.name))); i++) {
      await new Promise((r) => setTimeout(r, 400));
      sources = await list();
    }
    // Not CueNote's own windows; while testing, only its test window (nothing else on the PC is looked at).
    const own = new Set([notes, bubble, picker].filter((w) => w && !w.isDestroyed()).map((w) => w.getMediaSourceId()));
    return sources
      .filter((s) => !own.has(s.id) && (!TEST || TEST_WINDOWS.includes(s.name)))
      .map((s) => ({ id: s.id, name: s.name, kind: s.id.startsWith('screen:') ? 'screen' : 'window',
        thumbnail: s.thumbnail?.isEmpty() ? null : s.thumbnail?.toDataURL(), icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null }));
  });
  handle('start', (e, opts) => {
    chosenSource = opts.sourceId;
    if (picker && !picker.isDestroyed()) picker.close();
    notes.showInactive();
    send(notes, 'control', { action: 'start', ...opts });
  });
  handle('control', (e, action) => {
    if (action === 'picker') return openPicker();
    if (action === 'notes') return reveal(notes);
    control(action);
  });
  handle('status', (e, s) => {
    status = { ...status, ...s };
    send(bubble, 'status', status);
    // Windows only lets a fixed-size window shrink while it is resizable.
    bubble.setResizable(true);
    bubble.setSize(status.recording || status.finishing ? 236 : 64, 64);
    bubble.setResizable(false);
    const { x, y, width } = bubble.getBounds();
    if (!TEST && status.recording && x + width > area.x + area.width) bubble.setPosition(area.x + area.width - width - 20, y);
    updateTray();
  });
  handle('bubble:move', (e, dx, dy) => { const [x, y] = bubble.getPosition(); bubble.setPosition(x + dx, y + dy); });
  // Dragging the button: from the press, the button follows the pointer (4 px before it counts as a drag) until release.
  let drag = null;
  let testCursor = null;   // tests move a stand-in pointer instead of the real one
  const cursorPoint = () => (TEST && testCursor ? testCursor : screen.getCursorScreenPoint());
  if (TEST) handle('test:cursor', (e, point) => { testCursor = point; return bubble.getPosition(); });
  handle('bubble:drag', (e, phase) => {
    if (phase === 'start') {
      const cursor = cursorPoint();
      const [x, y] = bubble.getPosition();
      clearInterval(drag?.timer);
      drag = { offX: cursor.x - x, offY: cursor.y - y, from: cursor, moved: false };
      drag.timer = setInterval(() => {
        const p = cursorPoint();
        if (!drag.moved && Math.hypot(p.x - drag.from.x, p.y - drag.from.y) < 4) return;
        drag.moved = true;
        // Keep the button on a screen: the display under the pointer (tests drag it off-screen, where it stays).
        const x = Math.round(p.x - drag.offX), y = Math.round(p.y - drag.offY);
        if (TEST) return bubble.setPosition(x, y);
        const wa = screen.getDisplayNearestPoint(p).workArea;
        const [w, h] = bubble.getSize();
        bubble.setPosition(Math.min(Math.max(x, wa.x - 8), wa.x + wa.width - w + 8), Math.min(Math.max(y, wa.y - 8), wa.y + wa.height - h + 8));
      }, 16);
      // A release the button never heard of (the pointer left the window) still ends the drag.
      drag.limit = setTimeout(() => { clearInterval(drag?.timer); }, 60000);
      return true;
    }
    const moved = !!drag?.moved;
    clearInterval(drag?.timer);
    clearTimeout(drag?.limit);
    drag = null;
    return moved;
  });
  handle('sound:start', () => startSystemAudio(notes, send));
  handle('sound:stop', () => stopSystemAudio());
  handle('diag', (e, kind, message) => log(kind, message));
  handle('diag:open', () => { const LOG = logFile(); mkdirSync(dirname(LOG), { recursive: true }); if (!existsSync(LOG)) log('info', 'log opened'); return shell.showItemInFolder(LOG); });
  handle('settings:get', () => {
    const s = readSettings();
    return { language: s.language, detail: s.detail, batchSec: s.batchSec, theme: s.theme, yourName: s.yourName ?? '', speakerView: s.speakerView !== false, videoOnly: s.videoOnly !== false, meetingQuality: s.meetingQuality === 'better' ? 'better' : 'standard', dark: nativeTheme.shouldUseDarkColors,
      hasKey: !!s.key, keyEnd: s.key ? s.key.slice(-4) : null, version: VERSION, test: TEST };
  });
  handle('settings:set', (e, patch) => {
    const s = { ...readSettings() };
    for (const k of ['language', 'detail', 'batchSec']) if (patch[k] !== undefined) s[k] = patch[k];
    if (typeof patch.yourName === 'string') s.yourName = patch.yourName.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (typeof patch.speakerView === 'boolean') s.speakerView = patch.speakerView;
    if (typeof patch.videoOnly === 'boolean') s.videoOnly = patch.videoOnly;
    if (['standard', 'better'].includes(patch.meetingQuality)) s.meetingQuality = patch.meetingQuality;
    if (THEMES.includes(patch.theme)) {
      s.theme = patch.theme;
      nativeTheme.themeSource = patch.theme;
      setTimeout(updateTray, 0);   // the tray's Appearance menu shows the new choice
    }
    if (typeof patch.key === 'string') {
      const key = patch.key.trim();
      if (key && !/^\S{20,}$/.test(key)) throw new Error('That does not look like a Gemini API key.');
      s.key = key || undefined;
      if (s.key) applyKey(s.key);
      else Object.assign(process.env, { GEMINI_API_KEY: '', AI_PROVIDER: 'none' });
    }
    writeSettings(s);
    return true;
  });

  // Recordings on disk: notes.json and images\<id>.jpg per recording.
  const recDir = (id) => {
    if (!/^[\w-]{6,80}$/.test(id)) throw new Error('Bad recording id');
    return join(RECORDINGS, id);
  };
  handle('rec:list', () => readdirSync(RECORDINGS).filter((id) => existsSync(join(RECORDINGS, id, 'notes.json'))).map((id) => {
    try {
      const d = JSON.parse(readFileSync(join(RECORDINGS, id, 'notes.json'), 'utf8'));
      return { id, title: d.title, kind: d.kind, createdAt: d.createdAt, sections: d.sections?.length ?? 0, finishedAt: d.finishedAt ?? null,
        durationSec: d.durationSec ?? null, recordedFrom: d.recordedFrom ?? null };
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')));
  handle('rec:load', (e, id) => { const f = join(recDir(id), 'notes.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; });
  handle('rec:save', (e, id, doc) => { mkdirSync(join(recDir(id), 'images'), { recursive: true }); writeFileSync(join(recDir(id), 'notes.json'), JSON.stringify(doc)); return true; });
  handle('rec:delete', (e, id) => { rmSync(recDir(id), { recursive: true, force: true }); return true; });
  handle('img:save', (e, id, dataUrl) => {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl ?? '');
    if (!m) throw new Error('Not a JPEG');
    const img = randomUUID();
    mkdirSync(join(recDir(id), 'images'), { recursive: true });
    writeFileSync(join(recDir(id), 'images', `${img}.jpg`), Buffer.from(m[1], 'base64'));
    return img;
  });
  handle('img:load', (e, id, img) => {
    if (!/^[\w-]{10,80}$/.test(img)) return null;
    const f = join(recDir(id), 'images', `${img}.jpg`);
    return existsSync(f) ? `data:image/jpeg;base64,${readFileSync(f).toString('base64')}` : null;
  });
  handle('rec:open-folder', (e, id) => shell.openPath(id ? recDir(id) : RECORDINGS));

  // ---- Activity insights for the pages. In a company deployment the records and reports are not given to this PC's
  // NOTIQ windows at all (enforced here, not only hidden in the page); only the status and the notice are. ----
  const personalOnly = () => { if (deployment !== 'personal') throw new Error('On this device, activity records are kept for your organisation.'); };
  const reportsFolder = join(activityDir, 'reports');
  const insideReports = (p) => typeof p === 'string' && resolve(p).toLowerCase().startsWith(`${resolve(reportsFolder).toLowerCase()}\\`) && /\.pdf$/i.test(p);
  handle('activity:status', () => activityStatus());
  handle('activity:enable', () => {
    if (deployment === 'personal') {
      if (!readActivityConsent(activityDir)) writeActivityConsent({ basis: 'turned on by the person' });
      startActivity();
    } else {
      const c = readActivityConsent(activityDir) ?? {};
      writeFileSync(join(activityDir, 'consent.json'), JSON.stringify({ noticeVersion: NOTICE_VERSION, basis: 'organisation policy', ...c, acknowledged: true, acknowledgedAt: new Date().toISOString() }));
      startActivity();
    }
    log('activity', deployment === 'personal' ? 'turned on' : 'notice acknowledged');
    const s = activityStatus();
    send(notes, 'activity-status', s);
    updateTray();
    return s;
  });
  handle('activity:disable', async () => {
    personalOnly();
    await activity.stop();
    rmSync(join(activityDir, 'consent.json'), { force: true });   // nothing is recorded until it is turned on again
    log('activity', 'turned off');
    const s = activityStatus();
    send(notes, 'activity-status', s);
    updateTray();
    return s;
  });
  handle('activity:summary', async (e, day) => { personalOnly(); return (await activity.request({ type: 'summary', day })).summary; });
  handle('activity:reports', async () => { personalOnly(); return (await activity.request({ type: 'reports' })).list; });
  handle('activity:report', async (e, sample) => { personalOnly(); const r = await activity.request({ type: sample ? 'sample-report' : 'report' }); return { ok: r.ok, path: r.path ?? null, message: r.message ?? null }; });
  handle('activity:open', (e, path) => {
    personalOnly();
    const samples = join(activityDir, 'sample', 'reports');
    const ok = insideReports(path) || (typeof path === 'string' && resolve(path).toLowerCase().startsWith(`${resolve(samples).toLowerCase()}\\`) && /\.pdf$/i.test(path));
    if (!ok || !existsSync(path)) throw new Error('Not a NOTIQ report');
    if (TEST) return true;   // tests never open a window
    return shell.openPath(path);
  });
  handle('activity:open-folder', () => { personalOnly(); if (TEST) return true; return shell.openPath(activityDir); });

  if (TEST) {
    handle('test:activity', () => ({ ...activityStatus(), pids: activity.pids(), dir: activityDir }));
    handle('test:sources', async () => {
      // Only whether the test window is listed, and how many windows there are (no other window's name leaves the app).
      const all = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
      return { count: all.length, testWindow: all.some((s) => s.name === 'CueNote test source'),
        testWindowState: testSource ? { visible: testSource.isVisible(), minimized: testSource.isMinimized(), title: testSource.getTitle(), mediaId: testSource.getMediaSourceId() } : null,
        idListed: testSource ? all.some((s) => s.id === testSource.getMediaSourceId()) : null };
    });
    const appearanceMenu = () => trayMenu?.items.find((i) => i.label === 'Appearance')?.submenu?.items ?? [];
    handle('test:tray-appearance', (e, label) => {
      if (label) appearanceMenu().find((i) => i.label === label)?.click();
      return { items: appearanceMenu().map((i) => i.label), checked: appearanceMenu().find((i) => i.checked)?.label ?? null };
    });
    handle('test:info', () => ({
      bubble: { alwaysOnTop: bubble.isAlwaysOnTop(), visible: bubble.isVisible(), size: bubble.getSize(), skipTaskbar: true, focusable: bubble.isFocusable() },
      tray: !tray.isDestroyed(), trayTip: tray.getTitle?.() ?? null, status, data: DATA,
      windows: BrowserWindow.getAllWindows().map((w) => w.getTitle()),
    }));
    // NOTIQ_ACTIVITY_TEST_QUIT_REPORT=1: the test's quit works like tray › Quit (today's report saved first).
    handle('test:quit', () => { quitting = true; quitWithReport = process.env.NOTIQ_ACTIVITY_TEST_QUIT_REPORT === '1'; setTimeout(() => app.quit(), 100); });
  }

  // Another NOTIQ.exe was opened: bring this one forward; the uninstaller asks this copy to quit instead.
  app.on('second-instance', (e, argv) => { if (argv.includes('--uninstall')) { quitting = true; app.quit(); } else reveal(notes); });
  // Quitting waits for the activity service to write its last records (and, after tray › Quit, today's report), then
  // the probe and the service are gone: nothing is left running.
  let activityStopped = false;
  app.on('before-quit', (e) => {
    quitting = true;
    stopSystemAudio();
    // The test window cannot be closed by hand; quitting removes it.
    for (const w of [testSource, testMeeting]) if (w && !w.isDestroyed()) w.destroy();
    if (!activityStopped && activity.running) {
      e.preventDefault();
      activityStopped = true;
      tray.setToolTip(quitWithReport ? 'NOTIQ: saving today\'s activity report…' : 'NOTIQ: closing…');
      activity.stop({ saveReport: quitWithReport }).finally(() => app.quit());
    }
  });
  // Windows signing out or shutting down: stop at once (no report; there is no time), so the last records are written.
  notes.on('session-end', () => { activityStopped = true; activity.stop().catch(() => {}); });
  app.on('window-all-closed', (e) => e.preventDefault?.());
  // Last, once the tray and the pages' handlers exist: activity insights start by themselves when they are on.
  startActivity();
}
