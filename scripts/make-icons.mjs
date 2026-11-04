// Renders extension/icons/cuenote.svg to the PNG sizes Chrome uses (toolbar, listing, store), with a
// transparent background, using headless Chrome. Also writes a toolbar-size preview on light and dark.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const iconsDir = join(root, 'extension', 'icons');
const svg = readFileSync(join(iconsDir, 'cuenote.svg'), 'utf8');
const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
const SIZES = [16, 24, 32, 48, 128];

const chrome = await launchChrome();
try {
  const page = await chrome.newPage({ width: 256, height: 256 });
  await page.call('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const size of SIZES) {
    await page.goto('data:text/html,' + encodeURIComponent(`<body style="margin:0;background:transparent"><img id="i" src="${src}" width="${size}" height="${size}" style="display:block"></body>`));
    await page.waitFor(`document.getElementById('i').complete`);
    writeFileSync(join(iconsDir, `cuenote-${size}.png`), await page.screenshot({ x: 0, y: 0, width: size, height: size }));
  }

  // Toolbar preview: the 16 px icon at 1x and 2x (32 px source) next to Chrome-like toolbar chips.
  const out = join(root, 'tmp', 'verify');
  mkdirSync(out, { recursive: true });
  // The icon sits straight on the toolbar; the round chip is how Chrome shows it on hover.
  const row = (bg, fg, hover, dpr) => `
    <div style="background:${bg};padding:8px 14px;display:flex;gap:18px;align-items:center;font:12px 'Segoe UI';color:${fg}">
      <img src="${src}" width="16" height="16">
      <span style="width:28px;height:28px;border-radius:50%;display:grid;place-items:center;background:${hover}"><img src="${src}" width="16" height="16"></span>
      <span>${dpr}x · toolbar ${bg} · hover</span>
    </div>`;
  for (const dpr of [1, 2]) {
    const preview = await chrome.newPage({ width: 260, height: 220 });
    await preview.call('Emulation.setDeviceMetricsOverride', { width: 260, height: 220, deviceScaleFactor: dpr, mobile: false });
    await preview.goto('data:text/html,' + encodeURIComponent(`<meta charset="utf-8"><body style="margin:0">${row('#ffffff', '#202124', '#e8eaed', dpr)}${row('#f1f3f4', '#202124', '#dadce0', dpr)}${row('#202124', '#e8eaed', '#3c3d40', dpr)}${row('#35363a', '#e8eaed', '#4a4b4f', dpr)}</body>`));
    await preview.waitFor(`[...document.images].every((i) => i.complete)`);
    writeFileSync(join(out, `icon-toolbar-${dpr}x.png`), await preview.screenshot());
    await preview.close();
  }
} finally {
  await chrome.close();
}
console.log(`Wrote ${SIZES.map((s) => `cuenote-${s}.png`).join(', ')} and toolbar previews in tmp/verify/`);
