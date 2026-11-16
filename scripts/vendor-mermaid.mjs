// Copies an already-installed Mermaid (MIT) build into vendor/ without downloading anything.
// Search order: MERMAID_JS env var, local node_modules, then known app installs on this machine.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dest = join(root, 'vendor', 'mermaid');
const local = join(homedir(), 'AppData', 'Local', 'Programs');
const candidates = [
  process.env.MERMAID_JS && dirname(dirname(process.env.MERMAID_JS)),
  join(root, 'node_modules', 'mermaid'),
  join(local, 'Antigravity', 'resources', 'app', 'node_modules', 'mermaid'),
].filter(Boolean);

const pkgDir = candidates.find((d) => existsSync(join(d, 'dist', 'mermaid.min.js')));
if (!pkgDir) {
  console.error('No local Mermaid build found. Set MERMAID_JS to a mermaid.min.js path, or (after approval) run: npm install mermaid');
  process.exit(1);
}
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
if (pkg.license !== 'MIT') throw new Error(`Unexpected Mermaid license: ${pkg.license}`);
mkdirSync(dest, { recursive: true });
copyFileSync(join(pkgDir, 'dist', 'mermaid.min.js'), join(dest, 'mermaid.min.js'));
copyFileSync(join(pkgDir, 'LICENSE'), join(dest, 'LICENSE'));
console.log(`Vendored mermaid ${pkg.version} (${pkg.license}) from ${pkgDir}`);
