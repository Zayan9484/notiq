// Packages CueNote for distribution (local only; nothing is uploaded).
//
// Employee package (for IT): node scripts/package-extension.mjs --backend https://cuenote.example.com
//   dist/packages/cuenote-<version>-employee-<host>.crx   signed with the key in secrets/ (self-hosting via Chrome policy)
//   dist/packages/cuenote-<version>-employee-<host>.zip   for a private Chrome Web Store listing (store manages the key)
//   dist/packages/updates.xml                              update manifest for self-hosting (fill in the codebase URL)
//   dist/packages/package-info.json                        extension ID, sign-in redirect URI, checksums
// Developer package (load unpacked on this PC): node scripts/package-extension.mjs --profile developer
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findChrome } from '../lib/chrome.mjs';
import { zip } from '../lib/export/zip.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'employee' },
    backend: { type: 'string' },
    'key-file': { type: 'string', default: 'secrets/cuenote-extension.pem' },
    out: { type: 'string', default: 'dist/packages' },
  },
});
const out = resolve(root, values.out);
mkdirSync(out, { recursive: true });
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function zipDir(dir, file, { dropKey = false } = {}) {
  const entries = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else {
        let data = readFileSync(p);
        const rel = relative(dir, p).split('\\').join('/');
        if (dropKey && rel === 'manifest.json') {
          const m = JSON.parse(data);
          delete m.key; // the Chrome Web Store assigns and keeps its own key
          data = Buffer.from(JSON.stringify(m, null, 2) + '\n');
        }
        entries.push({ name: rel, data });
      }
    }
  };
  walk(dir);
  writeFileSync(file, zip(entries));
}

if (values.profile === 'developer') {
  const build = join(root, 'dist', 'package-build', 'developer');
  execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--profile', 'developer', '--out', relative(root, build)], { stdio: 'inherit' });
  const version = JSON.parse(readFileSync(join(build, 'manifest.json'), 'utf8')).version;
  const file = join(out, `cuenote-${version}-developer.zip`);
  zipDir(build, file);
  console.log(`Wrote ${relative(root, file)} (unzip, then Load unpacked in chrome://extensions)`);
  process.exit(0);
}

if (!values.backend) throw new Error('The employee package needs the company backend: --backend https://cuenote.example.com');
const keyFile = resolve(root, values['key-file']);
if (!existsSync(keyFile)) {
  // The signing key fixes the extension ID. Keep it secret and backed up (secrets/ is git-ignored).
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log(`Created a new signing key at ${relative(root, keyFile)} — keep it private and backed up; it fixes the extension ID.`);
}
const build = join(root, 'dist', 'package-build', 'employee');
const log = execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--profile', 'employee', '--backend', values.backend,
  '--key-file', keyFile, '--out', relative(root, build)], { encoding: 'utf8' });
const extensionId = /extension ID ([a-p]{32})/.exec(log)[1];
const manifest = JSON.parse(readFileSync(join(build, 'manifest.json'), 'utf8'));
const host = new URL(values.backend).hostname;
const base = `cuenote-${manifest.version}-employee-${host}`;

// Signed CRX for self-hosting, using Chrome's own packer.
const packProfile = join(root, 'dist', 'package-build', 'chrome-profile');
rmSync(`${build}.crx`, { force: true });
execFileSync(findChrome(), [`--pack-extension=${build}`, `--pack-extension-key=${keyFile}`, `--user-data-dir=${packProfile}`, '--no-message-box', '--no-first-run'], { stdio: 'ignore' });
rmSync(packProfile, { recursive: true, force: true });
const crx = join(out, `${base}.crx`);
renameSync(`${build}.crx`, crx);
const zipFile = join(out, `${base}.zip`);
zipDir(build, zipFile, { dropKey: true });

writeFileSync(join(out, 'updates.xml'), `<?xml version='1.0' encoding='UTF-8'?>
<!-- Self-hosted update manifest for CueNote. Replace CODEBASE_URL with where IT hosts the .crx (HTTPS). -->
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${extensionId}'>
    <updatecheck codebase='CODEBASE_URL/${base}.crx' version='${manifest.version}' />
  </app>
</gupdate>
`);
const info = {
  name: manifest.name,
  version: manifest.version,
  profile: 'employee',
  backend: new URL(values.backend).origin,
  extensionId,
  signInRedirectUri: `https://${extensionId}.chromiumapp.org/cuenote`,
  extensionOrigin: `chrome-extension://${extensionId}`,
  files: {
    [`${base}.crx`]: { sha256: sha256(crx), use: 'Self-hosting via Chrome policy (ExtensionInstallForcelist + updates.xml)' },
    [`${base}.zip`]: { sha256: sha256(zipFile), use: 'Upload to a private/unlisted Chrome Web Store listing (store assigns its own ID)' },
  },
  builtAt: new Date().toISOString(),
};
writeFileSync(join(out, 'package-info.json'), JSON.stringify(info, null, 2) + '\n');
console.log(`Wrote ${relative(root, crx)}, ${relative(root, zipFile)}, updates.xml and package-info.json\nExtension ID ${extensionId}; sign-in redirect ${info.signInRedirectUri}`);
