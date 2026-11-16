// Builds desktop/bin/NotiqProbe.exe (NOTIQ's Windows readings for activity insights) from activity/native/NotiqProbe.cs
// with the C# compiler that ships with Windows (.NET Framework 4). Nothing is downloaded. A windowed program with no
// window (/target:winexe), so it never shows a console; NOTIQ reads its standard output.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'activity', 'native', 'NotiqProbe.cs');
export const PROBE = join(root, 'desktop', 'bin', 'NotiqProbe.exe');

export function buildActivityProbe({ force = false } = {}) {
  if (!force && existsSync(PROBE) && statSync(PROBE).mtimeMs >= statSync(src).mtimeMs) return PROBE;
  const windir = process.env.WINDIR ?? 'C:/Windows';
  const csc = ['Framework64', 'Framework'].map((f) => join(windir, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((p) => existsSync(p));
  if (!csc) throw new Error('The .NET Framework 4 C# compiler (csc.exe) was not found.');
  mkdirSync(dirname(PROBE), { recursive: true });
  execFileSync(csc, ['/nologo', '/target:winexe', '/optimize+', '/platform:anycpu', '/warnaserror+',
    '/r:System.Windows.Forms.dll', '/r:System.Web.Extensions.dll', `/out:${PROBE}`, src], { stdio: 'inherit' });
  return PROBE;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(`Built ${buildActivityProbe({ force: process.argv.includes('--force') })}`);
}
