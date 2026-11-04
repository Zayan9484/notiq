// Checks CueNote screenshots, with NO external requests (fake YouTube page playing a locally made 1080p slide
// video, local test double):
//  - the camera saves one frame per click at the video's own resolution, with its timestamp, without
//    confirmation, without AI and without disturbing playback, and shows "Screenshot saved";
//  - "Capture on hover" saves once per hover, and a click in the same hover adds no duplicate;
//  - screenshots stay in the browser (no request carries them) until exported;
//  - a full browser storage falls back to a smaller image, then refuses, never losing saved notes;
//  - AI notes still send light frames to the AI but keep the section frame at full resolution;
//  - Word, PDF and Markdown exports carry the full-resolution images at a readable size (rendered for review).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { decodeImage } from '../lib/export/images.mjs';
import { makeCert, startFakeGemini, startFakeYouTube } from '../lib/testing/fakes.mjs';
import { captureDownloads, exportFrom, readZipEntry } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tmp', 'verify', 'screenshots');
mkdirSync(out, { recursive: true });
const PORT = 4199;
const SLIDE = join(root, 'generated', 'test-slide', 'slide-1080p.webm');
if (!existsSync(SLIDE)) execFileSync(process.execPath, [join(root, 'scripts', 'make-test-slide.mjs')], { stdio: 'inherit' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const zipNames = (zip) => {
  const names = [];
  for (let i = 0; i + 30 <= zip.length && zip.readUInt32LE(i) === 0x04034b50;) {
    const size = zip.readUInt32LE(i + 18), n = zip.readUInt16LE(i + 26), x = zip.readUInt16LE(i + 28);
    names.push(zip.toString('utf8', i + 30, i + 30 + n));
    i += 30 + n + x + size;
  }
  return names;
};

const tls = makeCert(join(root, 'tmp', 'certs-shots'), ['www.youtube.com']);
const yt = await startFakeYouTube({ tls, video: () => SLIDE, title: () => 'Laptop checklist (1080p test slides)' });
const gemini = await startFakeGemini();
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root, stdio: 'pipe',
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com' },
});
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  // The panel runs in its own tab here, so the (silent) slide video is in a background tab: keep Chrome from pausing it.
  extraArgs: [`--host-resolver-rules=MAP www.youtube.com 127.0.0.1:${yt.port},MAP *.youtube.com ~NOTFOUND,MAP *.googlevideo.com ~NOTFOUND,MAP *.ytimg.com ~NOTFOUND`, '--ignore-certificate-errors',
    '--disable-background-media-suspend', '--disable-features=BackgroundVideoPauseOptimization,BackgroundVideoTrackOptimization'],
});
try {
  const page = await chrome.newPage({ width: 1100, height: 760, url: 'https://www.youtube.com/watch?v=SLIDE' });
  await page.waitFor(`document.querySelector('video')?.readyState >= 2`);
  // Like the real side panel, the panel stays visible beside the video (its own window, not a background tab).
  const panel = await chrome.newPage({ width: 417, height: 1000, newWindow: true, url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://www.youtube.com/watch')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const notes = () => panel.eval(`chrome.storage.local.get('learner:youtube:SLIDE').then((r) => r['learner:youtube:SLIDE'] ?? [])`);
  const shots = async () => (await notes()).filter((n) => n.shot);
  const image = (id) => panel.eval(`chrome.storage.local.get('img:${id}').then((r) => r['img:${id}'] ? { w: r['img:${id}'].w, h: r['img:${id}'].h, bytes: r['img:${id}'].data.length * 0.75 } : null)`);
  const playback = () => page.eval(`(() => { const v = document.querySelector('video'); return { t: v.currentTime, paused: v.paused, rate: v.playbackRate }; })()`);
  const feedback = () => panel.eval(`(() => { const f = document.getElementById('shot-feedback'); return f.checkVisibility() ? f.textContent : ''; })()`);
  // Every request the panel makes, to show screenshots never leave the browser on their own.
  await panel.eval(`window.__requests = []; const f = window.fetch; window.fetch = (u, o = {}) => { window.__requests.push({ url: String(u), method: o.method ?? 'GET', bytes: (o.body ?? '').length }); return f(u, o); }`);

  // A note of my own first: it must survive everything below.
  await click('add-note');
  await panel.waitFor(`!document.getElementById('note-editor').hidden`);
  await panel.eval(`document.getElementById('note-text').value = 'Check the 14-day limit'; document.getElementById('note-editor').requestSubmit()`);
  await panel.waitFor(`document.querySelectorAll('.nd-learner').length === 1`);

  // ---- One click, one frame; playback continues -------------------------------------
  // The test video is 8 s long: loop it so it is still playing whenever a screenshot is taken.
  await page.eval(`(() => { const v = document.querySelector('video'); v.loop = true; v.currentTime = 1; return v.play(); })()`);
  await page.waitFor(`document.querySelector('video').currentTime > 1.6`);
  // Record anything that would interrupt playback while the screenshot is taken (the video loops, so time can wrap).
  await page.eval(`window.__media = []; for (const e of ['pause', 'waiting', 'playing', 'seeking', 'ratechange'])
    document.querySelector('video').addEventListener(e, (ev) => window.__media.push({ type: ev.type, at: performance.now(), t: ev.target.currentTime }))`);
  const before = await playback();
  check('the camera works with AI notes off and asks nothing', await panel.eval(`!document.getElementById('shot').disabled && !document.getElementById('capture-indicator').checkVisibility()`));
  await click('shot');
  // The first full-resolution JPEG can take a moment while Chrome warms up its encoder.
  await panel.waitFor(`document.getElementById('shot-feedback').checkVisibility()`, 15000);
  const saidSaved = await feedback();
  await panel.waitFor(`[...document.querySelectorAll('.nd-learner img')].some((i) => i.naturalWidth > 0)`, 5000);
  await sleep(400);
  const after = await playback();
  const [first] = await shots();
  const firstImg = first && await image(first.shot.img);
  check('one click saves one frame with its timestamp, at the video\'s own 1920×1080', (await shots()).length === 1
    && firstImg?.w === 1920 && firstImg?.h === 1080 && first.t >= before.t - 0.05 && first.t <= before.t + 3 && first.text === '',
    first ? `${first.t.toFixed(2)}s, ${firstImg?.w}×${firstImg?.h}, ${Math.round(firstImg?.bytes / 1024)} KB` : 'none');
  check('"Screenshot saved" is shown briefly', saidSaved === 'Screenshot saved' && await (async () => { await sleep(1800); return !(await feedback()); })());
  // A pause, seek or speed change would disturb playback. The full-resolution JPEG is encoded on the page's main
  // thread, which in this headless (software-decoding) Chrome can cause a brief buffering blip; it is reported,
  // and anything near a quarter second fails.
  const mediaEvents = await page.eval('window.__media');
  const stalls = mediaEvents.filter((e) => e.type === 'waiting').map((w) => (mediaEvents.find((p) => p.type === 'playing' && p.at >= w.at)?.at ?? Infinity) - w.at);
  check('playback is not disturbed (still playing at the same speed: no pause, seek or stall over 250 ms)',
    !after.paused && after.rate === before.rate && after.t !== before.t && !mediaEvents.some((e) => ['pause', 'seeking', 'ratechange'].includes(e.type) && !(e.type === 'seeking' && e.t < 0.1)) && stalls.every((ms) => ms < 250),
    `${before.t.toFixed(2)}s → ${after.t.toFixed(2)}s; ${stalls.length ? `buffering blips ${stalls.map((ms) => Math.round(ms) + ' ms').join(', ')}` : 'no buffering'}`);
  const shown = await panel.eval(`(() => { const n = [...document.querySelectorAll('.nd-learner')].find((x) => x.querySelector('img'));
    const img = n.querySelector('img'); const r = img.getBoundingClientRect();
    return { label: n.querySelector('.nd-mine').textContent, ts: n.querySelector('.timestamp').textContent, natural: img.naturalWidth + 'x' + img.naturalHeight, ratio: r.width / r.height }; })()`);
  check('the screenshot shows in my notes with its timestamp, uncropped', shown.label === 'My screenshot' && shown.ts === '00:01' && Math.abs(shown.ratio - 16 / 9) < 0.02,
    JSON.stringify(shown));
  await click('shot');
  await panel.waitFor(`document.getElementById('shot-feedback').checkVisibility()`, 5000);
  await sleep(500);
  check('a second click saves a second frame (one per click)', (await shots()).length === 2);
  await panel.eval(`document.getElementById('shot').click(); document.getElementById('shot').click()`);
  await sleep(2500);
  check('two quick clicks save two frames', (await shots()).length === 4, `${(await shots()).length} screenshots`);

  // ---- Capture on hover ---------------------------------------------------------------
  await click('open-settings');
  await click('shot-hover');
  check('"Capture on hover" is a remembered setting', await panel.eval(`chrome.storage.local.get('settings').then((r) => r.settings.shotOnHover === true)`));
  await click('open-settings');
  const box = await panel.eval(`(() => { const r = document.getElementById('shot').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const mouse = (type, x, y) => panel.call('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  const shotX = () => panel.eval(`Math.round(document.getElementById('shot').getBoundingClientRect().x)`);
  const xBefore = await shotX();
  const n0 = (await shots()).length;
  await mouse('mouseMoved', box.x, box.y);
  await sleep(1000);
  const n1 = (await shots()).length;
  await sleep(1200);
  const n2 = (await shots()).length;
  await mouse('mousePressed', box.x, box.y);
  await mouse('mouseReleased', box.x, box.y);
  await sleep(600);
  const n3 = (await shots()).length;
  const clickFeedback = await feedback();
  check('hovering saves exactly one screenshot while the pointer stays', n1 === n0 + 1 && n2 === n1, `${n0} → ${n1} → ${n2}`);
  check('the camera stays put while "Screenshot saved" comes and goes (no jump under the pointer)', await shotX() === xBefore, `x ${xBefore} → ${await shotX()}`);
  check('clicking during that same hover adds no duplicate', n3 === n2 && clickFeedback === 'Already saved', `${n3} screenshots, "${clickFeedback}"`);
  await mouse('mouseMoved', 5, 5);
  await sleep(300);
  await mouse('mouseMoved', box.x, box.y);
  await sleep(1000);
  check('leaving and hovering again saves the next one', (await shots()).length === n3 + 1);
  await mouse('mouseMoved', 5, 5);
  await click('open-settings');
  await click('shot-hover');
  await click('open-settings');
  const n4 = (await shots()).length;
  await mouse('mouseMoved', box.x, box.y);
  await sleep(1000);
  await mouse('mouseMoved', 5, 5);
  check('with the setting off, hovering saves nothing', (await shots()).length === n4);

  const requests = await panel.eval(`window.__requests`);
  check('screenshots stay in the browser: no request carried them (only status checks)', requests.every((r) => r.method === 'GET') && gemini.requests.length === 0,
    `${requests.length} requests: ${[...new Set(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`))].join(', ')}`);

  // ---- Storage full: smaller image, then a refusal; nothing already saved is lost ----------
  const quiet = () => panel.waitFor(`!document.getElementById('shot-feedback').checkVisibility()`, 6000);
  await quiet();
  const notesBefore = await notes();
  await panel.eval(`window.__set = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = (items) => Object.entries(items).some(([k, v]) => k.startsWith('img:') && v.w > 960)
      ? Promise.reject(new Error('QUOTA_BYTES quota exceeded')) : window.__set(items)`);
  await click('shot');
  await panel.waitFor(`document.getElementById('shot-feedback').checkVisibility()`, 5000);
  const smallerMsg = await feedback();
  const smaller = (await shots()).at(-1);
  check('nearly full storage keeps a smaller (960 px) screenshot and says so',
    /smaller/.test(smallerMsg) && (await shots()).length === notesBefore.filter((n) => n.shot).length + 1 && (await image(smaller.shot.img))?.w === 960, smallerMsg);
  await panel.eval(`chrome.storage.local.set = (items) => Object.keys(items).some((k) => k.startsWith('img:')) ? Promise.reject(new Error('QUOTA_BYTES quota exceeded')) : window.__set(items)`);
  await quiet();
  await click('shot');
  await panel.waitFor(`/Not saved/.test(document.getElementById('shot-feedback').textContent)`, 5000);
  const fullMsg = await feedback();
  const notesAfter = await notes();
  check('full storage refuses the screenshot and keeps every saved note', /storage is full/.test(fullMsg) && /notes are safe/.test(fullMsg)
    && notesAfter.length === notesBefore.length + 1 && notesBefore.every((n) => notesAfter.some((m) => m.id === n.id)) && notesAfter.some((n) => n.text === 'Check the 14-day limit'), fullMsg);
  await panel.eval(`chrome.storage.local.set = window.__set`);

  // ---- AI notes: light frames to the AI, full-resolution frame kept for the notes ---------
  await panel.eval(`(() => { const s = document.getElementById('ai-batch'); s.value = '15'; s.dispatchEvent(new Event('change')); })()`);
  await page.eval(`(() => { const v = document.querySelector('video'); v.pause(); v.loop = false; v.currentTime = 0; })()`);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`);
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`document.querySelector('video').play()`);
  await page.waitFor(`document.querySelector('video').ended`, 20000);
  await click('ai-stop');
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 20000);
  await sleep(1500);
  const sent = gemini.requests.filter((r) => r.kind === 'segment').flatMap((r) => r.frames);
  const ai = await panel.eval(`chrome.storage.local.get('ai:youtube:SLIDE').then((r) => r['ai:youtube:SLIDE'])`);
  const kept = ai.sections[0]?.frame;
  check('the AI receives only light frames (≤ 960 px wide)', sent.length > 0 && sent.every((f) => f && f.w <= 960), sent.map((f) => `${f.w}×${f.h}`).join(', '));
  check('the AI section keeps its frame at 1920×1080, stored apart from the notes', !!kept?.img && !kept.src && (await image(kept.img))?.w === 1920,
    kept ? JSON.stringify(kept) : 'no frame');

  // ---- Exports ------------------------------------------------------------------------------
  await captureDownloads(panel);
  const md = await exportFrom(panel, 'md', 'zip');
  const docx = await exportFrom(panel, 'docx');
  const pdf = await exportFrom(panel, 'pdf');
  for (const f of [md, docx, pdf]) writeFileSync(join(out, f.name), f.data);
  const names = zipNames(md.data);
  const mdText = readZipEntry(md.data, names.find((n) => n.endsWith('.md'))).toString('utf8');
  const mdImages = names.filter((n) => n.startsWith('images/'));
  const mdSizes = mdImages.map((n) => decodeImage(`data:image/jpeg;base64,${readZipEntry(md.data, n).toString('base64')}`));
  check('Markdown downloads as a .zip with the notes and full-resolution images it links to',
    md.name === 'laptop-checklist-1080p-test-slides-notes.zip' && mdImages.length >= 5 && mdImages.every((n) => mdText.includes(`](${n})`))
    && mdSizes.filter((s) => s.widthPx === 1920).length >= 4 && mdText.includes('Check the 14-day limit'), `${md.name}: ${names.join(', ')}`);

  const rels = readZipEntry(docx.data, 'word/_rels/document.xml.rels').toString('utf8');
  const xml = readZipEntry(docx.data, 'word/document.xml').toString('utf8');
  const media = [...rels.matchAll(/Target="(media\/image\d+\.jpeg)"/g)].map((m) => decodeImage(`data:image/jpeg;base64,${readZipEntry(docx.data, `word/${m[1]}`).toString('base64')}`));
  const extents = [...xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"\/>/g)].map((m) => ({ w: Number(m[1]) / 914400, ratio: Number(m[2]) / Number(m[1]) }));
  check('Word embeds the screenshots at 1920×1080, shown 6.3" wide with their 16:9 shape',
    media.filter((m) => m.widthPx === 1920 && m.heightPx === 1080).length >= 4 && extents.filter((e) => Math.abs(e.w - 6.3) < 0.01 && Math.abs(e.ratio - 0.5625) < 0.002).length >= 4,
    `${media.map((m) => `${m.widthPx}×${m.heightPx}`).join(', ')}; ${extents.map((e) => `${e.w.toFixed(2)}"`).join(', ')}`);
  const ppi = media.map((m, i) => m.widthPx / extents[i].w);
  check('no screenshot is blown up: every one prints at 144 ppi or more (incl. the smaller 960 px fallback)',
    media.length === extents.length && ppi.every((p) => p >= 144), ppi.map((p) => Math.round(p)).join(', '));

  const pdfInfo = JSON.parse(execFileSync('python', ['-c', `
import json, sys, pypdfium2 as pdfium, pypdfium2.raw as raw
pdf = pdfium.PdfDocument(sys.argv[1])
imgs, text = [], []
for i in range(len(pdf)):
    page = pdf[i]
    text.append(page.get_textpage().get_text_bounded())
    for obj in page.get_objects(filter=[raw.FPDF_PAGEOBJ_IMAGE], max_depth=5):
        l, b, r, t = obj.get_pos()
        w, h = obj.get_size()
        imgs.append({"page": i, "px": [w, h], "mm": round((r - l) / 72 * 25.4, 1)})
    # Normal reading size: 100% zoom (96 dpi).
    page.render(scale=96 / 72).to_pil().save(sys.argv[2] + f"-p{i + 1}-100pct.png")
print(json.dumps({"images": imgs, "text": "\\n".join(text)}))
`, join(out, pdf.name), join(out, 'pdf')], { encoding: 'utf8' }));
  const big = pdfInfo.images.filter((i) => i.px[0] >= 1920);
  check('PDF keeps the screenshots at 1920 px, printed across the text width',
    big.length >= 4 && big.every((i) => i.mm > 160), pdfInfo.images.map((i) => `${i.px.join('×')} @ ${i.mm} mm`).join(', '));
  check('PDF lists my screenshots with their timestamps', /Screenshot/.test(pdfInfo.text) && pdfInfo.text.includes('Check the 14-day limit'));

  // Word's own layout, saved as PDF by Word and rendered at 100% for review.
  const wordPdf = join(out, 'word-layout.pdf');
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `
$word = New-Object -ComObject Word.Application; $word.Visible = $false
try { $d = $word.Documents.Open('${join(out, docx.name)}', $false, $true); $d.SaveAs2('${wordPdf}', 17); $d.Close($false) } finally { $word.Quit() }`], { stdio: 'ignore' });
  execFileSync('python', ['-c', `
import sys, pypdfium2 as pdfium
pdf = pdfium.PdfDocument(sys.argv[1])
for i in range(len(pdf)): pdf[i].render(scale=96 / 72).to_pil().save(sys.argv[2] + f"-p{i + 1}-100pct.png")
`, wordPdf, join(out, 'word')]);
  check('Word opens the export and lays it out (rendered at 100% for review)', true, join(out, 'word-p1-100pct.png').replace(root, '.'));
  writeFileSync(join(out, 'panel.png'), await panel.screenshot());
} finally {
  await chrome.close();
  server.kill();
  yt.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} screenshot checks passed (local test double, no external requests). Files in ${out}`);
process.exit(failed ? 1 : 0);
