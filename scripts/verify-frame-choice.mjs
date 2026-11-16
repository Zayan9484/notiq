// Checks that each AI section's picture is the frame the AI chose as showing the topic (with its one-line caption),
// or no picture when it found none (a face, a meme, a transition), instead of whichever frame is closest in time.
// NO external requests: local fake YouTube page and fake Gemini; exports are checked too.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chosenShot } from '../lib/ai/gemini.mjs';
import { launchChrome } from '../lib/chrome.mjs';
import { captureDownloads, exportFrom, markdownFrom, readZipEntry } from '../lib/testing/panel.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';
import { fmt } from '../shared/format.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4199;
const out = join(root, 'tmp', 'verify', 'frame-choice');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---- The backend's reading of the AI's choice (offline) ----------------------------------------
const seg = { start: 0, end: 30, frames: [{ t: 0.4 }, { t: 9.7 }, { t: 21.2 }] };
const shots = [
  chosenShot({ frame: 21.2, frameCaption: '  The checklist   slide ' }, seg),
  chosenShot({ frame: 9.6, frameCaption: '' }, seg),        // labelled times are rounded to 0.1 s
  chosenShot({ frame: -1, frameCaption: '' }, seg),
  chosenShot({ frame: 15, frameCaption: 'A frame that was never sent' }, seg),
  chosenShot({ frameCaption: 'no choice made' }, seg),
  chosenShot({ frame: 0.4 }, { ...seg, mode: 'meeting' }),
];
check('the backend keeps the chosen frame and caption, "none" for -1 or a frame it never sent, and no choice for meetings',
  JSON.stringify(shots.map((s) => s ?? String(s))) === JSON.stringify([{ t: 21.2, caption: 'The checklist slide' }, { t: 9.7 }, 'null', 'null', 'undefined', 'undefined']),
  JSON.stringify(shots.map((s) => s ?? String(s))));

// ---- End to end ---------------------------------------------------------------------------------
const tls = makeCert(join(root, 'tmp', 'certs-frame-choice'), ['www.youtube.com']);
const yt = await startFakeYouTube({ tls, video: join(root, 'generated', 'demo-lesson', 'lesson.webm') });
const gemini = await startFakeGemini();
const CAPTION = 'The laptop checklist slide, with the 14-day limit (test double)';
// First batch: the AI picks its LAST frame (not the one nearest the section start) and says what it shows.
// Second batch: the AI finds no frame that shows the topic.
gemini.pickFrame = (r) => (r.start < 1 ? { t: r.frameTimes.at(-1), caption: CAPTION } : { t: -1, caption: '' });
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root, stdio: 'pipe',
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com' },
});
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  extraArgs: [`--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${yt.port},MAP *.youtube.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND`, '--ignore-certificate-errors'],
});
try {
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'https://www.youtube.com/watch?v=AAA' });
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  const panel = await chrome.newPage({ width: 417, height: 900,
    url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  await captureDownloads(panel);
  const click = (sel) => panel.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);

  await click('#ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('input[name="consent-batch"][value="30"]');
  await click('#consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`document.querySelector('video').play()`);
  await page.waitFor(`document.querySelector('video').ended`, 70000);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 2`, 30000);
  await click('#ai-stop');
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility()`, 10000);
  await new Promise((r) => setTimeout(r, 2500));

  const segs = gemini.requests.filter((r) => r.kind === 'segment');
  check('Gemini is asked to choose each section\'s picture (or none) from the frames, each labelled with its time',
    segs.length === 2 && segs.every((r) => /Choose the picture for each section/.test(r.prompt) && /Never pick a frame only because it is close in time/.test(r.prompt)
      && r.frameTimes.length === r.frames.length && r.frameTimes.length >= 2), segs.map((r) => `${r.frameTimes.length} frames`).join(', '));

  const shown = await panel.eval(`[...document.querySelectorAll('.nd-section')].map((s) => {
    const fig = s.querySelector('.nd-frame');
    return { heading: s.querySelector('h3,h4,.nd-heading')?.textContent ?? '', picture: !!fig && !fig.hidden && !!fig.querySelector('img')?.src,
      jump: fig?.querySelector('.nd-frame-jump')?.title ?? '', caption: fig?.querySelector('.nd-frame-caption')?.textContent ?? '', alt: fig?.querySelector('img')?.alt ?? '' };
  })`);
  const chosen = segs[0].frameTimes.at(-1);
  const nearest = [...segs[0].frameTimes].sort((a, b) => a - b)[0];
  check('the first section shows the frame the AI chose (its last frame, not the one nearest in time)',
    shown[0]?.picture && shown[0].jump === `Jump to ${fmt(chosen)}` && fmt(chosen) !== fmt(nearest), `${shown[0]?.jump}; nearest would be ${fmt(nearest)}`);
  check('the AI\'s line on what the picture shows appears under it (and is its alt text)', shown[0]?.caption === CAPTION && shown[0].alt === CAPTION, shown[0]?.caption);
  check('a section where the AI found no fitting frame has notes but no picture', shown.length === 2 && !shown[1].picture && shown[1].caption === '',
    JSON.stringify(shown[1]));

  // Exports carry the same picture choice and caption.
  const md = await markdownFrom(panel);
  const docx = await exportFrom(panel, 'docx');
  const pdf = await exportFrom(panel, 'pdf');
  writeFileSync(join(out, 'notes.md'), md);
  for (const f of [docx, pdf]) writeFileSync(join(out, f.name), f.data);
  const frameImages = (md.match(/!\[Video frame at [^\]]*\]/g) ?? []).length;
  check('Markdown: one section picture, with its caption below it', frameImages === 1 && md.includes(`*${CAPTION}*`), `${frameImages} frame image(s)`);
  const xml = readZipEntry(docx.data, 'word/document.xml').toString('utf8');
  check('Word: the caption follows the picture (and is its description)', xml.includes(`>${CAPTION}<`) && xml.includes(`descr="${CAPTION}"`));
  const pdfText = execFileSync('python', ['-c', `
import sys, pypdfium2 as pdfium
pdf = pdfium.PdfDocument(sys.argv[1])
print(" ".join(pdf[i].get_textpage().get_text_bounded() for i in range(len(pdf))))`, join(out, pdf.name)], { encoding: 'utf8' });
  check('PDF: the caption is printed under the picture', pdfText.replace(/\s+/g, ' ').includes(CAPTION.replace(/\s+/g, ' ')));
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} frame-choice checks passed (local test double, no external requests). Files in ${out}`);
process.exit(failed ? 1 : 0);
