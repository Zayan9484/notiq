// End-to-end check of the Chrome extension against the local demo page, with NO external requests:
// the backend is pointed at a local fake Gemini server (a test double) that records what it receives.
// Proves: side panel manual flow, capture only between Start/Stop, segment contents (WAV + frames,
// including the on-screen 14-day frame), no prewritten notes or API key leaving the backend, Stop,
// quota exhaustion handling with notes preserved, the pilot page guard, and exports.
// It cannot prove what a real model writes; that is the live test, which needs approval and a key.
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { formatTimestamp } from '../lib/time.mjs';
import { readZipEntry } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tmp', 'verify', 'extension');
mkdirSync(out, { recursive: true });
const PORT = 4199;
const origin = `http://127.0.0.1:${PORT}`;
const TEST_KEY = 'local-test-key-not-a-real-credential';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---- Fake Gemini (local test double) -------------------------------------------
const fake = { requests: [], quotaNext: false };
const fakeServer = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const json = JSON.parse(body || '{}');
  const parts = json.contents?.[0]?.parts ?? [];
  const entry = { path: req.url, key: req.headers['x-goog-api-key'], parts, kind: parts.some((p) => p.inlineData) ? 'segment' : 'diagram' };
  fake.requests.push(entry);
  res.setHeader('Content-Type', 'application/json');
  if (fake.quotaNext) {
    res.statusCode = 429;
    return res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded (test double)',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' }] } }));
  }
  let payload;
  if (entry.kind === 'segment') {
    const [, start, end] = /covers video time ([\d.]+)s to ([\d.]+)s/.exec(parts[0].text) ?? [0, 0, 0];
    const frames = parts.filter((p) => p.inlineData?.mimeType === 'image/jpeg').length;
    const audio = parts.find((p) => p.inlineData?.mimeType === 'audio/wav');
    // Like the failing live run: the double "reads" the on-screen notice for the batch that shows it,
    // but leaves it out of its sections. The backend safeguard must put it back.
    const showsRule = Number(start) <= 20 && Number(end) >= 20;
    payload = { onScreenNotices: showsRule ? [{ t: 20.9, text: 'Loans longer than 14 days need manager approval.' }] : [],
      sections: [{ t: Number(start), heading: `[TEST DOUBLE] Batch ${start}-${end}s`,
        // The batch that shows the rule also explains a decision, so it comes with a small diagram.
        diagram: showsRule ? 'flowchart TD\n  A["Fill in the form"] --> B{"Over 14 days?"}\n  B -- Yes --> C["Manager approval"]\n  B -- No --> D["Submit"]' : '',
        points: [
      { text: `Local fake received ${frames} frame(s) and ${audio ? Math.round(audio.inlineData.data.length * 0.75 / 1024) : 0} KB of audio.`, tag: 'None', onScreen: false, t: Number(start), children: [] },
      { text: 'Placeholder point from the test double.', tag: 'Tip', onScreen: false, t: Number(start), children: ['nested item'] },
    ] }] };
    // Like the live run, a later batch continues the previous section under the same heading.
    const previous = /Sections already written \(continue one only if the topic is the same\): (.+)$/m.exec(parts[0].text)?.[1]?.split('; ').at(-1);
    if (previous) {
      payload.sections.unshift({ t: Number(/Batch ([\d.]+)-/.exec(previous)?.[1] ?? start), heading: previous, points: [
        { text: 'Continued in the next batch (test double).', tag: 'None', onScreen: false, t: Number(start), children: [] },
      ] });
    }
  } else {
    payload = { title: 'Test double diagram', mermaid: 'flowchart TD\n  A["Segments received"] --> B["Diagram from test double"]' };
  }
  res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }));
});
await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${fakeServer.address().port}`;

// ---- Backend + extension --------------------------------------------------------
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', origin, '--out', 'dist/extension-test'], { stdio: 'inherit' });
const extDir = join(root, 'dist', 'extension-test');
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: TEST_KEY, GEMINI_API_BASE: fakeBase, GEMINI_MODEL: 'gemini-3.5-flash-lite' },
  stdio: 'pipe',
});
const serverLog = [];
server.stdout.on('data', (d) => serverLog.push(d.toString()));
await new Promise((res, rej) => {
  server.stdout.on('data', (d) => d.toString().includes('http://') && res());
  server.on('exit', (c) => rej(new Error(`server exited ${c}`)));
});

const chrome = await launchChrome({ extensions: [extDir] });
try {
  const [extId] = chrome.extensionIds;
  check('extension loads in Chrome (unpacked, MV3)', !!extId, extId);

  const page = await chrome.newPage({ width: 1280, height: 800, url: `${origin}/` });
  await page.waitFor(`document.body.dataset.ready === 'true' && document.getElementById('video').readyState >= 2`);
  const panel = await chrome.newPage({ width: 400, height: 1000, url: `chrome-extension://${extId}/sidepanel.html?tabUrl=${encodeURIComponent(origin + '/')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);

  const vis = (p, id) => p.eval(`!!document.getElementById('${id}')?.checkVisibility()`);
  const pv = () => page.eval(`(() => { const v = document.getElementById('video'); return { paused: v.paused, t: v.currentTime }; })()`);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const typeNote = (text) => panel.eval(`(() => { const ta = document.getElementById('note-text'); ta.value = ${JSON.stringify(text)}; ta.dispatchEvent(new Event('input')); })()`);
  const learner = () => panel.eval(`[...document.querySelectorAll('.nd-learner')].map((li) => ({ ts: li.querySelector('.timestamp').textContent, text: li.querySelector('.learner-text').textContent }))`);
  const aiNotes = () => panel.eval(`[...document.querySelectorAll('.nd-section')].map((li) => li.textContent)`);

  const header = await panel.eval(`({ status: document.getElementById('target-status').textContent,
    filter: [...document.querySelectorAll('#doc-filter [data-filter]')].map((b) => b.textContent),
    composer: document.getElementById('add-note').textContent })`);
  check('side panel connects to the demo video: one notes document with All / AI notes / My notes',
    header.status.includes('Requesting a Loaner Laptop') && header.filter.join('|') === 'All|AI notes|My notes' && /video pauses while you type/.test(header.composer), header.status);

  // ---- Playback bar drives the page video ----------------------------------------
  const pbClick = (name) => panel.eval(`document.querySelector('[data-pb="${name}"]').click()`);
  const pageVideo = () => page.eval(`(() => { const v = document.getElementById('video'); return { paused: v.paused, t: v.currentTime, rate: v.playbackRate, muted: v.muted }; })()`);
  await page.eval(`new Promise((r) => { const v = document.getElementById('video'); v.addEventListener('seeked', r, { once: true }); v.currentTime = 25; })`);
  await pbClick('faster'); await pbClick('faster'); await sleep(300);
  const faster = await pageVideo();
  await pbClick('back'); await sleep(300);
  const back = await pageVideo();
  await pbClick('toggle'); await sleep(600);
  const playing = await pageVideo();
  await pbClick('toggle'); await sleep(300);
  await pbClick('mute'); await sleep(300);
  const muted = await pageVideo();
  await pbClick('mute'); await pbClick('slower'); await pbClick('slower'); await sleep(700);
  const reset = await pageVideo();
  const rateLabel = await panel.eval(`document.querySelector('[data-pb="rate"]').textContent`);
  check('panel playback bar controls the page video (speed, back 10 s, play/pause, mute)',
    faster.rate === 1.5 && Math.abs(back.t - 15) < 0.4 && !playing.paused && muted.muted && reset.rate === 1 && !reset.muted && reset.paused && rateLabel === '1x',
    `rate ${faster.rate}, 25 → ${back.t.toFixed(1)}s, label ${rateLabel}`);

  // ---- My notes ----------------------------------------------------------------
  await page.eval(`(() => { const v = document.getElementById('video'); v.currentTime = 2; return v.play(); })()`);
  await page.waitFor(`document.getElementById('video').currentTime > 3.2`);
  await click('add-note');
  await panel.waitFor(`document.getElementById('note-editor').checkVisibility()`);
  const atOpen = await pv();
  const draft = await panel.eval(`({ ts: document.getElementById('draft-ts').textContent, focus: document.activeElement?.id })`);
  check('"Add note" pauses the page video, captures its timestamp and focuses the editor',
    atOpen.paused && draft.ts === formatTimestamp(atOpen.t) && draft.focus === 'note-text', `${draft.ts} (video ${atOpen.t.toFixed(2)}s), focus=${draft.focus}`);
  await sleep(1500);
  const held = await pv();
  check('video stays paused while writing', held.paused && Math.abs(held.t - atOpen.t) < 0.05);
  await typeNote('  ');
  await click('save-note');
  await sleep(200);
  check('empty notes are rejected', await vis(panel, 'note-error') && (await learner()).length === 0 && (await pv()).paused);
  await typeNote('Ask about the approval rule');
  await click('save-note');
  await sleep(600);
  let notes = await learner();
  const afterSave = await pv();
  check('Save adds the note at the captured time and resumes (was playing)',
    notes.length === 1 && notes[0].ts === draft.ts && !afterSave.paused && !(await vis(panel, 'note-editor')), `${notes[0]?.ts} playing=${!afterSave.paused}`);

  await page.eval(`new Promise((r) => { const v = document.getElementById('video'); v.pause(); v.addEventListener('seeked', r, { once: true }); v.currentTime = 16.4; })`);
  await click('add-note');
  await panel.waitFor(`document.getElementById('note-editor').checkVisibility()`);
  await typeNote('Return date matters');
  await click('save-note');
  await sleep(600);
  check('Save leaves a paused video paused', (await pv()).paused && (await learner()).length === 2);

  await page.eval(`document.getElementById('video').play()`);
  await sleep(400);
  await click('add-note');
  await panel.waitFor(`document.getElementById('note-editor').checkVisibility()`);
  await typeNote('discard me');
  await click('cancel-note');
  await sleep(500);
  check('Cancel resumes a video that was playing and discards the draft', !(await pv()).paused && (await learner()).length === 2);
  await page.eval(`document.getElementById('video').pause()`);
  await click('add-note');
  await panel.waitFor(`document.getElementById('note-editor').checkVisibility()`);
  await click('cancel-note');
  await sleep(400);
  check('Cancel leaves a paused video paused', (await pv()).paused && (await learner()).length === 2);

  await panel.goto(`chrome-extension://${extId}/sidepanel.html?tabUrl=${encodeURIComponent(origin + '/')}`);
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  notes = await learner();
  check('my notes persist across a side panel reload', notes.length === 2 && notes[1].text === 'Return date matters', notes.map((n) => n.ts).join(', '));
  writeFileSync(join(out, '01-panel-my-notes.png'), await panel.screenshot());

  // ---- AI notes: nothing before Start ----------------------------------------------
  check('no capture or AI request before Start (video already played)',
    fake.requests.length === 0 && !(await page.eval(`!!document.querySelector('[data-tna-badge]')`)), `${fake.requests.length} requests`);
  // Settings travel with each batch: ask for detailed notes in Urdu.
  await panel.eval(`(() => { document.getElementById('open-settings').click();
    const l = document.getElementById('ai-language'); l.value = 'Urdu'; l.dispatchEvent(new Event('change'));
    const t = document.getElementById('ai-detail'); t.value = 'detailed'; t.dispatchEvent(new Event('change'));
    const b = document.getElementById('ai-batch'); b.value = '15'; b.dispatchEvent(new Event('change')); })()`);
  // Record every status row the panel shows while capturing.
  await panel.eval(`(() => { window.__statuses = new Set(); new MutationObserver(() => {
    document.querySelectorAll('.nd-status').forEach((n) => window.__statuses.add(n.className.split(' ').at(-1) + ':' + n.textContent)); })
    .observe(document.getElementById('notes-doc'), { childList: true, subtree: true, characterData: true }); })()`);
  const provider = await panel.eval(`document.getElementById('ai-provider').textContent`);
  const statusJson = JSON.stringify(await (await fetch(`${origin}/api/ai/status`)).json());
  check('Settings shows the provider and model; the API key never reaches the browser',
    /Google Gemini · gemini-3\.5-flash-lite · test double/.test(provider) && !statusJson.includes(TEST_KEY)
    && !readdirSync(extDir, { recursive: true }).some((f) => f.endsWith('.js') && readFileSync(join(extDir, f), 'utf8').includes(TEST_KEY)), provider);

  // ---- Start, capture during playback ---------------------------------------------
  await page.eval(`new Promise((r) => { const v = document.getElementById('video'); v.addEventListener('seeked', r, { once: true }); v.currentTime = 12; })`);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`document.getElementById('video').play()`);
  check('Start shows capture as active in the panel and on the page',
    await vis(panel, 'ai-stop') && await page.eval(`!!document.querySelector('[data-tna-badge]')`));
  writeFileSync(join(out, '02-page-capture-badge.png'), await page.screenshot());

  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 30000);
  const firstNoteAt = await pv();
  check('AI study-note sections appear during playback', !firstNoteAt.paused && firstNoteAt.t < 31, `first section shown at video ${firstNoteAt.t.toFixed(1)}s`);
  await page.waitFor(`document.getElementById('video').currentTime > 42.5`, 40000);
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 2`, 30000);
  const statuses = await panel.eval(`[...window.__statuses]`);
  check('panel shows "Listening for your first note…", then "Watching your video" with a countdown and "Making your notes…"',
    statuses.some((st) => st.startsWith('nd-status-listening:Listening for your first note…'))
    && statuses.some((st) => /^nd-status-watching:Watching your video\d+$/.test(st)) && statuses.some((st) => st.startsWith('nd-status-making:Making your notes')),
    statuses.slice(0, 4).join(' | '));
  const sectionsUi = await panel.eval(`[...document.querySelectorAll('.nd-section')].map((s) => ({
    frame: !!s.querySelector('.nd-frame img[src^="data:image/jpeg"]') && s.querySelector('.nd-frame').checkVisibility(),
    tag: !!s.querySelector('.nd-group') && !['[Tip]', '[Rule]', '[Step]'].some((l) => s.textContent.includes(l)), nested: s.querySelectorAll('.nd-points ul li').length }))`);
  check('each AI section shows a captured frame screenshot, grouped points under a colored heading (no [Tag] labels) and nested items',
    sectionsUi.length >= 2 && sectionsUi.every((x) => x.frame && x.tag && x.nested === 1), `${sectionsUi.length} sections`);
  const rulePoint = await panel.eval(`[...document.querySelectorAll('.nd-section')].map((s) => ({
    heading: s.querySelector('.nd-heading-text').textContent, rule: s.querySelector('.nd-point.nd-on-screen')?.textContent ?? null,
    group: s.querySelector('.nd-point.nd-on-screen')?.parentElement.previousElementSibling?.textContent ?? null }))
    .find((s) => s.rule)`);
  check('an on-screen notice the model left out of its notes is restored as an on-screen point under RULES',
    !!rulePoint && rulePoint.group === 'RULES' && /^Loans longer than 14 days need manager approval\.On screen/.test(rulePoint.rule) && /Batch 12\.0-/.test(rulePoint.heading)
    && /1 on-screen notices, 1 restored by safeguard/.test(serverLog.join('')),
    rulePoint ? `${rulePoint.heading} → ${rulePoint.group}: ${rulePoint.rule}` : 'missing');
  const inlineDiagram = await panel.eval(`[...document.querySelectorAll('.nd-section')].map((s) => ({
    heading: s.querySelector('.nd-heading-text').textContent, nodes: s.querySelectorAll('.nd-diagram svg .node').length }))`);
  check('a section that explains a process shows its diagram inline; others have none',
    inlineDiagram[0]?.nodes === 4 && inlineDiagram.slice(1).every((x) => x.nodes === 0), inlineDiagram.map((x) => `${x.heading}: ${x.nodes} nodes`).join('; '));
  const continued = await panel.eval(`(() => { const s = document.querySelector('.nd-section');
    return { heading: s.querySelector('.nd-heading-text').textContent, points: [...s.querySelectorAll('.nd-points > li')].map((li) => li.querySelector('.nd-text').textContent) }; })()`);
  check('a section continued by a later batch is redrawn with the new points (no reload)',
    continued.points.includes('Continued in the next batch (test double).') && continued.points.length === 4, `${continued.heading}: ${continued.points.length} points`);
  const docOrder = await panel.eval(`[...document.querySelectorAll('#notes-doc > .nd-section, #notes-doc > .nd-learner')].map((n) => n.classList.contains('nd-learner') ? 'mine' : 'ai')`);
  check('my notes sit in video order among AI sections', docOrder.slice(0, 4).join(',') === 'mine,ai,mine,ai', docOrder.join(','));
  writeFileSync(join(out, '03-panel-ai-capturing.png'), await panel.screenshot());

  await click('ai-stop');
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility() && document.querySelector('#diagram svg .node')`, 30000);
  check('Stop ends capture in the panel and removes the page badge', !(await page.eval(`!!document.querySelector('[data-tna-badge]')`)));
  const afterStop = fake.requests.filter((r) => r.kind === 'segment').length;
  // Keep the video playing well before its end, so a segment would be due if capture were still on.
  await page.eval(`new Promise((r) => { const v = document.getElementById('video'); v.addEventListener('seeked', r, { once: true }); v.currentTime = 2; }).then(() => document.getElementById('video').play())`);
  await sleep(16000);
  const stillPlaying = !(await pv()).paused;
  check('no more segments are sent after Stop', fake.requests.filter((r) => r.kind === 'segment').length === afterStop && stillPlaying, `${afterStop} segments`);
  await page.eval(`document.getElementById('video').pause()`);

  // ---- What actually left the extension -----------------------------------------
  const segs = fake.requests.filter((r) => r.kind === 'segment');
  const demoNotes = JSON.parse(readFileSync(join(root, 'content', 'demo-lesson', 'demo-notes.json'), 'utf8'));
  // Only the audio/frame requests: the diagram request after Stop is built from the AI's own notes.
  const allText = segs.flatMap((r) => r.parts.filter((p) => p.text).map((p) => p.text)).join('\n');
  const demoStrings = demoNotes.sections.flatMap((s) => [s.heading, ...s.points.flatMap((p) => [p.text, ...(p.children ?? [])])]).filter((x) => x.length > 12);
  const leaked = demoStrings.filter((x) => allText.includes(x)).length + (allText.includes(demoNotes.diagram.source) ? 1 : 0);
  check('audio/frame requests contain no prewritten demo notes or the on-screen rule text', leaked === 0 && !/14 days/i.test(allText), `${leaked} prewritten strings found`);
  check('batches ask for study notes (not a transcript) with the chosen language and detail',
    segs.every((r) => /not a transcript/.test(r.parts[0].text) && /Write the notes in Urdu/.test(r.parts[0].text) && /Be thorough/.test(r.parts[0].text)));
  check('requests reach the provider with the backend-held key', fake.requests.every((r) => r.key === TEST_KEY && r.path.includes('gemini-3.5-flash-lite:generateContent')));

  const audioOk = segs.map((s) => {
    const a = s.parts.find((p) => p.inlineData?.mimeType === 'audio/wav');
    if (!a) return null;
    const wav = Buffer.from(a.inlineData.data, 'base64');
    const rate = wav.readUInt32LE(24);
    const samples = (wav.length - 44) / 2;
    let sq = 0;
    for (let i = 0; i < samples; i++) { const v = wav.readInt16LE(44 + i * 2) / 32768; sq += v * v; }
    return { rate, sec: samples / rate, rms: Math.sqrt(sq / samples) };
  });
  check('each batch carries a short (≤ 16 s) 16 kHz WAV clip with sound', audioOk.length >= 2 && audioOk.every((a) => a && a.rate === 16000 && a.sec > 1 && a.sec <= 16 && a.rms > 0.01),
    audioOk.map((a) => a && `${a.sec.toFixed(1)}s rms ${a.rms.toFixed(3)}`).join(', '));
  const frames = segs.flatMap((s) => {
    const out = [];
    s.parts.forEach((p, i) => {
      if (p.inlineData?.mimeType !== 'image/jpeg') return;
      const t = Number(/video time ([\d.]+)s/.exec(s.parts[i - 1]?.text ?? '')?.[1]);
      out.push({ t, data: p.inlineData.data });
    });
    return out;
  });
  const ruleFrames = frames.filter((f) => f.t >= 19.5 && f.t < 27);
  ruleFrames.forEach((f) => writeFileSync(join(out, `sent-frame-${f.t.toFixed(1)}s.jpg`), Buffer.from(f.data, 'base64')));
  check('selected frames include the on-screen 14-day rule moment (19.5–27s)',
    ruleFrames.length >= 1 && frames.every((f) => Buffer.from(f.data, 'base64').subarray(0, 2).toString('hex') === 'ffd8'),
    `${frames.length} frames sent at ${frames.map((f) => f.t.toFixed(1)).join(', ')}s`);

  // ---- Exports from the panel (captured as the files the panel downloads) -------------
  await panel.eval(`(() => { window.__downloads = {}; const blobs = new Map(); const make = URL.createObjectURL;
    URL.createObjectURL = (b) => { const u = make(b); blobs.set(u, b); return u; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      const blob = blobs.get(this.href);
      if (!blob || !this.download) return click.call(this);
      blob.arrayBuffer().then((buf) => { const bytes = new Uint8Array(buf); let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        window.__downloads[this.download.split('.').pop()] = btoa(s); });
    }; })()`);
  // Markdown comes as a .zip here: the AI sections' frame screenshots travel with it in images/.
  for (const [f, ext] of [['md', 'zip'], ['docx', 'docx'], ['pdf', 'pdf']]) {
    await panel.eval(`document.querySelector('[data-export="${f}"]').click()`);
    await panel.waitFor(`window.__downloads['${ext}']`, 60000);
    writeFileSync(join(out, `panel-export.${ext}`), Buffer.from(await panel.eval(`window.__downloads['${ext}']`), 'base64'));
  }
  const mdZip = readFileSync(join(out, 'panel-export.zip'));
  const md = readZipEntry(mdZip, 'requesting-a-loaner-laptop-notes.md')?.toString('utf8') ?? '';
  writeFileSync(join(out, 'panel-export.md'), md);
  check('Markdown export bundles each linked frame screenshot in images/',
    [...md.matchAll(/\]\((images\/[^)]+)\)/g)].every((m) => readZipEntry(mdZip, m[1])?.length > 1000) && /!\[Video frame at/.test(md));
  const pdfText = execFileSync('python', ['-c',
    'import sys,pypdfium2 as p; d=p.PdfDocument(sys.argv[1]); print("\\n".join(d[i].get_textpage().get_text_bounded() for i in range(len(d))))',
    join(out, 'panel-export.pdf')], { encoding: 'utf8' });
  const docx = readFileSync(join(out, 'panel-export.docx'));
  check('exports from the panel keep "My notes" and labeled AI notes apart, with the diagram',
    md.includes('## My notes') && md.includes('Ask about the approval rule') && md.includes('## AI notes') && md.includes('TEST DOUBLE')
    && md.includes('```mermaid') && pdfText.includes('My notes') && pdfText.includes('TEST DOUBLE')
    && docx.includes('word/media/image') && docx.includes('.jpeg') && docx.toString('utf8').includes('Ask about the approval rule')
    && md.includes('### [TEST DOUBLE] Batch') && md.includes('**TIPS**') && !md.includes('[Tip]') && md.includes('  - nested item'));

  // ---- Quota exhaustion -------------------------------------------------------
  const aiBefore = (await aiNotes()).length;
  fake.quotaNext = true;
  await page.eval(`new Promise((r) => { const v = document.getElementById('video'); v.addEventListener('seeked', r, { once: true }); v.currentTime = 30; })`);
  await click('ai-start');
  await page.eval(`document.getElementById('video').play()`);
  await panel.waitFor(`document.getElementById('quota-banner').checkVisibility()`, 30000);
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility()`, 10000);
  const banner = await panel.eval(`document.getElementById('quota-banner').textContent`);
  writeFileSync(join(out, '04-panel-quota.png'), await panel.screenshot());
  await page.eval(`document.getElementById('video').pause()`);
  const stored = await panel.eval(`chrome.storage.local.get(null).then((all) => Object.entries(all).filter(([k]) => /^(ai|learner):/.test(k)).map(([k, v]) => [k.split(':')[0], Array.isArray(v) ? v.length : v.sections.length]))`);
  check('quota exhaustion is shown, capture stops, and existing notes are kept',
    /quota/i.test(banner) && /notes are kept/.test(banner) && /37s/.test(banner)
    && !(await page.eval(`!!document.querySelector('[data-tna-badge]')`))
    && (await aiNotes()).length === aiBefore && (await learner()).length === 2
    && JSON.stringify(stored).includes('["learner",2]') && JSON.stringify(stored).includes(`["ai",${aiBefore}]`), banner);
  fake.quotaNext = false;

  // ---- Safety guards ------------------------------------------------------------
  const before = fake.requests.length;
  const foreign = await fetch(`${origin}/api/ai/segment`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageUrl: 'https://intranet.example.com/training/video', segment: { start: 0, end: 5, frames: [{ t: 1, mime: 'image/jpeg', data: '/9j/' }] } }) });
  check('backend refuses segments from any page other than the local demo', foreign.status === 403 && fake.requests.length === before);

  await click('ai-start');
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`document.getElementById('video').play()`);
  await panel.close();
  await sleep(11000);
  check('closing the side panel stops capture on the page', !(await page.eval(`!!document.querySelector('[data-tna-badge]')`)) && fake.requests.length === before);

  const errors = [...page.consoleLines].filter((l) => /EXCEPTION/i.test(l));
  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  await chrome.close();
  server.kill();
  fakeServer.close();
}

writeFileSync(join(out, 'server-log.txt'), serverLog.join(''));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} extension checks passed (AI responses from a local test double). Artifacts in tmp/verify/extension/`);
process.exit(failed.length ? 1 : 0);
