// Packages the NOTIQ desktop app (Synora in 0.10.x, CueNote Desktop before) for Windows (local only; nothing is uploaded):
//   dist/packages/NOTIQ-Desktop-<version>.zip  (or ...-with-key.zip; 0.10.x were Synora-Desktop-*.zip, earlier CueNote-Desktop-*.zip)
//     NOTIQ\NOTIQ.exe            double-click: installs to %LOCALAPPDATA%\Programs\NOTIQ, adds Desktop and Start menu
//                                 shortcuts, starts with Windows, and opens (tray icon + floating button); removes the
//                                 earlier Synora install (its saved notes are moved to NOTIQ's folder)
//     NOTIQ\READ ME FIRST.html   one-page guide
//     NOTIQ\resources\app\       the app (desktop/), the built-in server and its libraries, Mermaid
// Electron comes from the local npm install (node_modules/electron, MIT); @electron/packager reuses its cached download.
// --include-key: the owner's choice to share their own key: GEMINI_API_KEY from .env goes into gemini-key.txt next to
// NOTIQ.exe (never printed), saved per user on first run and never copied into the installed app.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { buildActivityProbe } from './build-activity-probe.mjs';
import { buildDesktopAudio } from './build-desktop-audio.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const electronVersion = require('electron/package.json').version;
const INCLUDE_KEY = process.argv.includes('--include-key');

// ---- The app's files ----------------------------------------------------------------------------------
const stage = join(root, 'dist', 'desktop-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
writeFileSync(join(stage, 'package.json'), JSON.stringify({
  name: 'notiq-desktop', productName: 'NOTIQ', version: pkg.version, private: true, type: 'module',
  description: 'NOTIQ: activity insights and AI notes', main: 'desktop/main.mjs', license: 'UNLICENSED',
}, null, 2));
cpSync(join(root, 'server.mjs'), join(stage, 'server.mjs'));
cpSync(join(root, 'lib'), join(stage, 'lib'), { recursive: true, filter: (src) => !/[\\/]lib[\\/]testing([\\/]|$)/.test(src) });
cpSync(join(root, 'shared'), join(stage, 'shared'), { recursive: true });
// Activity insights: the module (controller, service, rules, settings), without its C# source, tests or test output;
// the probe (NotiqProbe.exe) is built fresh into desktop/bin below.
cpSync(join(root, 'activity'), join(stage, 'activity'), { recursive: true, filter: (src) => !/[\\/]activity[\\/](native|scripts|tmp)([\\/]|$)/.test(src) });
// The PC sound recorder (NotiqAudio.exe) is built fresh; its C# source stays out of the app.
buildDesktopAudio({ force: true });
buildActivityProbe({ force: true });
cpSync(join(root, 'desktop'), join(stage, 'desktop'), { recursive: true, filter: (src) => !/test-(source|meeting).html$/.test(src) && !/[\\/]desktop[\\/]native([\\/]|$)/.test(src) && !/notiq-reference\.png$/.test(src) });
mkdirSync(join(stage, 'vendor', 'mermaid'), { recursive: true });
for (const f of ['mermaid.min.js', 'LICENSE']) cpSync(join(root, 'vendor', 'mermaid', f), join(stage, 'vendor', 'mermaid', f));
mkdirSync(join(stage, 'extension'), { recursive: true });
cpSync(join(root, 'extension', 'icons'), join(stage, 'extension', 'icons'), { recursive: true });
cpSync(join(root, 'extension', 'capture-worklet.js'), join(stage, 'extension', 'capture-worklet.js'));

// The Windows icon (exe, shortcuts, Start menu, taskbar): desktop/ui/icons/app.ico, every size in one file (small
// sizes are the bolder small mark), made by scripts/make-desktop-icons.mjs.
const ico = join(root, 'desktop', 'ui', 'icons', 'app.ico');
if (!existsSync(ico)) throw new Error('desktop/ui/icons/app.ico is missing: run node scripts/make-desktop-icons.mjs');

// ---- Electron app folder ---------------------------------------------------------------------------------
const out = join(root, 'dist', 'desktop');
rmSync(out, { recursive: true, force: true });
const [built] = await packager({
  dir: stage, out, name: 'NOTIQ', executableName: 'NOTIQ', platform: 'win32', arch: 'x64', electronVersion,
  icon: ico, overwrite: true, asar: false, prune: false, appVersion: pkg.version, buildVersion: pkg.version, appCopyright: `© ${new Date().getFullYear()} NOTIQ`,
  win32metadata: { CompanyName: 'NOTIQ', FileDescription: 'NOTIQ', ProductName: 'NOTIQ', InternalName: 'NOTIQ', OriginalFilename: 'NOTIQ.exe' },
});
const app = join(out, 'NOTIQ');
rmSync(app, { recursive: true, force: true });
cpSync(built, app, { recursive: true });
rmSync(built, { recursive: true, force: true });
cpSync(join(root, 'desktop', 'READ ME FIRST.html'), join(app, 'READ ME FIRST.html'));
// Chromium's own menu translations: English only (it falls back to English anyway); saves about 48 MB.
for (const f of readdirSync(join(app, 'locales'))) if (f !== 'en-US.pak') rmSync(join(app, 'locales', f));

// Nothing secret may travel in the package.
const all = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : all.push(relative(app, p)); } };
walk(app);
const leaks = all.filter((f) => /(^|[\\/])\.env|\.pem$|secrets|gemini-key|AI Note Taker|[\\/]media[\\/]|company-material|training-material|consent\.json|state\.json|\.jsonl$|NOTIQ-Report-|Activity-Recorder-/i.test(f));
if (leaks.length) throw new Error(`Refusing to package: ${leaks.join(', ')}`);
if (INCLUDE_KEY) {
  const env = existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : '';
  const key = /^GEMINI_API_KEY=\s*(\S+)\s*$/m.exec(env)?.[1];
  if (!key) throw new Error('--include-key: there is no GEMINI_API_KEY in .env');
  writeFileSync(join(app, 'gemini-key.txt'), `${key}\n`);
}

const outDir = join(root, 'dist', 'packages');
mkdirSync(outDir, { recursive: true });
const zip = join(outDir, `NOTIQ-Desktop-${pkg.version}${INCLUDE_KEY ? '-with-key' : ''}.zip`);
rmSync(zip, { force: true });
execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `Compress-Archive -Path '${app.replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal`], { stdio: 'inherit' });
if (INCLUDE_KEY) rmSync(join(app, 'gemini-key.txt'), { force: true });
console.log(`Wrote ${relative(root, zip)} (${(statSync(zip).size / 1e6).toFixed(1)} MB, Electron ${electronVersion})`);
