// Writes Markdown, Word and PDF exports of the demo notes to exports/ via the same code the server uses.
// Each demo section gets a frame screenshot taken locally from the generated demo video, as the players do.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getProvider, validateNotesDocument } from '../lib/notes/providers.mjs';
import { exportNotes } from '../lib/export/index.mjs';
import { launchChrome } from '../lib/chrome.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'exports');
mkdirSync(outDir, { recursive: true });

async function captureFrames(times) {
  const chrome = await launchChrome({ extraArgs: ['--allow-file-access-from-files'] });
  try {
    const page = await chrome.newPage({ width: 640, height: 360 });
    const html = join(root, 'tmp', 'frame-viewer.html');
    mkdirSync(dirname(html), { recursive: true });
    writeFileSync(html, `<!doctype html><body style="margin:0;background:#000"><video id="v" muted preload="auto" style="width:640px;height:360px;display:block" src="${pathToFileURL(join(root, 'generated', 'demo-lesson', 'lesson.webm')).href}"></video></body>`);
    await page.goto(pathToFileURL(html).href);
    await page.waitFor(`document.getElementById('v').readyState >= 2`, 20000);
    const out = [];
    for (const t of times) {
      await page.eval(`new Promise((r) => { const v = document.getElementById('v'); v.addEventListener('seeked', () => requestAnimationFrame(() => requestAnimationFrame(r)), { once: true }); v.currentTime = ${t}; })`);
      const { data } = await page.call('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
      out.push(`data:image/jpeg;base64,${data}`);
    }
    return out;
  } finally {
    await chrome.close();
  }
}

const lesson = JSON.parse(readFileSync(join(root, 'content', 'demo-lesson', 'lesson.json'), 'utf8'));
const generated = await getProvider('demo-prewritten', root).generateNotes({ lesson });
const frameTimes = generated.sections.map((s) => {
  const pointTimes = s.points.map((p) => p.t).filter(Number.isFinite);
  return Math.min(lesson.durationSec - 0.2, pointTimes.length ? Math.max(...pointTimes) + 1.5 : s.t + 2);
});
const frames = await captureFrames(frameTimes);
generated.sections = generated.sections.map((s, i) => ({ ...s, frame: { t: frameTimes[i], src: frames[i] } }));
// A sample learner note so the combined layout (learner + demo notes) is exercised.
const learnerNotes = [{ id: 'sample', t: 19.5, text: 'Sample learner note: check whether my loan is over 14 days.', createdAt: '2026-11-03T00:00:00Z' }];
const doc = validateNotesDocument({ ...generated, learnerNotes });
for (const format of ['md', 'docx', 'pdf']) {
  const file = await exportNotes(doc, format, { appUrl: 'http://127.0.0.1:4173/' });
  writeFileSync(join(outDir, file.filename), file.data);
  console.log(`wrote exports/${file.filename} (${file.data.length} bytes)`);
}
