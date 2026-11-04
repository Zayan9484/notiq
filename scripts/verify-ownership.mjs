// Checks that notes stay with the video they came from, with NO external requests (fake YouTube page and test
// double). A plays to its end with AI notes on; its last batch is answered late (held back by the test double)
// while YouTube autoplays B, whose title follows the URL 1.5 s late, as on YouTube. Then Back to A.
// A's late notes and diagram must land on A; B's notes saved earlier must stay untouched. A's exports are checked
// for their file name, title, timestamp links and content.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';
import { captureDownloads, exportFrom, readZipEntry } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tmp', 'verify', 'ownership');
mkdirSync(out, { recursive: true });
const PORT = 4199;
const TITLE_A = 'Fake training video AAA';
const TITLE_B = 'Fake training video BBB';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Compares stored values regardless of key order (chrome.storage returns keys sorted).
const same = (a, b) => JSON.stringify(a, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v))
  === JSON.stringify(b, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const tls = makeCert(join(root, 'tmp', 'certs-ownership'), ['www.youtube.com']);
const yt = await startFakeYouTube({ tls, video: join(root, 'generated', 'demo-lesson', 'lesson.webm') });
const gemini = await startFakeGemini();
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
  await page.eval(`window.__titleLagMs = 1500`);
  const panel = await chrome.newPage({ width: 417, height: 1000, url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const title = () => panel.eval(`document.getElementById('target-status').textContent`);
  const stored = (kind, id) => panel.eval(`chrome.storage.local.get('${kind}:youtube:${id}').then((r) => r['${kind}:youtube:${id}'] ?? null)`);
  const shown = () => panel.eval(`({
    headings: [...document.querySelectorAll('.nd-section .nd-heading-text')].map((h) => h.textContent),
    frames: [...document.querySelectorAll('.nd-section')].map((s) => !!s.querySelector('.nd-frame img')?.src && s.querySelector('.nd-frame').checkVisibility()),
    mine: [...document.querySelectorAll('.nd-learner .learner-text')].map((p) => p.textContent),
    seeks: [...document.querySelectorAll('.nd-section .timestamp')].map((b) => Number(b.dataset.seek)),
    diagram: document.getElementById('diagram-card').checkVisibility(),
  })`);

  // B already has notes from an earlier visit; they must survive everything below.
  const B_AI = { sections: [{ id: 'b-sec', t: 3, heading: 'B section saved earlier', points: [{ text: 'B point', tag: 'Tip', t: 3 }] }],
    diagram: null, generatedBy: { label: 'TEST DOUBLE', simulated: true } };
  const B_MINE = [{ id: 'b-note', t: 5, text: 'B note written earlier', createdAt: '2026-11-01T10:00:00.000Z' }];
  await panel.eval(`chrome.storage.local.set({ 'ai:youtube:BBB': ${JSON.stringify(B_AI)}, 'learner:youtube:BBB': ${JSON.stringify(B_MINE)} })`);
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '15'; s.dispatchEvent(new Event('change')); })()`);

  // On A: a note of my own, then AI notes from 24 s to the end.
  await page.eval(`document.querySelector('video').currentTime = 8`);
  await click('add-note');
  await panel.waitFor(`!document.getElementById('note-editor').hidden`);
  await panel.eval(`document.getElementById('note-text').value = 'A note: the approval rule'; document.getElementById('note-editor').requestSubmit()`);
  await panel.waitFor(`[...document.querySelectorAll('.nd-learner .learner-text')].some((p) => p.textContent === 'A note: the approval rule')`);

  // A's last batch (from about 39 s) is answered 8 s late.
  gemini.delay = (r) => (r.kind === 'segment' && r.start >= 38 ? 8000 : 0);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 24; return v.play(); })()`);
  await page.waitFor(`document.querySelector('video').ended`, 40000);

  // Autoplay: YouTube moves straight on to B in the same tab; its title appears 1.5 s after the URL.
  await page.eval(`window.__navigate('BBB', '${TITLE_B}'); document.querySelector('video').play()`);
  const titlesSeen = new Set();
  const watchTitles = setInterval(() => title().then((t) => titlesSeen.add(t)).catch(() => {}), 100);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${TITLE_B}'`, 15000);
  await sleep(500);
  const late = gemini.requests.find((r) => r.kind === 'segment' && r.start >= 38);
  check('A\'s final batch was sent and is still unanswered when the panel shows B', !!late && !late.answered,
    late ? `batch ${late.start.toFixed(1)}–${late.end.toFixed(1)}s pending` : 'no final batch');
  const onB = await shown();
  check('B shows its own title and its notes saved earlier, nothing of A',
    onB.headings.join('|') === 'B section saved earlier' && onB.mine.join('|') === 'B note written earlier', JSON.stringify(onB.headings.concat(onB.mine)));

  await panel.waitFor('true');
  for (let i = 0; i < 150 && !late?.answered; i++) await sleep(100);
  await sleep(2000);
  clearInterval(watchTitles);
  const lateHeading = `[TEST DOUBLE] ${late.start}-${late.end}s`;
  const aiA = await stored('ai', 'AAA');
  const aiB = await stored('ai', 'BBB');
  check('the late answer is saved under A (with A\'s title and URL), not under B',
    aiA.sections.some((s) => s.heading === lateHeading) && aiA.video?.lessonTitle === TITLE_A && aiA.video?.sourceUrl === 'https://www.youtube.com/watch?v=AAA'
    && !aiB.sections.some((s) => s.heading.startsWith('[TEST DOUBLE]')), `A: ${aiA.sections.map((s) => s.heading).join(', ')}`);
  check('B\'s notes saved earlier are unchanged (AI notes and my notes)',
    same(aiB.sections, B_AI.sections) && same(await stored('learner', 'BBB'), B_MINE),
    JSON.stringify({ ai: aiB.sections, mine: await stored('learner', 'BBB') }).slice(0, 300));
  const stillB = await shown();
  check('the panel showing B did not pick up A\'s late notes', !stillB.headings.includes(lateHeading) && await title() === TITLE_B);
  check('the panel never showed A\'s title for B while B\'s title was loading', [...titlesSeen].every((t) => t === TITLE_A || t === TITLE_B),
    [...titlesSeen].join(' → '));

  // Back to A: its title, notes, screenshots and timestamps come back.
  await page.eval(`history.back()`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${TITLE_A}'`, 15000);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 2`);
  const onA = await shown();
  check('Back to A restores A\'s title, AI notes (incl. the late one), screenshots and my note',
    onA.headings.includes(lateHeading) && onA.headings.length === aiA.sections.length && onA.frames.every(Boolean)
    && onA.mine.includes('A note: the approval rule') && !onA.headings.includes('B section saved earlier'),
    `${onA.headings.length} sections, ${onA.frames.filter(Boolean).length} frames, mine: ${onA.mine.join('|')}`);
  check('A\'s timestamps point at A\'s own moments', onA.seeks.length >= onA.headings.length && onA.seeks.every((t) => t >= 24 && t <= 45),
    onA.seeks.map((t) => t.toFixed(1)).join(', '));

  // Exports of A: file name, title, links and content are A's.
  await captureDownloads(panel);
  // Markdown comes as a .zip: A's frame screenshots travel with it.
  const md = await exportFrom(panel, 'md', 'zip');
  const docx = await exportFrom(panel, 'docx');
  const pdf = await exportFrom(panel, 'pdf');
  for (const f of [md, docx, pdf]) writeFileSync(join(out, f.name), f.data);
  const mdText = readZipEntry(md.data, 'fake-training-video-aaa-notes.md')?.toString('utf8') ?? '';
  const docXml = readZipEntry(docx.data, 'word/document.xml').toString('utf8');
  const docRels = readZipEntry(docx.data, 'word/_rels/document.xml.rels').toString('utf8');
  const pdfText = execFileSync('python', ['-c',
    'import sys,pypdfium2 as p; d=p.PdfDocument(sys.argv[1]); print("\\n".join(d[i].get_textpage().get_text_bounded() for i in range(len(d))))',
    join(out, pdf.name)], { encoding: 'utf8' });
  check('export file names are A\'s', [md, docx, pdf].map((f) => f.name).join(', ') === 'fake-training-video-aaa-notes.zip, fake-training-video-aaa-notes.docx, fake-training-video-aaa-notes.pdf',
    [md, docx, pdf].map((f) => f.name).join(', '));
  check('Markdown: A\'s title, A\'s links, the late notes and my note; nothing of B',
    mdText.startsWith(`# ${TITLE_A} — Notes`) && mdText.includes('https://www.youtube.com/watch?v=AAA&t=') && mdText.includes(lateHeading)
    && mdText.includes('A note: the approval rule') && !/BBB|B section saved earlier|B note written earlier/.test(mdText));
  check('Word: A\'s title, links to A, the late notes and frames; nothing of B',
    docXml.includes(TITLE_A) && docRels.includes('watch?v=AAA&amp;t=') && !docRels.includes('BBB') && docXml.includes(lateHeading.replace(/&/g, '&amp;'))
    && /media\/image\d+\.jpeg/.test(docRels) && !/BBB|B section saved earlier/.test(docXml));
  check('PDF: A\'s title, the late notes and my note; nothing of B',
    pdfText.includes(TITLE_A) && pdfText.includes(lateHeading) && pdfText.includes('A note: the approval rule') && !/BBB|B section saved earlier/.test(pdfText));

  // A diagram answered late: Stop on A, the diagram request is held back while I click through to B.
  gemini.delay = (r) => (r.kind === 'diagram' ? 6000 : 0);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 30; return v.play(); })()`);
  await page.waitFor(`document.querySelector('video').currentTime >= 36`, 20000);
  await click('ai-stop');
  await page.waitFor('true');
  for (let i = 0; i < 100 && !gemini.requests.some((r) => r.kind === 'diagram' && !r.answered); i++) await sleep(100);
  const diagramReq = gemini.requests.find((r) => r.kind === 'diagram' && !r.answered);
  await page.eval(`window.__navigate('BBB', '${TITLE_B}')`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${TITLE_B}'`, 15000);
  for (let i = 0; i < 100 && !diagramReq?.answered; i++) await sleep(100);
  await sleep(1500);
  check('a diagram answered after moving to B is saved to A only',
    !!diagramReq && (await stored('ai', 'AAA')).diagram?.source?.startsWith('flowchart') && !(await stored('ai', 'BBB')).diagram && !(await shown()).diagram);
  await page.eval(`history.back()`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${TITLE_A}'`, 15000);
  await panel.waitFor(`document.getElementById('diagram-card').checkVisibility()`, 5000).catch(() => {});
  check('Back on A, the diagram is shown with A\'s notes', (await shown()).diagram);
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} video-ownership checks passed (local test double, no external requests). Exports in ${out}`);
process.exit(failed ? 1 : 0);
