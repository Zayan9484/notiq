// Records a 1080p test video of two slides with small text (original content, made locally in headless Chrome),
// used to check that screenshots in Word and PDF exports keep slide text readable.
// Writes generated/test-slide/slide-1080p.webm (git-ignored) and a lossless PNG of slide 1 for comparison.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { setWebmDuration } from '../lib/webm.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'generated', 'test-slide');
mkdirSync(outDir, { recursive: true });
const SECONDS = 8;

const drawSlides = `
const SLIDES = [
  { title: 'Loaner laptop checklist', points: [
      'Book the laptop at least 2 working days before pickup.',
      'Bring your staff badge; the IT desk scans it at handover.',
      'Report damage within 24 hours using form IT-12.',
    ],
    table: [['Loan length', 'Approval', 'Form'], ['Up to 7 days', 'None', '—'], ['8–14 days', 'Team lead', 'IT-7'], ['Over 14 days', 'Manager', 'IT-7 + IT-9']],
    small: 'Small print: laptops not returned by 17:00 on the due date are locked remotely. Extensions need form IT-7 signed again.' },
  { title: 'Returning the laptop', points: [
      'Sign out of every account and remove personal files.',
      'Return the charger and the sleeve with the laptop.',
      'Ask the IT desk for a return receipt (reference starts with RT-).',
    ],
    table: [['Item', 'Check', 'Who'], ['Charger', 'Model matches', 'IT desk'], ['Sleeve', 'No tears', 'IT desk'], ['Data', 'Wiped', 'You, then IT']],
    small: 'Small print: a missing charger is charged to your cost centre (code CC-4471). Receipts are e-mailed within 1 hour.' },
];
function draw(ctx, slide, n) {
  const W = 1920, H = 1080;
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#1d4ed8'; ctx.fillRect(0, 0, W, 120);
  ctx.fillStyle = '#ffffff'; ctx.font = '600 56px Segoe UI, sans-serif'; ctx.fillText(slide.title, 80, 82);
  ctx.font = '22px Segoe UI, sans-serif'; ctx.fillText('TEST SLIDE ' + n + ' / 2 · original content · 1920×1080', 1380, 76);
  ctx.fillStyle = '#111827'; ctx.font = '34px Segoe UI, sans-serif';
  slide.points.forEach((p, i) => { ctx.fillText('•  ' + p, 90, 220 + i * 64); });
  ctx.font = '26px Segoe UI, sans-serif';
  slide.table.forEach((row, r) => row.forEach((cell, c) => {
    const x = 90 + c * 420, y = 470 + r * 58;
    ctx.fillStyle = r === 0 ? '#e0e7ff' : '#f8fafc'; ctx.fillRect(x, y, 410, 52);
    ctx.fillStyle = '#111827'; ctx.font = (r === 0 ? '600 ' : '') + '26px Segoe UI, sans-serif'; ctx.fillText(cell, x + 16, y + 35);
  }));
  ctx.fillStyle = '#374151'; ctx.font = '20px Segoe UI, sans-serif'; ctx.fillText(slide.small, 90, 800);
  ctx.font = '16px Segoe UI, sans-serif'; ctx.fillText('Footnote (16 px): figures are for testing CueNote screenshots only and describe no real policy.', 90, 1030);
}
window.recordSlides = async (seconds) => {
  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  draw(ctx, SLIDES[0], 1);
  const stream = canvas.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 8_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((r) => { rec.onstop = r; });
  rec.start(500);
  const t0 = performance.now();
  await new Promise((resolve) => {
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      draw(ctx, SLIDES[t < seconds / 2 ? 0 : 1], t < seconds / 2 ? 1 : 2);
      if (t >= seconds) return resolve();
      requestAnimationFrame(tick);
    };
    tick();
  });
  rec.stop();
  await done;
  const buf = new Uint8Array(await new Blob(chunks).arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  draw(ctx, SLIDES[0], 1);
  return { base64: btoa(s), png: canvas.toDataURL('image/png').split(',')[1] };
};`;

const chrome = await launchChrome();
try {
  const page = await chrome.newPage({ width: 1920, height: 1080 });
  await page.goto('data:text/html,' + encodeURIComponent('<body style="margin:0"><canvas id="c" width="1920" height="1080"></canvas></body>'));
  await page.eval(drawSlides + ';0');
  console.log(`recording ${SECONDS}s of 1080p slides in real time...`);
  const result = await page.eval(`recordSlides(${SECONDS})`);
  const webm = setWebmDuration(Buffer.from(result.base64, 'base64'), SECONDS * 1000);
  writeFileSync(join(outDir, 'slide-1080p.webm'), webm);
  writeFileSync(join(outDir, 'slide-1-source.png'), Buffer.from(result.png, 'base64'));
  console.log(`wrote generated/test-slide/slide-1080p.webm (${(webm.length / 1e6).toFixed(2)} MB)`);
} finally {
  await chrome.close();
}
