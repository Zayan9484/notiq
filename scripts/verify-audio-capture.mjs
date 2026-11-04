// Checks CueNote's audio capture in Chrome, with NO external requests (fake YouTube page + local test double):
// Start → Stop and Start again, the selected batch interval, the final partial batch on Stop, narration in the
// captured WAV (louder during the demo's spoken captions than in the pauses between them), playback left
// audible, and no deprecation warning. The fake page sends a YouTube-like strict Content-Security-Policy.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4199;
const BATCH = 15;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// Spoken parts of the demo lesson, from its caption file.
const cues = [...readFileSync(join(root, 'generated', 'demo-lesson', 'narration.vtt'), 'utf8')
  .matchAll(/(\d+):(\d+):([\d.]+) --> (\d+):(\d+):([\d.]+)/g)]
  .map((m) => ({ from: +m[1] * 3600 + +m[2] * 60 + +m[3], to: +m[4] * 3600 + +m[5] * 60 + +m[6] }));

function decodeWav(b64) {
  const buf = Buffer.from(b64, 'base64');
  const rate = buf.readUInt32LE(24);
  const samples = new Int16Array(buf.buffer.slice(buf.byteOffset + 44, buf.byteOffset + buf.length));
  return { rate, samples, sec: samples.length / rate };
}
const rms = (samples) => Math.sqrt(samples.reduce((s, v) => s + (v / 32768) ** 2, 0) / Math.max(1, samples.length));

const tls = makeCert(join(root, 'tmp', 'certs-audio'), ['www.youtube.com']);
const yt = await startFakeYouTube({
  tls, video: join(root, 'generated', 'demo-lesson', 'lesson.webm'),
  // Shaped like youtube.com's policy: nonce-based scripts with 'strict-dynamic' and Trusted Types.
  csp: "script-src 'nonce-cuenote-test' 'unsafe-inline' 'strict-dynamic' https: http: 'unsafe-eval'; object-src 'none'; base-uri 'self'; require-trusted-types-for 'script'",
});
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
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'about:blank' });
  await page.call('Log.enable');
  await page.call('Audits.enable');
  await page.goto('https://www.youtube.com/watch?v=AAA');
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  const panel = await chrome.newPage({ width: 417, height: 900, url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.call('Log.enable');
  await panel.call('Audits.enable');
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const vis = (id) => panel.eval(`!!document.getElementById('${id}')?.checkVisibility()`);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const videoTime = () => page.eval(`document.querySelector('video').currentTime`);
  const segments = () => gemini.requests.filter((r) => r.kind === 'segment');
  const output = () => page.eval(`(() => { const v = document.querySelector('video'); return { muted: v.muted, volume: v.volume }; })()`);
  const before = await output();

  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '${BATCH}'; s.dispatchEvent(new Event('change')); })()`);

  // Run 1: Start → (one full batch) → Stop, which sends the final partial batch.
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`(() => { const v = document.querySelector('video'); v.currentTime = 0; return v.play(); })()`);
  await page.waitFor(`document.querySelector('video').currentTime >= 21`, 40000);
  const stop1 = await videoTime();
  await click('ai-stop');
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility()`, 15000);
  await sleep(1500);
  const run1 = segments();
  check(`run 1: a ${BATCH} s batch, then the final partial batch on Stop`,
    run1.length === 2 && Math.abs(run1[0].end - run1[0].start - BATCH) <= 1.2 && run1[1].end >= stop1 - 0.6 && run1[1].end - run1[1].start < BATCH,
    run1.map((b) => `${b.start.toFixed(1)}–${b.end.toFixed(1)}s`).join(', ') + ` (Stop at ${stop1.toFixed(1)}s)`);

  // Run 2: Start again on the same video (no second prompt), continue to near the end, Stop.
  await click('ai-start');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  check('Start again needs no second prompt and capture restarts', !(await vis('consent')));
  const start2 = await videoTime();
  await page.eval(`document.querySelector('video').paused && document.querySelector('video').play()`);
  await page.waitFor(`document.querySelector('video').currentTime >= 41`, 40000);
  const stop2 = await videoTime();
  await click('ai-stop');
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility()`, 15000);
  await sleep(1500);
  const run2 = segments().slice(run1.length);
  check(`run 2: batches follow the ${BATCH} s interval and end with the partial batch on Stop`,
    run2.length >= 2 && run2[0].start >= start2 - 0.6 && run2.slice(0, -1).every((b) => Math.abs(b.end - b.start - BATCH) <= 1.2) && run2.at(-1).end >= stop2 - 0.6,
    run2.map((b) => `${b.start.toFixed(1)}–${b.end.toFixed(1)}s`).join(', ') + ` (Start ${start2.toFixed(1)}s, Stop ${stop2.toFixed(1)}s)`);

  // Every batch carries a 16 kHz WAV whose length matches its time range.
  const all = [...run1, ...run2].map((b) => ({ ...b, wav: b.audio ? decodeWav(b.audio) : null }));
  check('every batch has 16 kHz mono WAV matching its duration',
    all.every((b) => b.wav && b.wav.rate === 16000 && Math.abs(b.wav.sec - (b.end - b.start)) <= 1.0),
    all.map((b) => `${b.wav?.sec.toFixed(1)}s/${(b.end - b.start).toFixed(1)}s`).join(', '));

  // Narration: compare loudness inside the captions' spoken windows with the pauses between them.
  const speech = [], pause = [];
  for (const b of all) {
    const { samples, rate } = b.wav;
    for (let i = 0; i + rate / 4 <= samples.length; i += rate / 4) {
      const t = b.start + (i + rate / 8) / rate;
      const level = rms(samples.subarray(i, i + rate / 4));
      if (cues.some((c) => t > c.from + 0.6 && t < c.to - 0.6)) speech.push(level);
      else if (cues.every((c) => t < c.from - 0.5 || t > c.to + 0.5)) pause.push(level);
    }
  }
  const avg = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  check('captured audio contains the narration (spoken windows much louder than pauses)',
    speech.length > 40 && pause.length > 4 && avg(speech) > 0.02 && avg(speech) > 4 * avg(pause),
    `speech RMS ${avg(speech).toFixed(3)} over ${speech.length} windows, pauses ${avg(pause).toFixed(4)} over ${pause.length}`);

  const after = await output();
  check('playback stays audible (not muted, volume unchanged)', !after.muted && after.volume === before.volume && after.volume > 0, JSON.stringify(after));

  const lines = [...page.consoleLines, ...panel.consoleLines];
  const warnings = lines.filter((l) => /deprecat|ScriptProcessor/i.test(l));
  check('no deprecation warning from the page or the panel', warnings.length === 0, warnings[0]?.slice(0, 160) ?? '');
  const blocked = lines.filter((l) => !/deprecat/i.test(l) && /Content.Security.Policy|Refused to|EXCEPTION|worklet|Audio capture could not start/i.test(l));
  check('no CSP block or error while loading the audio worklet', blocked.length === 0, blocked[0]?.slice(0, 160) ?? '');
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} audio-capture checks passed (local test double, no external requests)`);
process.exit(failed ? 1 : 0);
