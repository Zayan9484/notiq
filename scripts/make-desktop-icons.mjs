// Renders the NOTIQ app icon to the PNG sizes Windows uses (taskbar, tray, title bars, shortcuts, Start menu, the
// floating button) with a transparent background, using headless Chrome, and writes app.ico (all sizes in one file,
// used for the window icons and the exe). Sizes up to 32 px use notiq-app-small.svg (bolder lines, solid nodes: the
// thin lines blur together that small); larger ones use notiq-app.svg (the mark from the supplied reference). Also writes a preview of the small sizes
// on a light and a dark taskbar to tmp/verify/desktop-icon-preview.png.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'desktop', 'ui', 'icons');
const svg = (name) => `data:image/svg+xml;base64,${readFileSync(join(dir, name)).toString('base64')}`;
const full = svg('notiq-app.svg');
const small = svg('notiq-app-small.svg');
const srcFor = (size) => (size <= 32 ? small : full);
export const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 256];

const chrome = await launchChrome();
try {
  const page = await chrome.newPage({ width: 256, height: 256 });
  await page.call('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const size of SIZES) {
    await page.goto('data:text/html,' + encodeURIComponent(`<body style="margin:0;background:transparent"><img id="i" src="${srcFor(size)}" width="${size}" height="${size}" style="display:block"></body>`));
    await page.waitFor(`document.getElementById('i').complete`);
    writeFileSync(join(dir, `app-${size}.png`), await page.screenshot({ x: 0, y: 0, width: size, height: size }));
  }
  const preview = await chrome.newPage({ width: 520, height: 120 });
  const row = (bg) => `<div style="background:${bg};padding:10px 14px;display:flex;gap:18px;align-items:center">${[16, 24, 32, 48, 64].map((s) => `<img src="${srcFor(s)}" width="${s}" height="${s}">`).join('')}</div>`;
  await preview.goto('data:text/html,' + encodeURIComponent(`<body style="margin:0">${row('#f3f3f3')}${row('#202020')}</body>`));
  await preview.waitFor(`[...document.images].every((i) => i.complete)`);
  mkdirSync(join(root, 'tmp', 'verify'), { recursive: true });
  writeFileSync(join(root, 'tmp', 'verify', 'desktop-icon-preview.png'), await preview.screenshot());
} finally {
  await chrome.close();
}

// app.ico: PNG-in-ICO with every size (256 is written as 0), so Windows picks the right one for each place.
const pngs = ICO_SIZES.map((s) => readFileSync(join(dir, `app-${s}.png`)));
const header = Buffer.alloc(6 + 16 * pngs.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
let offset = header.length;
pngs.forEach((png, i) => {
  const e = 6 + i * 16;
  header.writeUInt8(ICO_SIZES[i] >= 256 ? 0 : ICO_SIZES[i], e); header.writeUInt8(ICO_SIZES[i] >= 256 ? 0 : ICO_SIZES[i], e + 1);
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(png.length, e + 8); header.writeUInt32LE(offset, e + 12);
  offset += png.length;
});
writeFileSync(join(dir, 'app.ico'), Buffer.concat([header, ...pngs]));
console.log(`Wrote ${SIZES.map((s) => `app-${s}.png`).join(', ')} and app.ico in desktop/ui/icons, and tmp/verify/desktop-icon-preview.png`);
