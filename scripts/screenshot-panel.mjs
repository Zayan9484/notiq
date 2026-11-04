// Screenshots of the CueNote side panel at the narrow width of a real Chrome side panel (417 px), in each state:
// idle with a long title, the share prompt, recording before the first note, notes, Settings, and offline.
// Uses the local fake YouTube page and test double; no external requests.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tmp', 'verify', 'panel');
mkdirSync(out, { recursive: true });
const WIDTH = 417;
const PORT = 4199;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG_TITLE = 'Day-2 | Improve SDLC with DevOps | Free DevOps Course | 45 days | #devopscourse #learning (fake title for layout)';

const tls = makeCert(join(root, 'tmp', 'certs-panel'), ['www.youtube.com']);
const yt = await startFakeYouTube({ tls, video: join(root, 'generated', 'demo-lesson', 'lesson.webm'), title: () => LONG_TITLE });
const gemini = await startFakeGemini();
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const startServer = () => {
  const server = spawn(process.execPath, ['server.mjs'], {
    cwd: root, stdio: 'pipe',
    env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com' },
  });
  return new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res(server)));
};
let server = await startServer();

const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  extraArgs: [`--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${yt.port},MAP *.youtube.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND`, '--ignore-certificate-errors'],
});
try {
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'https://www.youtube.com/watch?v=AAA' });
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  const panel = await chrome.newPage({ width: WIDTH, height: 760, url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const shot = async (name) => writeFileSync(join(out, `${name}.png`), await panel.screenshot());
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);

  const title = await panel.eval(`(() => { const t = document.getElementById('target-status'); const lh = parseFloat(getComputedStyle(t).lineHeight);
    return { lines: Math.round(t.getBoundingClientRect().height / lh), hover: t.title }; })()`);
  console.log(`title: ${title.lines} lines shown, hover text ${title.hover === LONG_TITLE ? 'is the full title' : 'MISSING'}`);
  await shot('1-idle');

  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await shot('2-share-prompt'); // a new user: "Generate notes every" starts at 1 minute

  await panel.eval(`document.querySelector('input[name="consent-batch"][value="30"]').click()`);
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`document.querySelector('video').play()`);
  await sleep(2500);
  await shot('3-recording-listening');

  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 60000);
  await page.eval(`document.querySelector('video').pause()`);
  await panel.eval(`document.querySelector('main').scrollTop = 0`);
  await sleep(1500);
  await shot('4-notes');
  await click('ai-stop');
  await sleep(1500);

  await click('open-settings');
  await sleep(300);
  await shot('5-settings');
  await click('open-settings');

  server.kill();
  await sleep(500);
  await panel.goto(`chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}`);
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  await sleep(500);
  await shot('6-offline');
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
console.log(`Screenshots in ${out}`);
