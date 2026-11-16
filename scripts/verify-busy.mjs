// Checks what happens when Gemini is busy (HTTP 503 "This model is currently experiencing high demand"), with NO
// external requests: the backend retries a busy answer by itself; a batch still refused is kept and tried again
// by the panel, so no part of the video goes without notes; and when YouTube moves on to the next video, the
// panel's batch count and messages start fresh. Uses the local fake YouTube page and fake Gemini.
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4199;
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const tls = makeCert(join(root, 'tmp', 'certs-busy'), ['www.youtube.com']);
const yt = await startFakeYouTube({ tls, video: join(root, 'generated', 'demo-lesson', 'lesson.webm') });
const gemini = await startFakeGemini();
// The first batch (from 0 s) is refused twice, then answered: the backend's own retries cover it.
// The second batch (from about 30 s) is refused for as long as `stillBusy` is true: the panel has to keep it.
let stillBusy = true;
gemini.fail = (r) => {
  if (r.kind !== 'segment') return 0;
  const same = gemini.requests.filter((q) => q.kind === 'segment' && Math.abs(q.start - r.start) < 0.5);
  if (r.start < 1) return same.length <= 2 ? 503 : 0;
  return stillBusy ? 503 : 0;
};
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root, stdio: 'pipe',
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com' },
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  extraArgs: [`--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${yt.port},MAP *.youtube.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND`, '--ignore-certificate-errors'],
});
try {
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'https://www.youtube.com/watch?v=AAA' });
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  // retryWaitSec=2: the panel waits 2 s instead of 30 s before trying a refused batch again.
  const panel = await chrome.newPage({ width: 417, height: 900,
    url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?retryWaitSec=2&tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const click = (sel) => panel.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const view = () => panel.eval(`({
    error: document.getElementById('ai-error').hidden ? '' : document.getElementById('ai-error').textContent,
    progress: document.getElementById('capture-progress').textContent,
    sections: [...document.querySelectorAll('.nd-section')].length,
    title: document.getElementById('target-status').textContent,
  })`);
  const segments = () => gemini.requests.filter((r) => r.kind === 'segment');

  await click('#ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('input[name="consent-batch"][value="30"]');
  await click('#consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`document.querySelector('video').play()`);

  // Batch 1: refused twice with 503, then answered, all inside the backend.
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 60000);
  const first = segments().filter((r) => r.start < 1);
  const afterFirst = await view();
  check('a busy answer (503) is retried by the backend: refused twice, answered the third time, notes appear',
    first.length === 3 && first.slice(0, 2).every((r) => r.failed === 503) && !first[2].failed && afterFirst.sections === 1 && /Gemini is busy \(503\); trying again in 2s/.test(serverLog),
    `${first.map((r) => r.failed || 'ok').join(' → ')}; sections ${afterFirst.sections}`);
  check('nothing about the retries reaches the panel when they succeed', afterFirst.error === '', afterFirst.error);

  // Batch 2: still refused after the backend's retries. The panel keeps it and says when it tries again.
  await page.waitFor(`document.querySelector('video').ended`, 70000);
  await panel.waitFor(`document.getElementById('ai-error').textContent.includes('tried again')`, 90000);
  const waiting = await view();
  const refused = segments().filter((r) => r.start > 1);
  check('a batch still refused after the backend\'s retries (4 tries) is kept, and the panel says when it tries again',
    refused.length === 4 && refused.every((r) => r.failed === 503) && /^Gemini is busy right now: the notes for 00:3\d–00:4\d will be tried again in 2 s\. Notes so far are kept\.$/.test(waiting.error)
    && waiting.sections === 1, waiting.error);

  // Stop notes while that batch waits for its retry; then Gemini recovers: the kept batch goes through and its
  // notes appear; the message clears.
  await click('#ai-finish');
  await new Promise((r) => setTimeout(r, 300));
  const finishing = await panel.eval(`[...document.querySelectorAll('.nd-status-text')].map((s) => s.textContent).join(' | ')`);
  stillBusy = false;
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 2`, 30000);
  await new Promise((r) => setTimeout(r, 500));
  const recovered = await view();
  check('when Gemini recovers, the kept batch is written: no part of the video is missing, the message clears',
    recovered.sections === 2 && recovered.error === '' && segments().filter((r) => r.start > 1 && !r.failed).length === 1, JSON.stringify(recovered));

  // Stop notes waited for the kept batch: the diagram comes after every batch is in, and the notes are finished.
  await panel.waitFor(`document.getElementById('ai-start').checkVisibility()`, 20000);
  await new Promise((r) => setTimeout(r, 500));
  const done = await panel.eval(`[...document.querySelectorAll('.nd-status-text')].map((s) => s.textContent).join(' | ')`);
  check('Stop notes during a retry waits for it, then writes the diagram and says the notes are finished and saved',
    /Finishing: the last notes, then the diagram/.test(finishing) && gemini.requests.at(-1)?.kind === 'diagram'
    && gemini.requests.findIndex((r) => r.kind === 'diagram') > gemini.requests.findLastIndex((r) => r.kind === 'segment')
    && /Notes finished and saved here/.test(done), `${finishing} → ${done}`);

  // YouTube autoplays the next video: the count and messages were about the previous one.
  await panel.eval(`document.getElementById('ai-error').textContent = 'stale message'; document.getElementById('ai-error').hidden = false;`);
  const before = await view();
  await page.eval(`window.__navigate('BBB', 'Fake training video BBB')`);
  await panel.waitFor(`document.getElementById('target-status').textContent.includes('BBB')`);
  await panel.waitFor(`document.getElementById('capture-progress').textContent === ''`, 5000).catch(() => {});
  const next = await view();
  check('on the next video the panel starts fresh: no batch count or message from the previous video',
    /2 batches written/.test(before.progress) && next.progress === '' && next.error === '' && next.sections === 0, `${before.progress} → ${JSON.stringify(next)}`);
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} busy-Gemini checks passed (local test double, no external requests).`);
process.exit(failed ? 1 : 0);
