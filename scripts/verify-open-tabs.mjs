// Checks that CueNote works in tabs that were already open when it was installed or updated, without reloading
// them: a YouTube video and a Demo Moodle lesson (video in an embedded player) are opened first, then CueNote is
// loaded; later CueNote is updated (reloaded) while they stay open. NO external requests: local fake YouTube,
// fake Moodle and fake Gemini.
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeMoodle, startFakeYouTube } from '../lib/testing/fakes.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4199;
const LMS = 'https://lms.example.test';
const A = { id: '2524', title: 'Gemini in Workspace', videoId: 'GEMWS24' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const yt = await startFakeYouTube({ tls: makeCert(join(root, 'tmp', 'certs-open-tabs-yt'), ['www.youtube.com']), video: join(root, 'generated', 'demo-lesson', 'lesson.webm') });
const moodle = await startFakeMoodle({ tls: makeCert(join(root, 'tmp', 'certs-open-tabs-lms'), ['lms.example.test', 'partner.example.test']), activities: { [A.id]: A } });
const gemini = await startFakeGemini();
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root, stdio: 'pipe',
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com,lms.example.test' },
});
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const chrome = await launchChrome({
  extensionsLater: true,
  extraArgs: [
    `--host-resolver-rules=MAP lms.example.test 127.0.0.1:${moodle.port},MAP partner.example.test 127.0.0.1:${moodle.port},MAP www.youtube.com 127.0.0.1:${yt.port},`
      + 'MAP *.youtube.com ~NOTFOUND,MAP *.youtube-nocookie.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND,MAP *.example.test ~NOTFOUND',
    '--ignore-certificate-errors', '--disable-background-media-suspend',
  ],
});
try {
  // ---- Pages open before CueNote exists in this browser ------------------------------------------
  const video = await chrome.newPage({ width: 1100, height: 760, newWindow: true, url: 'https://www.youtube.com/watch?v=AAA' });
  const lesson = await chrome.newPage({ width: 1300, height: 900, newWindow: true, url: `${LMS}/moodle/mod/hvp/view.php?id=${A.id}` });
  const other = await chrome.newPage({ width: 800, height: 600, url: 'https://partner.example.test/' });
  // The one-time setup page for adding CueNote to one's own Chrome, open before CueNote is loaded.
  const setup = await chrome.newPage({ width: 900, height: 900, url: `http://127.0.0.1:${PORT}/setup` });
  await setup.waitFor(`document.getElementById('ext-dir').textContent !== 'Loading…'`);
  const setupBefore = await setup.eval(`({ installed: document.body.classList.contains('installed'), dir: document.getElementById('ext-dir').textContent })`);
  await video.waitFor(`document.querySelector('video')?.readyState >= 2`);
  await lesson.waitFor(`document.querySelector('.h5p-iframe')?.contentWindow.__h5p?.state === 'paused'`, 20000);
  // A mark in each page: if a page were reloaded, it would be gone.
  for (const p of [video, lesson]) await p.eval('window.__openedBefore = true');

  const extId = await chrome.loadExtension(join(root, 'dist', 'extension-test'));
  await sleep(2000);
  const live = (p) => p.evalInExtension(extId, `typeof window.__tnaContent === 'function' && window.__tnaContent()`);
  check('installing CueNote adds it to the YouTube and Moodle tabs already open, without reloading them',
    await live(video) === true && await live(lesson) === true && await video.eval('window.__openedBefore === true') && await lesson.eval('window.__openedBefore === true'));
  check('a tab of a site CueNote does not work on is left alone', await live(other) === null);
  await setup.waitFor(`document.body.classList.contains('installed')`, 5000).catch(() => {});
  const setupAfter = await setup.eval(`({ installed: document.body.classList.contains('installed'), done: getComputedStyle(document.getElementById('done')).display })`);
  check('the setup page shows the folder to choose, then turns to "CueNote is in this Chrome" by itself once it is loaded',
    !setupBefore.installed && /dist[\\/]extension$/.test(setupBefore.dir) && setupAfter.installed && setupAfter.done === 'block', `${setupBefore.dir} → ${JSON.stringify(setupAfter)}`);
  await setup.close();

  const openPanel = async (tabUrl) => {
    const p = await chrome.newPage({ width: 417, height: 900, newWindow: true, url: `chrome-extension://${extId}/sidepanel.html?tabUrl=${encodeURIComponent(tabUrl)}` });
    await p.waitFor(`document.body.dataset.ready === 'true'`);
    return p;
  };
  const toggle = (p) => p.eval(`document.querySelector('[data-pb="toggle"]').click()`);
  const h5pState = () => lesson.eval(`document.querySelector('.h5p-iframe').contentWindow.__h5p.state`);

  let panel = await openPanel('https://www.youtube.com/watch');
  await panel.waitFor(`document.getElementById('target-status').textContent === 'Fake training video AAA'`, 10000).catch(() => {});
  await toggle(panel);
  await sleep(1200);
  check('the panel connects to the already-open YouTube tab and controls its video',
    await panel.eval(`document.getElementById('target-status').textContent`) === 'Fake training video AAA' && await video.eval(`!document.querySelector('video').paused`));
  await toggle(panel);
  await panel.close();

  // The lesson's embedded video must have loaded (Chrome may hold back media loading in a test window behind others).
  await lesson.call('Page.bringToFront');
  await lesson.waitFor(`document.querySelector('.h5p-iframe').contentWindow.__h5p.duration > 0`, 15000).catch(() => {});
  panel = await openPanel(`${LMS}/moodle/`);
  await panel.waitFor(`document.getElementById('target-status').textContent === '${A.title}'`, 10000).catch(() => {});
  await panel.waitFor(`document.getElementById('target-meta').textContent.includes('00:44')`, 5000).catch(() => {});
  const lessonMeta = await panel.eval(`document.getElementById('target-meta').textContent`);
  if (!lessonMeta.includes('00:44')) {
    console.log('DEBUG frames:', JSON.stringify(await panel.eval(`(async () => { const [tab] = await chrome.tabs.query({ url: '${LMS}/moodle/*' });
      const r = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => ({ url: location.href.slice(0, 50),
        live: typeof window.__tnaContent === 'function' && window.__tnaContent(), vids: [...document.querySelectorAll('video')].map((v) => [v.readyState, v.duration, v.src.slice(-30)]) }) });
      const out = [];
      for (const f of r) out.push({ id: f.frameId, ...f.result, state: await chrome.tabs.sendMessage(tab.id, { type: 'tna:state' }, { frameId: f.frameId }).catch((e) => 'ERR ' + e.message) });
      return out; })()`)));
  }
  await toggle(panel);
  await sleep(1200);
  check('the panel connects to the already-open Moodle lesson (video in its embedded player) and controls it',
    lessonMeta === 'Demo Moodle · YouTube video · 00:44' && await h5pState() === 'playing', `${lessonMeta}; H5P ${await h5pState()}`);
  await toggle(panel);

  // ---- CueNote is updated while the tabs stay open: the copies in the tabs are cut off, a new CueNote starts ----
  // (Loading its folder again while it is loaded reloads it, like Chrome's Reload button or an update.)
  const oldWorld = video.extensionContexts(extId).at(-1);
  await chrome.loadExtension(join(root, 'dist', 'extension-test'));
  await sleep(3000);
  const cutOff = await video.evalInContext(oldWorld, `window.__tnaContent()`);
  check('the copy left in a tab knows it is cut off from CueNote (and stops its own checks)', cutOff === false, JSON.stringify({ cutOff }));
  check('after an update, CueNote is back in the open tabs (the copies left behind are replaced), still without a reload',
    await live(video) === true && await live(lesson) === true && await video.eval('window.__openedBefore === true') && await lesson.eval('window.__openedBefore === true'));
  panel = await openPanel('https://www.youtube.com/watch');
  await panel.waitFor(`document.getElementById('target-status').textContent === 'Fake training video AAA'`, 10000).catch(() => {});
  await toggle(panel);
  await sleep(1200);
  const playingAfterUpdate = await video.eval(`!document.querySelector('video').paused`);
  await toggle(panel);
  // AI notes work too: Start (consent), a short capture, Stop.
  await panel.eval(`document.getElementById('ai-start').click()`);
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await panel.eval(`document.getElementById('consent-yes').click()`);
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`, 5000);
  await video.eval(`document.querySelector('video').play()`);
  await sleep(4000);
  await panel.eval(`document.getElementById('ai-finish').click()`);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 20000).catch(() => {});
  check('after the update the panel controls the open video and takes AI notes in it',
    playingAfterUpdate && await panel.eval(`document.querySelectorAll('.nd-section').length`) >= 1 && gemini.requests.some((r) => r.kind === 'segment'));
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  moodle.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} already-open-tab checks passed (local fakes, no external requests).`);
process.exit(failed ? 1 : 0);
