// Checks CueNote in a Demo Moodle lesson, with NO external requests: Chrome resolves lms.example.test and
// www.youtube.com to local servers (the real LMS is never contacted), and AI calls go to the local test double.
// The lesson page holds an H5P interactive video: an about:blank frame with H5P's controls and an overlay, and a
// nested YouTube embed player driven over postMessage. H5P pauses the video at a checkpoint (10 s).
// Covers: permissions scoped to the LMS and player hosts; panel commands reaching the embedded video; note
// pause/resume around a checkpoint; timestamp seeking; screenshots of the video frame only; notes keyed by
// activity + video across navigation and Back; exports linking back to the activity; AI off on the LMS until
// approved, and AI routing through the embedded player once approved (test double only).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeMoodle, startFakeYouTube } from '../lib/testing/fakes.mjs';
import { captureDownloads, exportFrom, readZipEntry } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tmp', 'verify', 'lms');
mkdirSync(out, { recursive: true });
const PORT = 4199;
const LMS = 'https://lms.example.test';
const A = { id: '1001', title: 'Practice lesson', videoId: 'GEMWS24' };
const B = { id: '1002', title: 'Reviewing a lesson', videoId: 'NBLM25' };
const activityUrl = (a) => `${LMS}/moodle/mod/hvp/view.php?id=${a.id}`;
const keyOf = (a) => `lms:lms.example.test/moodle/mod/hvp/view.php?id=${a.id}|youtube:${a.videoId}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const videoTitles = { [A.videoId]: 'Master NEW Gemini in 33 Minutes (fake)', [B.videoId]: 'NotebookLM deep dive (fake)' };
const yt = await startFakeYouTube({ tls: makeCert(join(root, 'tmp', 'certs-lms-yt'), ['www.youtube.com']),
  video: join(root, 'generated', 'demo-lesson', 'lesson.webm'), title: (id) => videoTitles[id] ?? `Fake training video ${id}` });
const moodle = await startFakeMoodle({ tls: makeCert(join(root, 'tmp', 'certs-lms'), ['lms.example.test', 'partner.example.test']),
  activities: { [A.id]: A, [B.id]: B } });
const gemini = await startFakeGemini();
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
let server = null;
const serverLog = [];
async function startServer(allowedSites) {
  server?.kill();
  await sleep(300);
  server = spawn(process.execPath, ['server.mjs'], {
    cwd: root, stdio: 'pipe',
    env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: allowedSites },
  });
  server.stdout.on('data', (d) => serverLog.push(d.toString()));
  await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));
}
// The real default: AI only on YouTube, so AI stays off in the LMS until someone adds it to ALLOWED_SITES.
await startServer('youtube.com');

const manifest = JSON.parse(readFileSync(join(root, 'dist', 'extension-test', 'manifest.json'), 'utf8'));
const allMatches = [...manifest.host_permissions, ...manifest.content_scripts.flatMap((c) => c.matches)];
check('permissions name only the backend, YouTube, its embed players and this LMS (no wildcard hosts)',
  JSON.stringify(manifest.host_permissions) === JSON.stringify(['http://127.0.0.1:4199/*', 'https://www.youtube.com/*', 'https://www.youtube-nocookie.com/embed/*', 'https://lms.example.test/moodle/*'])
  && !allMatches.some((m) => /<all_urls>|:\/\/\*/.test(m)) && manifest.content_scripts.some((c) => c.matches.includes('https://lms.example.test/moodle/*') && c.all_frames),
  manifest.host_permissions.join(', '));

const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  extraArgs: [
    // Only these names resolve, to local servers; the real LMS and every Google video host are unreachable.
    `--host-resolver-rules=MAP lms.example.test 127.0.0.1:${moodle.port},MAP partner.example.test 127.0.0.1:${moodle.port},MAP www.youtube.com 127.0.0.1:${yt.port},`
      + 'MAP *.youtube.com ~NOTFOUND,MAP *.youtube-nocookie.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND,MAP *.example.test ~NOTFOUND',
    '--ignore-certificate-errors', '--disable-background-media-suspend',
  ],
});
try {
  const page = await chrome.newPage({ width: 1300, height: 900, url: activityUrl(A) });
  const h5p = () => page.eval(`document.querySelector('.h5p-iframe').contentWindow.__h5p`);
  const h5pDo = (js) => page.eval(`(() => { const d = document.querySelector('.h5p-iframe').contentDocument; ${js} })()`);
  await page.waitFor(`document.querySelector('.h5p-iframe')?.contentWindow.__h5p?.state === 'paused'`, 20000);
  const panelUrl = `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent(`${LMS}/moodle/`)}`;
  let panel = await chrome.newPage({ width: 417, height: 1000, newWindow: true, url: panelUrl });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${A.title}'`, 15000);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const pb = (name) => panel.eval(`document.querySelector('[data-pb="${name}"]').click()`);
  const stored = (kind, a) => panel.eval(`chrome.storage.local.get('${kind}:${keyOf(a)}').then((r) => r['${kind}:${keyOf(a)}'] ?? null)`);

  const meta = await panel.eval(`({ text: document.getElementById('target-meta').textContent, hover: document.getElementById('target-meta').title })`);
  check('the panel finds the video inside the lesson\'s embedded player and names the activity',
    meta.text === 'Demo Moodle · YouTube video · 00:44' && meta.hover === `Video: ${videoTitles[A.videoId]}`, `${A.title} | ${meta.text} | ${meta.hover}`);

  // ---- Playback commands reach the embedded video; H5P stays in step --------------------
  await pb('toggle');
  await sleep(1200);
  const playing = await h5p();
  await pb('toggle');
  await sleep(600);
  const paused = await h5p();
  await pb('faster');
  await sleep(400);
  const rate = await panel.eval(`document.querySelector('[data-pb="rate"]').textContent`);
  await pb('slower');
  check('play/pause and speed from the panel reach the embedded video, and H5P\'s own controls follow',
    playing.state === 'playing' && paused.state === 'paused' && rate !== '1x'
    && await h5pDo(`return d.getElementById('h5p-play').textContent`) === 'Play', `H5P: ${playing.state} → ${paused.state}; speed ${rate}`);

  // ---- My note: pause and resume, around H5P's checkpoint at 10 s ------------------------
  await h5pDo(`d.getElementById('yt').contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [5] }), '*')`);
  await sleep(500);
  await pb('toggle');
  await page.waitFor(`document.querySelector('.h5p-iframe').contentWindow.__h5p.time > 6`, 10000);
  await click('add-note');
  await panel.waitFor(`!document.getElementById('note-editor').hidden`);
  await sleep(700);
  const whileWriting = await h5p();
  await panel.eval(`document.getElementById('note-text').value = 'Gemini side panel works in Docs'; document.getElementById('note-editor').requestSubmit()`);
  await sleep(1000);
  const afterSave = await h5p();
  check('Add note pauses the embedded video; Save resumes it', whileWriting.state === 'paused' && afterSave.state === 'playing',
    `${whileWriting.state} at ${whileWriting.time.toFixed(1)}s → ${afterSave.state}`);
  await page.waitFor(`document.querySelector('.h5p-iframe').contentWindow.__h5p.shown.includes(10)`, 10000);
  await sleep(800);
  const atCheckpoint = await h5p();
  check('H5P\'s checkpoint still stops the video after a note (CueNote did not skip it)',
    atCheckpoint.state === 'paused' && atCheckpoint.time >= 10 && atCheckpoint.time < 11.5 && await h5pDo(`return !d.querySelector('.h5p-checkpoint').hidden`),
    `paused at ${atCheckpoint.time.toFixed(1)}s, ${atCheckpoint.log.join(', ')}`);
  await click('add-note');
  await panel.waitFor(`!document.getElementById('note-editor').hidden`);
  await panel.eval(`document.getElementById('note-text').value = 'Checkpoint: which apps have Gemini?'; document.getElementById('note-editor').requestSubmit()`);
  await sleep(1200);
  const afterCheckpointNote = await h5p();
  check('a note written at the checkpoint leaves the video paused for the question', afterCheckpointNote.state === 'paused'
    && await h5pDo(`return !d.querySelector('.h5p-checkpoint').hidden`), afterCheckpointNote.state);
  await h5pDo(`d.getElementById('h5p-continue').click()`);
  await sleep(1000);
  check('H5P\'s Continue plays on as before', (await h5p()).state === 'playing');
  await pb('toggle');
  await sleep(500);

  // ---- Timestamp seeking ------------------------------------------------------------------
  const noteTs = await panel.eval(`[...document.querySelectorAll('.nd-learner')].map((n) => ({ t: Number(n.querySelector('.timestamp').dataset.seek), text: n.textContent }))`);
  await panel.eval(`document.querySelector('.nd-learner .timestamp').click()`);
  await sleep(1000);
  const sought = await h5p();
  check('clicking a note\'s timestamp seeks the embedded video (and H5P shows that time)', Math.abs(sought.time - noteTs[0].t) < 1.2,
    `note at ${noteTs[0].t.toFixed(1)}s → video at ${sought.time.toFixed(1)}s`);
  // A timestamp click plays from there (no note is open); make sure it is playing for the screenshot.
  if ((await h5p()).state !== 'playing') await pb('toggle');
  await sleep(500);

  // ---- Screenshot: the video frame only, not H5P's overlay ---------------------------------
  await click('shot');
  await panel.waitFor(`document.getElementById('shot-feedback').checkVisibility()`, 15000);
  await sleep(600);
  const mineA = await stored('learner', A);
  const shot = mineA.find((n) => n.shot);
  const img = shot && await panel.eval(`chrome.storage.local.get('img:${shot.shot.img}').then((r) => r['img:${shot.shot.img}'])`);
  writeFileSync(join(out, 'lms-screenshot.jpg'), Buffer.from(img?.data ?? '', 'base64'));
  // Sample the image where H5P's magenta overlay sits on screen (bottom-left of the video).
  const magenta = img && await panel.eval(`(async () => { const i = new Image(); i.src = 'data:image/jpeg;base64,${img.data}'; await i.decode();
    const c = Object.assign(document.createElement('canvas'), { width: i.width, height: i.height }); const x = c.getContext('2d'); x.drawImage(i, 0, 0);
    const d = x.getImageData(Math.round(i.width * 0.1), Math.round(i.height * 0.9), 1, 1).data; return d[0] > 200 && d[1] < 80 && d[2] > 200; })()`);
  check('one click saves one screenshot of the video frame only (the video\'s own 1280×720, no H5P overlay), and playback continues',
    mineA.filter((n) => n.shot).length === 1 && img?.w === 1280 && img?.h === 720 && magenta === false && (await h5p()).state === 'playing',
    shot ? `${img.w}×${img.h} at ${shot.t.toFixed(1)}s, overlay pixel magenta: ${magenta}` : 'none');
  await pb('toggle');

  check('notes are saved under the activity + video key', mineA.length === 3 && !(await stored('learner', B)),
    `${keyOf(A)}: ${mineA.length} entries`);

  // ---- AI stays off in the LMS until approved -------------------------------------------
  const aiOff = await panel.eval(`({ disabled: document.getElementById('ai-start').disabled, note: document.getElementById('site-note').checkVisibility() ? document.getElementById('site-note').textContent : '' })`);
  check('AI notes are off in the lesson by default (Start disabled, plain note), with no AI request', aiOff.disabled && /off in Demo Moodle lessons until they are approved/.test(aiOff.note)
    && gemini.requests.length === 0, aiOff.note.slice(0, 90));

  // ---- Another activity, then Back ---------------------------------------------------------
  await page.eval(`document.querySelector('.courseindex-link[href$="id=${B.id}"]').click()`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${B.title}'`, 20000);
  await sleep(800);
  const onB = await panel.eval(`({ mine: document.querySelectorAll('.nd-learner').length, meta: document.getElementById('target-meta').title })`);
  check('moving to another activity shows its own title and notes (none of A\'s)', onB.mine === 0 && onB.meta === `Video: ${videoTitles[B.videoId]}`, JSON.stringify(onB));
  await page.eval(`history.back()`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${A.title}'`, 20000);
  await panel.waitFor(`document.querySelectorAll('.nd-learner').length === 3`, 10000);
  check('Back to the first activity restores its title, notes and screenshot', (await panel.eval(`!!document.querySelector('.nd-learner img')`)));
  writeFileSync(join(out, 'panel-lms.png'), await panel.screenshot());

  // ---- Exports lead back to the activity ---------------------------------------------------
  await captureDownloads(panel);
  const md = await exportFrom(panel, 'md', 'zip');
  const docx = await exportFrom(panel, 'docx');
  const pdf = await exportFrom(panel, 'pdf');
  for (const f of [md, docx, pdf]) writeFileSync(join(out, f.name), f.data);
  const mdText = readZipEntry(md.data, 'gemini-in-workspace-notes.md')?.toString('utf8') ?? '';
  const rels = readZipEntry(docx.data, 'word/_rels/document.xml.rels').toString('utf8');
  const pdfText = execFileSync('python', ['-c',
    'import sys,pypdfium2 as p; d=p.PdfDocument(sys.argv[1]); print("\\n".join(d[i].get_textpage().get_text_bounded() for i in range(len(d))))',
    join(out, pdf.name)], { encoding: 'utf8' });
  const link = `${activityUrl(A)}#t=`;
  check('exports are named and titled after the activity', [md, docx, pdf].map((f) => f.name).join(', ') === 'gemini-in-workspace-notes.zip, gemini-in-workspace-notes.docx, gemini-in-workspace-notes.pdf'
    && mdText.startsWith(`# ${A.title} — Notes`) && pdfText.includes(A.title));
  check('export timestamps link back to the LMS activity (not to YouTube)', mdText.includes(`(${link}`) && rels.includes(link.replace(/&/g, '&amp;')) && !/youtube\.com\/watch/.test(mdText + rels),
    /\(https:\/\/lms[^)]+\)/.exec(mdText)?.[0] ?? 'no link');

  // ---- AI routing once approved (test double only) -----------------------------------------
  await startServer(`youtube.com,lms.example.test`);
  await panel.close();
  panel = await chrome.newPage({ width: 417, height: 1000, newWindow: true, url: panelUrl });
  await panel.waitFor(`document.body.dataset.ready === 'true' && document.getElementById('target-status').textContent === '${A.title}'`, 15000);
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '15'; s.dispatchEvent(new Event('change')); })()`);
  await panel.waitFor(`!document.getElementById('ai-start').disabled`, 10000);
  await panel.eval(`document.getElementById('ai-start').click()`);
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await panel.eval(`document.getElementById('consent-yes').click()`);
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await h5pDo(`d.getElementById('yt').contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [14] }), '*')`);
  await sleep(400);
  await panel.eval(`document.querySelector('[data-pb="toggle"]').click()`);
  await page.waitFor(`document.querySelector('.h5p-iframe').contentWindow.__h5p.time > 31`, 30000);
  await panel.eval(`document.getElementById('ai-stop').click()`);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 20000);
  await sleep(2500);
  const afterPause = await h5p();
  check('Pause notes in the lesson leaves the embedded video playing and offers Resume', afterPause.state === 'playing'
    && await panel.eval(`document.getElementById('ai-start').textContent === 'Resume notes' && document.getElementById('ai-restart').checkVisibility()`), afterPause.state);
  const ai = await stored('ai', A);
  const segments = gemini.requests.filter((r) => r.kind === 'segment');
  check('once approved, AI capture runs in the embedded player and its notes are saved under the activity + video',
    segments.length >= 1 && segments.every((r) => r.audio && r.frames.length) && ai?.sections.length >= 1 && ai.video?.sourceUrl === activityUrl(A)
    && serverLog.join('').includes('AI segment'), `${segments.length} batches, ${ai?.sections.length ?? 0} sections`);

  // ---- New notes from start in the lesson: back to 00:00, and H5P's checkpoint still asks --------------------
  const oldHeadings = ai.sections.map((x) => x.heading);
  await panel.eval(`document.getElementById('ai-restart').click()`);
  await panel.eval(`document.getElementById('restart-yes').click()`);
  await panel.waitFor(`document.getElementById('ai-stop').checkVisibility()`, 10000);
  await sleep(600);
  const restarted = await h5p();
  await h5pDo(`d.defaultView.__h5p.rearm()`);
  await page.waitFor(`document.querySelector('.h5p-iframe').contentWindow.__h5p.shown.includes(10)`, 20000);
  await sleep(800);
  const checkpointAgain = await h5p();
  await h5pDo(`d.getElementById('h5p-continue').click()`);
  await page.waitFor(`document.querySelector('.h5p-iframe').contentWindow.__h5p.time > 13`, 10000);
  await panel.eval(`document.getElementById('ai-stop').click()`);
  await panel.waitFor(`document.getElementById('ai-start').checkVisibility()`, 10000);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 20000);
  await sleep(2500);
  const fresh = await stored('ai', A);
  check('New notes from start in the lesson: the embedded video goes back to 00:00, the checkpoint still pauses it, and only new notes remain',
    restarted.time < 2 && checkpointAgain.state === 'paused' && checkpointAgain.time >= 10 && checkpointAgain.time < 11.5
    && fresh.sections.length >= 1 && fresh.sections.every((x) => !oldHeadings.includes(x.heading) && x.t < 14)
    && (await stored('learner', A)).length === 3,
    `video ${restarted.time.toFixed(1)}s after restart; checkpoint at ${atCheckpoint.time.toFixed(1)}s; ${fresh.sections.map((x) => x.heading).join(', ')}`);
  await panel.eval(`document.querySelector('[data-pb="toggle"]').click()`).catch(() => {});

  // ---- Outside the LMS the embedded player is left alone -------------------------------------
  await page.goto(`https://partner.example.test/partner-page`);
  await sleep(2500);
  const partner = await chrome.newPage({ width: 417, height: 800, newWindow: true,
    url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://partner.example.test/')}` });
  await partner.waitFor(`document.body.dataset.ready === 'true'`);
  await sleep(1500);
  check('the same player embedded on another site is left alone (no video found, nothing saved)',
    /Open a YouTube video/.test(await partner.eval(`document.getElementById('target-status').textContent`)) && await partner.eval(`document.getElementById('shot').disabled`));
  check('the real LMS was never contacted (all LMS requests hit the local fake)', moodle.hits.every((h) => /^(lms\.example\.test|partner\.example\.test)/.test(h)) && moodle.hits.length > 0,
    `${moodle.hits.length} local requests`);
} finally {
  await chrome.close();
  server?.kill();
  yt.close();
  moodle.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} Moodle lesson checks passed (local fake LMS and test double, no external requests). Files in ${out}`);
process.exit(failed ? 1 : 0);
