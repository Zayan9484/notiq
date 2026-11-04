// End-to-end check of the extension on a YouTube-shaped page, with NO external requests:
// Chrome resolves www.youtube.com to a local HTTPS server (self-signed certificate) that serves a fake
// watch page with the original demo video, and the backend talks to a local fake Gemini (test double).
// Covers: connecting on youtube.com, the per-video share prompt, batch length, skipping ads,
// YouTube's in-page navigation between videos, notes kept per video, and export links back to YouTube.
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { captureDownloads, markdownFrom } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'youtube-sim');
mkdirSync(tmp, { recursive: true });
const PORT = 4199;
const origin = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---- Self-signed certificate for the fake www.youtube.com --------------------------
const OPENSSL = ['C:/Program Files/Git/usr/bin/openssl.exe', '/usr/bin/openssl'].find((p) => existsSync(p)) ?? 'openssl';
execFileSync(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.youtube.com',
  '-addext', 'subjectAltName=DNS:www.youtube.com', '-keyout', join(tmp, 'key.pem'), '-out', join(tmp, 'cert.pem')], { stdio: 'ignore' });

// ---- Fake YouTube watch page ----------------------------------------------------
const VIDEO = join(root, 'generated', 'demo-lesson', 'lesson.webm');
const fakeYouTubeHits = [];
const watchPage = (id) => `<!doctype html><html><head><meta charset="utf-8"><title>Fake training video ${id} - YouTube</title></head>
<body style="margin:0;font-family:sans-serif">
  <p style="background:#fde68a;margin:0;padding:6px">LOCAL FAKE YOUTUBE PAGE (automated test) — not youtube.com</p>
  <div id="movie_player" class="html5-video-player" style="width:960px">
    <video class="html5-main-video" src="/media/lesson.webm?v=${id}" style="width:960px;height:540px;display:block" preload="auto"></video>
  </div>
  <div id="title"><h1>Fake training video ${id}</h1></div>
  <script>
    // Same signals YouTube gives: pushState + a new src + the yt-navigate-finish event; ads add .ad-showing.
    window.__navigate = (id) => {
      history.pushState({}, '', '/watch?v=' + id);
      const v = document.querySelector('video');
      v.src = '/media/lesson.webm?v=' + id;
      document.querySelector('#title h1').textContent = 'Fake training video ' + id;
      document.title = 'Fake training video ' + id + ' - YouTube';
      document.dispatchEvent(new Event('yt-navigate-finish'));
    };
    window.__ad = (on) => document.getElementById('movie_player').classList.toggle('ad-showing', on);
  </script>
</body></html>`;
const fakeYouTube = createHttpsServer({ key: readFileSync(join(tmp, 'key.pem')), cert: readFileSync(join(tmp, 'cert.pem')) }, (req, res) => {
  const url = new URL(req.url, 'https://www.youtube.com');
  fakeYouTubeHits.push(url.pathname);
  if (url.pathname === '/watch') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(watchPage(url.searchParams.get('v') ?? 'none'));
  }
  if (url.pathname === '/media/lesson.webm') {
    const size = statSync(VIDEO).size;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (m) {
      const start = Number(m[1] || 0);
      const end = m[2] ? Number(m[2]) : size - 1;
      res.writeHead(206, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      return createReadStream(VIDEO, { start, end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': size });
    return createReadStream(VIDEO).pipe(res);
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => fakeYouTube.listen(0, '127.0.0.1', r));

// ---- Fake Gemini (test double) ------------------------------------------------------
const gemini = [];
const fakeGemini = createHttpServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parts = JSON.parse(body).contents[0].parts;
  const [, start, end] = /covers video time ([\d.]+)s to ([\d.]+)s/.exec(parts[0].text) ?? [0, 0, 0];
  const frameTimes = parts.map((p) => Number(/Frame at video time ([\d.]+)s/.exec(p.text ?? '')?.[1])).filter(Number.isFinite);
  gemini.push({ start: Number(start), end: Number(end), frameTimes });
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ onScreenNotices: [], sections: [{
    t: Number(start), heading: `[TEST DOUBLE] ${start}-${end}s`, points: [{ text: 'Placeholder note from the test double.', tag: 'None', onScreen: false, t: Number(start), children: [] }],
  }] }) }] } }] }));
});
await new Promise((r) => fakeGemini.listen(0, '127.0.0.1', r));

// ---- Backend + extension --------------------------------------------------------------
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', origin, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential',
    GEMINI_API_BASE: `http://127.0.0.1:${fakeGemini.address().port}`, ALLOWED_SITES: 'youtube.com' },
  stdio: 'pipe',
});
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const ytPort = fakeYouTube.address().port;
const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  extraArgs: [
    // Only the fake page resolves; every other YouTube/Google video host is blocked, so nothing real is fetched.
    `--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${ytPort},MAP youtube.com ~NOTFOUND,MAP *.youtube.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND`,
    '--ignore-certificate-errors',
  ],
});
try {
  const [extId] = chrome.extensionIds;
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'https://www.youtube.com/watch?v=AAA' });
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  check('fake www.youtube.com is served locally (no real YouTube)', fakeYouTubeHits.includes('/watch') && await page.eval(`location.href`) === 'https://www.youtube.com/watch?v=AAA');

  const panel = await chrome.newPage({ width: 400, height: 1000, url: `chrome-extension://${extId}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const vis = (id) => panel.eval(`!!document.getElementById('${id}')?.checkVisibility()`);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const status = await panel.eval(`document.getElementById('target-status').textContent`);
  const meta = await panel.eval(`document.getElementById('target-meta').textContent`);
  check('panel connects on youtube.com with the video title', status === 'Fake training video AAA' && meta === 'YouTube · 00:44', `${status} | ${meta}`);
  check('Start is available on an allowed site', !(await panel.eval(`document.getElementById('ai-start').disabled`)));

  // Before the first capture of a video: a plain-language prompt about what is shared.
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '15'; s.dispatchEvent(new Event('change')); })()`);
  await click('ai-start');
  await sleep(300);
  const consent = await panel.eval(`({ shown: document.getElementById('consent').checkVisibility(), text: document.getElementById('consent').textContent.replace(/\\s+/g, ' ') })`);
  check('first Start on a video asks before sharing anything with the AI',
    consent.shown && /audio and a few still frames/.test(consent.text) && /Google Gemini/.test(consent.text) && /improve its AI/.test(consent.text) && gemini.length === 0, consent.text.slice(0, 90));
  await click('consent-no');
  await sleep(300);
  check('Cancel shares nothing and capture stays off', !(await vis('consent')) && !(await vis('capture-indicator')) && gemini.length === 0);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`, 5000);
  check('"Share and start" turns capture on: compact Recording indicator, Stop, page badge',
    await page.eval(`!!document.querySelector('[data-tna-badge]')`) && await vis('ai-stop') && !(await vis('ai-start'))
    && (await panel.eval(`document.getElementById('capture-indicator').textContent`)) === 'Recording');

  // Play with an ad from 3 s to 7 s of wall time.
  await page.eval(`document.querySelector('video').play()`);
  await page.waitFor(`document.querySelector('video').currentTime > 3`);
  const adFrom = await page.eval(`document.querySelector('video').currentTime`);
  await page.eval(`window.__ad(true)`);
  await sleep(4000);
  const adTo = await page.eval(`document.querySelector('video').currentTime`);
  await page.eval(`window.__ad(false)`);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 2`, 40000);
  const overlapsAd = gemini.some((b) => b.end > adFrom + 1 && b.start < adTo - 1) || gemini.some((b) => b.frameTimes.some((t) => t > adFrom + 1 && t < adTo - 1));
  check('nothing from the ad is captured (batch closed at the ad, resumed after)', !overlapsAd && gemini[0].end <= adFrom + 1.2,
    `ad ${adFrom.toFixed(1)}–${adTo.toFixed(1)}s; batches ${gemini.map((b) => `${b.start.toFixed(1)}–${b.end.toFixed(1)}`).join(', ')}`);
  const longest = Math.max(...gemini.map((b) => b.end - b.start));
  check('batch length follows the 15 s setting', longest <= 16.5 && longest >= 13, `longest batch ${longest.toFixed(1)}s`);
  const aaaSections = await panel.eval(`document.querySelectorAll('.nd-section').length`);

  // A note of my own on video AAA.
  await click('add-note');
  await panel.waitFor(`document.getElementById('note-editor').checkVisibility()`);
  await panel.eval(`(() => { const ta = document.getElementById('note-text'); ta.value = 'My note on video AAA'; ta.dispatchEvent(new Event('input')); })()`);
  await click('save-note');
  await sleep(500);

  // Export from video AAA: timestamps link back to YouTube.
  await captureDownloads(panel);
  const md = await markdownFrom(panel);
  check('export timestamps link back to the YouTube video', /\(https:\/\/www\.youtube\.com\/watch\?v=AAA&t=\d+s\)/.test(md) && md.includes('Video: https://www.youtube.com/watch?v=AAA'),
    /https:\/\/www\.youtube\.com\/watch\?v=AAA&t=\d+s/.exec(md)?.[0] ?? 'no link');

  // YouTube in-page navigation to another video.
  const before = gemini.length;
  await page.eval(`window.__navigate('BBB')`);
  await panel.waitFor(`document.getElementById('target-status').textContent.includes('BBB')`, 10000);
  await page.eval(`document.querySelector('video').play()`);
  await sleep(4000);
  const afterNav = await panel.eval(`({ capturing: document.getElementById('capture-indicator').checkVisibility(),
    sections: document.querySelectorAll('.nd-section').length, mine: document.querySelectorAll('.nd-learner').length })`);
  check('switching videos stops capture and shows the new video with its own (empty) notes',
    !afterNav.capturing && afterNav.sections === 0 && afterNav.mine === 0 && !(await page.eval(`!!document.querySelector('[data-tna-badge]')`)) && gemini.length <= before + 1,
    JSON.stringify(afterNav));
  await click('ai-start');
  await sleep(300);
  check('a new video asks again before sharing', await vis('consent'));
  await click('consent-no');
  await page.eval(`document.querySelector('video').pause()`);

  await page.eval(`window.__navigate('AAA')`);
  await panel.waitFor(`document.getElementById('target-status').textContent.includes('AAA')`, 10000);
  await sleep(500);
  const backOnAaa = await panel.eval(`({ sections: document.querySelectorAll('.nd-section').length, mine: [...document.querySelectorAll('.nd-learner .learner-text')].map((n) => n.textContent) })`);
  check('going back to the first video brings back its notes', backOnAaa.sections === aaaSections && backOnAaa.mine.join() === 'My note on video AAA', JSON.stringify(backOnAaa));
  await click('ai-start');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`, 5000);
  check('the answer is remembered per video (no prompt the second time)', !(await vis('consent')));
  await click('ai-stop');
  // Stop sends the last partial batch; wait for it before counting requests.
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility() && !document.querySelector('.nd-status-making')`, 30000);
  await sleep(500);

  // Backend allowlist.
  const post = (pageUrl) => fetch(`${origin}/api/ai/segment`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageUrl, segment: { start: 0, end: 5, frames: [{ t: 1, mime: 'image/jpeg', data: '/9j/' }] } }) });
  const count = gemini.length;
  const vimeo = await post('https://vimeo.com/123456');
  const lookalike = await post('https://youtube.com.evil.example/watch?v=x');
  const plainHttp = await post('http://www.youtube.com/watch?v=x');
  check('backend refuses sites outside ALLOWED_SITES (incl. look-alikes and plain http)',
    vimeo.status === 403 && lookalike.status === 403 && plainHttp.status === 403 && gemini.length === count);

  const errors = page.consoleLines.filter((l) => /EXCEPTION/.test(l));
  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  await chrome.close();
  server.kill();
  fakeYouTube.close();
  fakeGemini.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} fake-YouTube checks passed (local HTTPS page + test double, no external requests).`);
process.exit(failed ? 1 : 0);
