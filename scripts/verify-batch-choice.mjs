// Checks the "Generate notes every" choice in the share prompt, end to end with NO external requests:
// a new user starts at 1 minute, each option drives the real capture (batch ranges seen by the test double),
// and the choice is remembered and shown in Settings. Uses the local fake YouTube page and fake Gemini.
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

const tls = makeCert(join(root, 'tmp', 'certs-batch'), ['www.youtube.com']);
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
  const panelUrl = `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}`;
  let panel = await chrome.newPage({ width: 417, height: 900, url: panelUrl });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const click = (sel) => panel.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
  const prompt = () => panel.eval(`({
    shown: document.getElementById('consent').checkVisibility(),
    legend: document.querySelector('#consent-batch legend').textContent,
    options: [...document.querySelectorAll('#consent-batch label')].map((l) => l.textContent.trim()),
    checked: document.querySelector('input[name="consent-batch"]:checked')?.value ?? null,
  })`);
  const stored = () => panel.eval(`chrome.storage.local.get('settings').then((r) => r.settings?.batch ?? null)`);
  const settingsValue = () => panel.eval(`document.getElementById('ai-batch').value`);

  // Plays the whole 44 s video with the chosen interval and returns the batches the test double received.
  async function captureWith(value) {
    await click(`input[name="consent-batch"][value="${value}"]`);
    const before = gemini.requests.length;
    await click('#consent-yes');
    await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
    await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 0; return v.play(); })()`);
    await page.waitFor(`document.querySelector('video').ended`, 70000);
    await new Promise((r) => setTimeout(r, 2500)); // the batch closed at the end reaches the test double
    await click('#ai-stop');
    await new Promise((r) => setTimeout(r, 1500));
    return gemini.requests.slice(before).filter((r) => r.kind === 'segment');
  }
  const ranges = (batches) => batches.map((b) => `${b.start.toFixed(1)}–${b.end.toFixed(1)}s`).join(', ');

  // A new user: Settings and the prompt both start at 1 minute.
  check('new user: Settings defaults to 1 minute', await settingsValue() === '60' && await stored() === null);
  await click('#ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  const first = await prompt();
  check('share prompt offers "Generate notes every" 30 seconds / 1 minute, with 1 minute selected',
    first.legend === 'Generate notes every' && first.options.join('|') === '30 seconds|1 minute' && first.checked === '60', JSON.stringify(first));

  // Option 1: 30 seconds.
  const thirty = await captureWith('30');
  check('30 seconds: capture closes a batch at about 30 s, then the rest at the end',
    thirty.length === 2 && Math.abs(thirty[0].end - thirty[0].start - 30) <= 1.5 && thirty[1].end >= 43, ranges(thirty));
  check('30 seconds is remembered and shown in Settings', await stored() === 30 && await settingsValue() === '30');

  // A new video asks again, preselecting the remembered choice. Option 2: 1 minute.
  await page.eval(`window.__navigate('BBB', 'Fake training video BBB')`);
  await panel.waitFor(`document.getElementById('target-status').textContent.includes('BBB')`);
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  await click('#ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  check('the next video\'s prompt preselects the remembered 30 seconds', (await prompt()).checked === '30');
  const sixty = await captureWith('60');
  check('1 minute: the whole 44 s video goes in one batch (no 30 s cut)',
    sixty.length === 1 && sixty[0].start <= 0.5 && sixty[0].end >= 43, ranges(sixty));
  check('1 minute is remembered and shown in Settings', await stored() === 60 && await settingsValue() === '60');

  // The choice survives reopening the panel, and Settings can change it later.
  await panel.close();
  panel = await chrome.newPage({ width: 417, height: 900, url: panelUrl });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  check('reopened panel keeps 1 minute', await settingsValue() === '60');
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '30'; s.dispatchEvent(new Event('change')); })()`);
  await new Promise((r) => setTimeout(r, 300));
  check('changing it in Settings is saved', await stored() === 30);
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} batch-choice checks passed`);
process.exit(failed ? 1 : 0);
