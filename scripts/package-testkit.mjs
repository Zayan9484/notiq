// Packages the CueNote test kit for colleagues (local only; nothing is uploaded):
//   dist/packages/CueNote-TestKit-<version>.zip
//     CueNote.exe           double-click (CueNote icon): installs CueNote on the PC, starts the server in the background
//                           and opens Chrome with the extension (kit/CueNote.cs, built with Windows' own C# compiler;
//                           runs kit/launcher.mjs)
//     CueNote Background.exe  windowless: starts the server at Windows sign-in (kit/CueNoteBackground.cs)
//     READ ME FIRST.html    one-page guide
//     runtime/node.exe      this PC's Node runtime (MIT), so nothing has to be installed
//     app/                  server, extension (fixed ID), shared code, Mermaid
// No Gemini key, .env, secrets or media are included: each colleague enters their own key on first run.
// --include-key: the owner's choice to share their own key with colleagues. GEMINI_API_KEY from .env goes into
// gemini-key.txt next to CueNote.exe (never printed), and the zip is named ...-with-key.zip so the two can't be mixed up.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const INCLUDE_KEY = process.argv.includes('--include-key');
const kit = join(root, 'dist', 'testkit', 'CueNote-TestKit');
rmSync(kit, { recursive: true, force: true });
mkdirSync(join(kit, 'app'), { recursive: true });
mkdirSync(join(kit, 'runtime'), { recursive: true });

// The extension: developer build for the kit's local server, with its own key so the ID (and saved notes) never change.
const keyFile = join(root, 'secrets', 'cuenote-testkit.pem');
if (!existsSync(keyFile)) {
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
}
const log = execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--profile', 'developer', '--backend', 'http://127.0.0.1:4173',
  '--key-file', keyFile, '--out', relative(root, join(kit, 'app', 'extension'))], { encoding: 'utf8' });
const extensionId = /extension ID ([a-p]{32})/.exec(log)?.[1];

// The server and what it needs.
for (const item of ['server.mjs', 'package.json', 'lib', 'shared', 'app', 'content', 'vendor']) {
  cpSync(join(root, item), join(kit, 'app', item), { recursive: true });
}
cpSync(join(root, 'kit', 'launcher.mjs'), join(kit, 'app', 'launcher.mjs'));
// Fallback if a PC does not allow the .exe: the same start as a plain script, inside app\.
cpSync(join(root, 'kit', 'Start CueNote.cmd'), join(kit, 'app', 'Start CueNote.cmd'));
cpSync(join(root, 'kit', 'READ ME FIRST.html'), join(kit, 'READ ME FIRST.html'));
cpSync(process.execPath, join(kit, 'runtime', 'node.exe'));
const nodeLicense = join(dirname(process.execPath), 'LICENSE');
if (existsSync(nodeLicense)) cpSync(nodeLicense, join(kit, 'runtime', 'NODE-LICENSE.txt'));

// A Windows icon for the desktop shortcut, from the extension's own PNG icons (PNG-in-ICO).
const sizes = [16, 32, 48, 128];
const pngs = sizes.map((s) => readFileSync(join(root, 'extension', 'icons', `cuenote-${s}.png`)));
const header = Buffer.alloc(6 + 16 * pngs.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
let offset = header.length;
pngs.forEach((png, i) => {
  const e = 6 + i * 16;
  header.writeUInt8(sizes[i] >= 256 ? 0 : sizes[i], e); header.writeUInt8(sizes[i] >= 256 ? 0 : sizes[i], e + 1);
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(png.length, e + 8); header.writeUInt32LE(offset, e + 12);
  offset += png.length;
});
writeFileSync(join(kit, 'app', 'cuenote.ico'), Buffer.concat([header, ...pngs]));

// CueNote.exe with that icon, compiled by the C# compiler that ships with Windows (nothing downloaded).
const windir = process.env.WINDIR ?? 'C:/Windows';
const csc = ['Framework64', 'Framework'].map((f) => join(windir, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((p) => existsSync(p));
if (!csc) throw new Error('The .NET Framework 4 C# compiler (csc.exe) was not found.');
execFileSync(csc, ['/nologo', '/target:exe', '/optimize+', `/win32icon:${join(kit, 'app', 'cuenote.ico')}`,
  `/out:${join(kit, 'CueNote.exe')}`, join(root, 'kit', 'CueNote.cs')], { stdio: 'inherit' });
// The windowless starter for the background server (at Windows sign-in).
execFileSync(csc, ['/nologo', '/target:winexe', '/optimize+', `/win32icon:${join(kit, 'app', 'cuenote.ico')}`,
  `/out:${join(kit, 'CueNote Background.exe')}`, join(root, 'kit', 'CueNoteBackground.cs')], { stdio: 'inherit' });

// Nothing secret may travel in the kit.
const all = [];
const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : all.push(relative(kit, p)); } };
walk(kit);
const leaks = all.filter((f) => /(^|[\\/])\.env|\.pem$|secrets|gemini-key|AI Note Taker|[\\/]media[\\/]/i.test(f));
if (leaks.length) throw new Error(`Refusing to package: ${leaks.join(', ')}`);
if (INCLUDE_KEY) {
  const env = existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : '';
  const key = /^GEMINI_API_KEY=\s*(\S+)\s*$/m.exec(env)?.[1];
  if (!key) throw new Error('--include-key: there is no GEMINI_API_KEY in .env');
  writeFileSync(join(kit, 'gemini-key.txt'), `${key}\n`);
  all.push('gemini-key.txt');
}

const outDir = join(root, 'dist', 'packages');
mkdirSync(outDir, { recursive: true });
const zip = join(outDir, `CueNote-TestKit-${version}${INCLUDE_KEY ? '-with-key' : ''}.zip`);
rmSync(zip, { force: true });
execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `Compress-Archive -Path '${kit.replace(/'/g, "''")}' -DestinationPath '${zip.replace(/'/g, "''")}' -CompressionLevel Optimal`], { stdio: 'inherit' });
console.log(`Wrote ${relative(root, zip)} (${(statSync(zip).size / 1e6).toFixed(1)} MB, ${all.length} files), extension ID ${extensionId}`);
