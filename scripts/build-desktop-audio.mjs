// Builds desktop/bin/NotiqAudio.exe (the desktop app's recorder of the PC's own sound) from
// desktop/native/NotiqAudio.cs with the C# compiler that ships with Windows (.NET Framework 4). Nothing is downloaded.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'desktop', 'native', 'NotiqAudio.cs');
const out = join(root, 'desktop', 'bin', 'NotiqAudio.exe');

export function buildDesktopAudio({ force = false } = {}) {
  if (!force && existsSync(out) && statSync(out).mtimeMs >= statSync(src).mtimeMs) return out;
  const windir = process.env.WINDIR ?? 'C:/Windows';
  const csc = ['Framework64', 'Framework'].map((f) => join(windir, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((p) => existsSync(p));
  if (!csc) throw new Error('The .NET Framework 4 C# compiler (csc.exe) was not found.');
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(csc, ['/nologo', '/target:exe', '/optimize+', '/platform:anycpu', `/out:${out}`, src], { stdio: 'inherit' });
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(`Built ${buildDesktopAudio({ force: process.argv.includes('--force') })}`);
}
