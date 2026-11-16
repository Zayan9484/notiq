// Checks CueNote's AI note controls on a YouTube video, with NO external requests (fake YouTube page, local test
// double): "Start AI notes" → "Pause notes" (the video plays on; the partial batch is sent once) → "Resume notes"
// (appends from where the video plays, waiting for playback; survives reopening the panel) → "New notes from start"
// (one confirmation; cancel; a player that cannot restart keeps the notes; a restart while an old answer is still
// pending never lets that answer back in). The 1-minute interval is used throughout.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';
import { captureDownloads, markdownFrom } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'tmp', 'verify'), { recursive: true });
const PORT = 4199;
const KEY = 'youtube:AAA';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
// Compares stored values regardless of key order (chrome.storage returns keys sorted).
const sorted = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));
const range = (r) => `${r.start.toFixed(1)}–${r.end.toFixed(1)}s`;

const yt = await startFakeYouTube({ tls: makeCert(join(root, 'tmp', 'certs-ai-controls'), ['www.youtube.com']), video: join(root, 'generated', 'demo-lesson', 'lesson.webm') });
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
  const panelUrl = `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}`;
  const openPanel = async () => {
    const p = await chrome.newPage({ width: 417, height: 1000, newWindow: true, url: panelUrl });
    await p.waitFor(`document.body.dataset.ready === 'true'`);
    return p;
  };
  let panel = await openPanel();
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const vis = (id) => panel.eval(`!!document.getElementById('${id}')?.checkVisibility()`);
  const ui = () => panel.eval(`({
    start: document.getElementById('ai-start').checkVisibility() ? document.getElementById('ai-start').textContent : null,
    pause: document.getElementById('ai-stop').checkVisibility() ? document.getElementById('ai-stop').textContent : null,
    stop: document.getElementById('ai-finish').checkVisibility() ? document.getElementById('ai-finish').textContent : null,
    restart: document.getElementById('ai-restart').checkVisibility(),
    status: [...document.querySelectorAll('.nd-status-text')].map((s) => s.textContent),
    headings: [...document.querySelectorAll('.nd-section .nd-heading-text')].map((h) => h.textContent),
    consent: document.getElementById('consent').checkVisibility(),
  })`);
  const video = () => page.eval(`(() => { const v = document.querySelector('video'); return { t: v.currentTime, paused: v.paused, ended: v.ended }; })()`);
  const stored = (key = KEY) => panel.eval(`chrome.storage.local.get('ai:${key}').then((r) => r['ai:${key}'] ?? null)`);
  const segments = () => gemini.requests.filter((r) => r.kind === 'segment');

  // Another video's notes, which must never be touched.
  const OTHER = { sections: [{ id: 'o1', t: 4, heading: 'Other video section', points: [{ text: 'Other point', t: 4 }] }], diagram: null,
    generatedBy: { label: 'TEST DOUBLE', simulated: true }, session: 'other' };
  await panel.eval(`chrome.storage.local.set({ 'ai:youtube:OTHER': ${JSON.stringify(OTHER)} })`);
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '60'; s.dispatchEvent(new Event('change')); })()`);

  const fresh = await ui();
  check('a fresh video shows "Start AI notes" and no "New notes from start"', fresh.start === 'Start AI notes' && !fresh.restart, JSON.stringify(fresh.start));

  // My own note and screenshot (kept through everything below).
  await page.eval(`new Promise((r) => { const v = document.querySelector('video'); v.addEventListener('seeked', r, { once: true }); v.currentTime = 2; })`);
  await page.waitFor(`document.querySelector('video').readyState >= 2`);
  await click('add-note');
  await panel.waitFor(`!document.getElementById('note-editor').hidden`);
  await panel.eval(`document.getElementById('note-text').value = 'My own note'; document.getElementById('note-editor').requestSubmit()`);
  await panel.waitFor(`document.querySelectorAll('.nd-learner').length === 1`);
  await click('shot');
  await panel.waitFor(`document.querySelectorAll('.nd-learner img').length === 1`, 15000)
    .catch(async (e) => { console.log('shot feedback:', await panel.eval(`document.getElementById('shot-feedback').textContent`)); throw e; });

  // ---- Pause at 30 s with a 1-minute interval ---------------------------------------------
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('ai-stop').checkVisibility()`);
  const capturingUi = await ui();
  check('while capturing: "Pause notes" and "Stop notes"', capturingUi.pause === 'Pause notes' && capturingUi.stop === 'Stop notes', JSON.stringify([capturingUi.pause, capturingUi.stop]));
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 0; return v.play(); })()`);
  await page.waitFor(`document.querySelector('video').currentTime >= 30`, 40000);
  await click('ai-stop');
  await panel.waitFor(`document.getElementById('ai-start').checkVisibility()`, 10000);
  const pausedAt = await video();
  await sleep(4000);
  const afterPause = await ui();
  const first = segments();
  check('Pause notes leaves the video playing', !pausedAt.paused && !(await video()).paused, `video at ${pausedAt.t.toFixed(1)}s, still playing`);
  check('the partial batch (before the 1-minute interval) is sent exactly once', first.length === 1 && first[0].start < 0.5 && Math.abs(first[0].end - 30) < 1.5,
    first.map(range).join(', '));
  check('then "Resume notes", "Stop notes", "New notes from start" and "Notes paused at 00:30"', afterPause.start === 'Resume notes' && afterPause.stop === 'Stop notes'
    && afterPause.restart && afterPause.status.includes('Notes paused at 00:30') && afterPause.headings.length === 1, `${afterPause.start} | ${afterPause.status.join(' | ')}`);

  // ---- Reopen the panel ------------------------------------------------------------------------
  await page.eval(`document.querySelector('video').pause()`);
  await panel.close();
  panel = await openPanel();
  const reopened = await ui();
  check('reopening the panel keeps "Resume notes", the paused position and the notes', reopened.start === 'Resume notes' && reopened.status.includes('Notes paused at 00:30')
    && reopened.headings.length === 1, reopened.status.join(' | '));

  // ---- Resume while the video is paused: waits for playback, then appends ---------------------
  const resumeFrom = (await video()).t;
  await click('ai-start');
  await panel.waitFor(`document.getElementById('ai-stop').checkVisibility()`, 5000);
  await sleep(2500);
  const waiting = await ui();
  check('Resume asks nothing again (consent is per video) and waits while the video is paused', !waiting.consent && segments().length === 1
    && waiting.status.some((s) => /Paused — notes resume when you play/.test(s)), waiting.status.join(' | '));
  await page.eval(`document.querySelector('video').play()`);
  await page.waitFor(`document.querySelector('video').ended`, 30000);
  await sleep(2500);
  await click('ai-stop');
  await panel.waitFor(`document.getElementById('ai-start').checkVisibility()`, 10000);
  await sleep(2500);
  const second = segments();
  const resumed = await ui();
  check('resumed notes append from where the video played on, without repeating anything', second.length === 2 && second[1].start >= resumeFrom - 0.5
    && second[1].start >= second[0].end && resumed.headings.length === 2 && new Set(resumed.headings).size === 2, second.map(range).join(', '));
  check('Pause only takes a break: no diagram is written (no extra AI request for each pause)',
    !gemini.requests.some((r) => r.kind === 'diagram') && !(await stored()).diagram && !(await stored()).finishedAt && resumed.stop === 'Stop notes');

  // ---- Stop notes (from paused): finish, write the diagram, say the notes are saved ---------------
  await click('ai-finish');
  await panel.waitFor(`!!document.getElementById('diagram-card').checkVisibility()`, 10000).catch(() => {});
  await sleep(500);
  const finished = await ui();
  const before = await stored();
  check('Stop notes finishes: the diagram is written and the panel says the notes are finished and saved',
    gemini.requests.filter((r) => r.kind === 'diagram').length === 1 && !!before.diagram && !!before.finishedAt && before.pausedAt === null
    && finished.status.some((s) => /^Notes finished and saved here\. Export them below/.test(s)) && !finished.status.some((s) => /paused/.test(s)),
    finished.status.join(' | '));
  check('after Stop: "Continue notes" and "New notes from start"; no Stop or Pause', finished.start === 'Continue notes' && finished.restart && !finished.stop && !finished.pause,
    JSON.stringify(finished));
  const oldFrames = before.sections.map((s) => s.frame?.img).filter(Boolean);
  check('the first session has notes, frame screenshots and a diagram', before.sections.length === 2 && oldFrames.length === 2 && !!before.diagram);

  // ---- Cancel a restart --------------------------------------------------------------------------
  const tBefore = (await video()).t;
  await click('ai-restart');
  const confirmText = await panel.eval(`document.getElementById('restart-confirm').checkVisibility() && document.getElementById('restart-text').textContent`);
  await click('restart-no');
  await sleep(800);
  check('"New notes from start" asks once, in plain words; Cancel changes nothing',
    confirmText === 'Replace this video’s AI notes and start again at 00:00? Your own notes and screenshots will be kept.'
    && !(await vis('restart-confirm')) && (await stored()).sections.length === 2 && Math.abs((await video()).t - tBefore) < 0.1 && !(await vis('ai-stop')), confirmText);

  // ---- A player that cannot restart keeps the notes -------------------------------------------------
  await page.eval(`window.__bounce = () => { const v = document.querySelector('video'); if (v.currentTime < 5) v.currentTime = 20; };
    document.querySelector('video').addEventListener('seeking', window.__bounce)`);
  await click('ai-restart');
  await click('restart-yes');
  await panel.waitFor(`document.getElementById('ai-error').checkVisibility()`, 8000);
  const err = await panel.eval(`document.getElementById('ai-error').textContent`);
  await sleep(500);
  check('if the player cannot go back to 00:00, the existing notes are kept and the reason is shown',
    /Couldn't restart this video at 00:00/.test(err) && /existing AI notes are kept/.test(err) && (await stored()).sections.length === 2 && !!(await stored()).diagram
    && !(await vis('ai-stop')), err);
  await page.eval(`document.querySelector('video').removeEventListener('seeking', window.__bounce)`);

  // ---- Restart while an answer from the old session is still pending -----------------------------------
  gemini.delay = (r) => (r.kind === 'segment' && Math.abs(r.start - 20) < 2 ? 8000 : 0);
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 20; return v.play(); })()`);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('ai-stop').checkVisibility()`, 5000);
  await page.waitFor(`document.querySelector('video').currentTime >= 26`, 15000);
  await click('ai-stop');
  await panel.waitFor(`document.getElementById('ai-restart').checkVisibility()`, 10000);
  for (let i = 0; i < 50 && !segments().some((r) => Math.abs(r.start - 20) < 2); i++) await sleep(100);
  const late = segments().find((r) => Math.abs(r.start - 20) < 2);
  gemini.delay = () => 0;
  await click('ai-restart');
  await click('restart-yes');
  await panel.waitFor(`document.getElementById('ai-stop').checkVisibility()`, 8000);
  const restarted = await ui();
  const pendingAtRestart = !!late && !late.answered;
  await page.waitFor(`document.querySelector('video').currentTime >= 5`, 15000);
  const countdown = await panel.eval(`Number(document.querySelector('.nd-countdown')?.textContent ?? NaN)`);
  await page.waitFor(`document.querySelector('video').currentTime >= 12`, 15000);
  // Stop while recording: the part so far is sent once, then the notes are finished.
  await click('ai-finish');
  await panel.waitFor(`document.getElementById('ai-start').checkVisibility()`, 20000);
  for (let i = 0; i < 120 && !late?.answered; i++) await sleep(100);
  await sleep(3000);
  const after = await stored();
  const shown = await ui();
  check('Stop while recording sends the part so far, finishes the notes and stops capture (the video plays on)',
    !!after.finishedAt && shown.start === 'Continue notes' && !(await vis('capture-indicator')) && !(await video()).paused
    && shown.status.some((s) => /^Notes finished and saved here/.test(s)), shown.status.join(' | '));
  const newOnes = segments().filter((r) => r.start < 0.5 && r !== first[0]);
  check('restart: no second prompt, the video went back to 00:00 and notes started fresh with the saved 1-minute interval',
    !restarted.consent && newOnes.length === 1 && Math.abs(newOnes[0].end - 12) < 1.5 && countdown > 40,
    `old answer pending at restart: ${pendingAtRestart}; new batch ${newOnes.map(range).join(', ')}; countdown ${countdown}s`);
  // The test double heads each section "[TEST DOUBLE] <start>-<end>s" with the times as the prompt wrote them.
  const isNew = (h) => { const m = /^\[TEST DOUBLE\] ([\d.]+)-([\d.]+)s$/.exec(h); return !!m && Number(m[1]) === newOnes[0].start && Number(m[2]) === newOnes[0].end; };
  check('the late answer from the old session never comes back (storage and panel hold only the new notes)',
    pendingAtRestart && late.answered && after.sections.length === 1 && isNew(after.sections[0].heading)
    && shown.headings.length === 1 && isNew(shown.headings[0]), `late ${range(late)} answered; now: ${shown.headings.join(', ')}`);
  const framesLeft = await panel.eval(`chrome.storage.local.get(${JSON.stringify(oldFrames.map((id) => `img:${id}`))}).then((r) => Object.keys(r).length)`);
  check('the old AI sections, their frame screenshots and the diagram are gone', framesLeft === 0 && !after.diagram && !(await vis('diagram-card')), `${framesLeft} old frames left`);
  const mine = await panel.eval(`chrome.storage.local.get('learner:${KEY}').then((r) => r['learner:${KEY}'])`);
  const myShot = mine.find((n) => n.shot);
  check('my own note and screenshot are kept, and so are other videos\' notes',
    mine.length === 2 && mine.some((n) => n.text === 'My own note') && !!myShot
    && await panel.eval(`chrome.storage.local.get('img:${myShot.shot.img}').then((r) => !!r['img:${myShot.shot.img}'])`)
    && sorted((await stored('youtube:OTHER')).sections) === sorted(OTHER.sections));
  await captureDownloads(panel);
  const md = await markdownFrom(panel);
  check('exports hold only the new AI notes plus my own note and screenshot', md.includes(`### ${after.sections[0].heading} ·`) && (md.match(/^### /gm) ?? []).length === 1 && !md.includes('[TEST DOUBLE] 0-3') && !md.includes(`${late.start}-`)
    && md.includes('My own note') && /Screenshot at 00:02/.test(md) && !/```mermaid/.test(md), `${(md.match(/^### /gm) ?? []).length} AI sections in Markdown`);
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} AI note control checks passed (local test double, no external requests).`);
process.exit(failed ? 1 : 0);
