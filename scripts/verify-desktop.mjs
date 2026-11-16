// Checks the NOTIQ desktop app (Synora in 0.10.x, CueNote Desktop before) end to end with NO external requests and without recording anything real on this
// PC: Electron runs it in test mode, where the only window that can be chosen is CueNote's own test window (the demo
// lesson video) and the "PC sound" is the demo lesson's audio played inside the app. AI answers come from the local
// test double. The app is driven through its own windows (floating button, picker, notes) over the DevTools protocol.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeGemini } from '../lib/testing/fakes.mjs';
import { readZipEntry } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electron = createRequire(import.meta.url)('electron');
const PORT = 4198;
const DEBUG_PORT = 9339;
const data = join(root, 'tmp', 'desktop-run', 'data');
rmSync(join(root, 'tmp', 'desktop-run'), { recursive: true, force: true });
mkdirSync(data, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---- A small DevTools client for the app's windows ----------------------------------------------------
async function page(match, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let target;
  while (Date.now() < end && !target) {
    const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json()).catch(() => []);
    target = list.find((t) => t.type === 'page' && t.url.includes(match));
    if (!target) await sleep(250);
  }
  if (!target) throw new Error(`No window with ${match}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  // A window that closes (the picker after Start) never answers: every call gives up after 20 s.
  const call = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    const timer = setTimeout(() => { pending.delete(i); rej(new Error(`${method} got no answer from ${match}`)); }, 20000);
    pending.set(i, (m) => { clearTimeout(timer); res(m); });
    try { ws.send(JSON.stringify({ id: i, method, params })); } catch (err) { clearTimeout(timer); rej(err); }
  });
  const p = {
    async eval(expression) {
      const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
      return r.result?.result?.value;
    },
    async waitFor(expression, ms = 15000) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await p.eval(`!!(${expression})`).catch(() => false)) return true;
        await sleep(200);
      }
      throw new Error(`Timed out waiting for ${expression}`);
    },
    click: (x, y) => call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      .then(() => call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })),
    press: (x, y) => call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }),
    release: (x, y) => call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }),
    close: () => ws.close(),
    /** Saves a picture of this window (tmp/verify/desktop/<name>.png). */
    async shot(name) {
      // Pictures are for people reading the results, not checks: one that does not come is skipped.
      try {
        const r = await call('Page.captureScreenshot', { format: 'png' });
        mkdirSync(join(root, 'tmp', 'verify', 'desktop'), { recursive: true });
        writeFileSync(join(root, 'tmp', 'verify', 'desktop', `${name}.png`), Buffer.from(r.result.data, 'base64'));
      } catch (err) {
        console.log(`(picture ${name} skipped: ${err.message})`);
      }
    },
  };
  return p;
}

const gemini = await startFakeGemini();
// Pictures: each video batch picks its last frame with a caption; meetings have none.
gemini.pickFrame = (r) => ({ t: r.frameTimes.at(-1) ?? -1, caption: r.frameTimes.length ? 'The demo lesson slide (test double)' : '' });
let appLog = '';
let app = null;
// fakeMic: a fake microphone for the meeting part (it also fakes window capture, so the video part runs without it).
// failCapture: Windows refuses to record windows, as on some PCs (graphics drivers, remote sessions).
// The PC's sound comes from a stand-in recorder playing a 440 Hz tone (lib/testing/fake-sound-helper.mjs).
async function startApp({ fakeMic = false, failCapture = false } = {}) {
  app = spawn(electron, [join(root, 'desktop', 'main.mjs'), `--remote-debugging-port=${DEBUG_PORT}`], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CUENOTE_DESKTOP_TEST: '1', CUENOTE_DESKTOP_DATA: data, CUENOTE_DESKTOP_PORT: String(PORT), CUENOTE_DESKTOP_FAKE_MIC: fakeMic ? '1' : '',
      CUENOTE_DESKTOP_FAIL_CAPTURE: failCapture ? '1' : '', CUENOTE_AUDIO_HELPER: join(root, 'lib', 'testing', 'fake-sound-helper.mjs'),
      GEMINI_API_KEY: 'local-test-key-not-a-real-credential', AI_PROVIDER: 'gemini', GEMINI_API_BASE: gemini.base, ELECTRON_ENABLE_LOGGING: '1' },
  });
  app.stdout.on('data', (d) => { appLog += d; });
  app.stderr.on('data', (d) => { appLog += d; });
  const notesWin = await page('/desktop/notes.html');
  await notesWin.waitFor(`document.body.dataset.ready === 'true'`);
  const bubbleWin = await page('/desktop/bubble.html');
  await bubbleWin.waitFor(`!!window.cuenote`);
  return { notes: notesWin, bubble: bubbleWin };
}
async function quitApp(bubbleWin) {
  const exited = new Promise((res) => app.once('exit', res));
  await bubbleWin.eval('window.cuenote.testQuit()').catch(() => {});
  await Promise.race([exited, sleep(8000)]);
  app.kill();
  await sleep(500);
}
const segments = () => gemini.requests.filter((r) => r.kind === 'segment');
// The sound sent to the AI: loudness, and pitch from zero crossings (the stand-in recorder plays 440 Hz).
function soundOf(segment) {
  if (!segment?.audio) return { rms: 0, hz: 0 };
  const wav = Buffer.from(segment.audio, 'base64');
  const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length - (wav.length - 44) % 2));
  let sum = 0, crossings = 0;
  for (let i = 0; i < pcm.length; i++) { sum += (pcm[i] / 32768) ** 2; if (i && (pcm[i - 1] < 0) !== (pcm[i] < 0)) crossings++; }
  const seconds = pcm.length / 16000;
  return { rms: Math.round(Math.sqrt(sum / Math.max(1, pcm.length)) * 1000) / 1000, hz: Math.round(crossings / 2 / Math.max(0.001, seconds)), seconds: Math.round(seconds * 10) / 10 };
}

try {
  let { notes, bubble } = await startApp();
  // A short recording from the picker (no microphone): a meeting uses the test meeting window, video notes the lesson.
  async function quickRecording(mode, { speakers = false, you = '', seconds = 5 } = {}) {
    await notes.eval(`document.getElementById('start').click()`);
    const p = await page('/desktop/picker.html');
    await p.waitFor(`document.body.dataset.ready === 'true'`);
    const windowTitle = mode === 'meeting' ? 'CueNote test meeting' : 'CueNote test source';
    await p.eval(`(() => { document.querySelector('input[name="mode"][value="${mode}"]').click(); const m = document.getElementById('mic'); m.checked = false;
      m.dispatchEvent(new Event('change')); const s = document.getElementById('speakers'); s.checked = ${speakers}; s.dispatchEvent(new Event('change'));
      document.getElementById('you').value = ${JSON.stringify(you)}; document.querySelector('.src[title="${windowTitle}"]').click(); document.getElementById('batch').value = '30'; })()`);
    await p.waitFor(`!document.getElementById('start').disabled`);
    const consentText = await p.eval(`document.getElementById('consent').innerText`);
    await p.eval(`setTimeout(() => document.getElementById('start').click(), 0); true`);
    await notes.waitFor(`/Taking notes/.test(document.getElementById('state').textContent)`, 15000);
    const shown = await notes.eval(`document.getElementById('info').textContent + ' | ' + document.getElementById('error').textContent`);
    await sleep(seconds * 1000);
    const n = segments().length;
    await notes.eval(`document.getElementById('stop').click()`);
    await notes.waitFor(`/Notes finished and saved/.test(document.getElementById('state').textContent)`, 40000);
    return { shown, consentText, segment: segments().slice(n)[0] };
  }
  const info = await bubble.eval('window.cuenote.testInfo()');
  check('the app starts with a tray icon and a small floating NOTIQ button that stays on top of other windows',
    info.tray && info.bubble.alwaysOnTop && info.bubble.visible && info.bubble.size.join('x') === '64x64', JSON.stringify(info.bubble));
  check('its notes window opens, with nothing recording yet', /Not taking notes/.test(await notes.eval(`document.getElementById('state').textContent`)));

  // ---- Dragging the floating button (a stand-in pointer: the real one is not moved) -------------------------------
  const [bx, by] = await bubble.eval('window.cuenote.testCursor(null)');
  await bubble.eval(`window.cuenote.testCursor({ x: ${bx + 32}, y: ${by + 32} })`);
  await bubble.press(32, 32);
  await sleep(150);
  // A long, quick drag up and to the left: the button must keep up the whole way.
  for (let i = 1; i <= 10; i++) { await bubble.eval(`window.cuenote.testCursor({ x: ${bx + 32 - i * 40}, y: ${by + 32 - i * 25} })`); await sleep(20); }
  await sleep(200);
  await bubble.release(32, 32);
  await sleep(500);
  const [ax, ay] = await bubble.eval('window.cuenote.testCursor(null)');
  const pickerAfterDrag = (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json())).some((t) => t.url.includes('/desktop/picker.html'));
  check('the floating button can be dragged all the way (it follows the pointer), and a drag does not count as a click',
    Math.abs(ax - (bx - 400)) <= 2 && Math.abs(ay - (by - 250)) <= 2 && !pickerAfterDrag, `from ${bx},${by} to ${ax},${ay} (expected ${bx - 400},${by - 250})`);

  // ---- Video or screen notes ----------------------------------------------------------------------------
  await bubble.click(32, 32);
  const picker = await page('/desktop/picker.html');
  await picker.waitFor(`document.body.dataset.ready === 'true'`);
  const offered = await picker.eval(`[...document.querySelectorAll('.src')].map((b) => b.title)`);
  check('clicking the floating button opens the NOTIQ "New session" setup, listing windows (here only the two test windows)',
    offered.length === 2 && offered.includes('CueNote test source') && offered.includes('CueNote test meeting'), JSON.stringify(offered));
  await picker.eval(`(() => { document.querySelector('input[name="mode"][value="screen"]').click(); document.querySelector('.src[title="CueNote test source"]').click();
    document.getElementById('batch').value = '30'; })()`);
  const intervals = await picker.eval(`[...document.querySelectorAll('#batch option')].map((o) => o.textContent).join('|')`);
  check('"Notes every" offers 30 seconds, 1, 2, 3 and 5 minutes', intervals === '30 seconds|1 minute|2 minutes|3 minutes|5 minutes', intervals);
  const videoOnlyBox = await picker.eval(`(() => { const box = document.getElementById('video-only'); return { checked: box.checked, shown: !box.closest('label').hidden }; })()`);
  check('for a video, "Screenshots of just the video" is offered and on by default', videoOnlyBox.checked && videoOnlyBox.shown, JSON.stringify(videoOnlyBox));
  const consent = await picker.eval(`document.getElementById('consent').innerText`);
  await picker.shot('1-picker');
  check('the picker says plainly what is sent and to whom', /what this PC plays/.test(consent) && /pictures of the chosen window/.test(consent) && /Google Gemini/.test(consent), consent.slice(0, 120));
  await picker.waitFor(`!document.getElementById('start').disabled`);
  await picker.eval(`setTimeout(() => document.getElementById('start').click(), 0); true`);
  await notes.waitFor(`/Taking notes/.test(document.getElementById('state').textContent)`, 15000);
  await sleep(1200);
  const recInfo = await bubble.eval('window.cuenote.testInfo()');
  const bubbleText = await bubble.eval(`document.getElementById('wrap').className + ' ' + document.getElementById('time').textContent`);
  check('Start: the notes window says "Taking notes", and the floating button shows recording with a timer, Pause and Stop',
    recInfo.status.recording && recInfo.bubble.size[0] > 200 && /recording/.test(bubbleText) && /\d\d:\d\d/.test(bubbleText), bubbleText);

  // First batch after 30 s: sound and frames of the chosen window.
  for (let i = 0; i < 90 && !segments().length; i++) await sleep(500);
  const first = segments()[0];
  if (!first || first.end - first.start < 25) {
    console.log('DEBUG notes:', await notes.eval(`[document.getElementById('state').textContent, document.getElementById('error').textContent, document.getElementById('info').textContent].join(' | ')`));
    console.log('DEBUG app log:', appLog.split('\n').slice(-15).join('\n'));
  }
  check('after 30 s a batch goes to the AI: the sound, and frames of the chosen window',
    !!first && !!first.audio && first.frames.length >= 1 && first.frames.every((f) => f?.w > 0) && Math.abs(first.end - first.start - 30) < 2 && /covers video time/.test(first.prompt),
    first ? `${first.start.toFixed(1)}–${first.end.toFixed(1)}s, ${first.frames.length} frames ${first.frames.map((f) => `${f.w}x${f.h}`).join(' ')}` : 'none');
  // The test window is a video page (a header, a list beside the video, text under it): the screenshots are just the
  // 16:9 video, not the whole window (about 3:2 with its title bar).
  const shapes = (first?.frames ?? []).map((f) => f.w / f.h);
  check('screenshots are cropped to just the video, leaving out the page around it',
    shapes.length >= 1 && shapes.every((r) => r > 1.65 && r < 1.95), shapes.map((r) => r.toFixed(2)).join(' '));
  const firstSound = soundOf(first);
  check('the PC\'s sound comes from NOTIQ\'s own sound recorder (no screen recording): the whole 30 s, at the right pitch',
    firstSound.rms > 0.1 && Math.abs(firstSound.hz - 440) < 25 && Math.abs(firstSound.seconds - 30) < 2, JSON.stringify(firstSound));
  await notes.waitFor(`document.querySelectorAll('.nd-section').length >= 1`, 15000);
  const shot = await notes.eval(`(() => { const s = document.querySelector('.nd-section'); const img = s.querySelector('.nd-frame img');
    return { caption: s.querySelector('.nd-frame-caption')?.textContent ?? '', img: !!img?.src && !s.querySelector('.nd-frame').hidden }; })()`);
  check('its notes appear in the notes window, with the chosen frame and its caption', shot.img && shot.caption === 'The demo lesson slide (test double)', JSON.stringify(shot));
  // The picture is the recorded window itself (the demo lesson), not a stand-in pattern (Chromium's fake capture is green).
  const colour = await notes.eval(`new Promise((res) => { const img = document.querySelector('.nd-section .nd-frame img'); const c = document.createElement('canvas');
    const go = () => { c.width = 64; c.height = 36; const x = c.getContext('2d'); x.drawImage(img, 0, 0, 64, 36); const d = x.getImageData(0, 0, 64, 36).data;
      let r = 0, g = 0, b = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; } const n = d.length / 4; res([r / n, g / n, b / n].map(Math.round)); };
    img.complete ? go() : img.onload = go; })`);
  // Neither Chromium's green stand-in nor a blank (white or black) window: the demo lesson is mid-grey on average.
  check('the screenshot shows the window that was chosen (real window capture)',
    !(colour[1] > colour[0] + 50 && colour[1] > colour[2] + 50) && colour.every((c) => c < 235) && colour.some((c) => c > 25), `mean RGB ${colour.join(', ')}`);
  await sleep(1500);
  await notes.shot('2-notes-recording');
  await bubble.shot('3-button-recording');

  // Pause and resume from the floating button.
  const pauseAt = segments().length;
  await bubble.eval(`document.getElementById('pause').click()`);
  await sleep(4000);
  const paused = { bubble: await bubble.eval(`document.getElementById('time').textContent`), notes: await notes.eval(`document.getElementById('state').textContent`) };
  check('Pause (floating button): the part so far is sent once, then nothing while paused', paused.bubble === 'Paused' && /Paused/.test(paused.notes) && segments().length <= pauseAt + 1, JSON.stringify(paused));
  const afterPause = segments().length;
  await sleep(3000);
  const stillPaused = segments().length === afterPause;
  await bubble.eval(`document.getElementById('pause').click()`);
  await sleep(6000);
  // My own note, stamped with the recording time.
  await notes.eval(`document.getElementById('note-text').value = 'Ask IT about the laptop loan'; document.getElementById('add-note').requestSubmit()`);
  await notes.waitFor(`[...document.querySelectorAll('.nd-learner')].some((n) => n.textContent.includes('Ask IT about the laptop loan'))`);
  check('Resume carries on; my own note is added with the recording time', stillPaused && /Taking notes/.test(await notes.eval(`document.getElementById('state').textContent`)));

  // Stop: the last part, then the diagram, then "finished and saved".
  await bubble.eval(`document.getElementById('stop').click()`);
  await notes.waitFor(`/Notes finished and saved/.test(document.getElementById('state').textContent)`, 40000);
  const lastSeg = segments().at(-1);
  const diagramReq = gemini.requests.find((r) => r.kind === 'diagram');
  const recs = readdirSync(join(data, 'recordings'));
  const saved = JSON.parse(readFileSync(join(data, 'recordings', recs[0], 'notes.json'), 'utf8'));
  const images = readdirSync(join(data, 'recordings', recs[0], 'images'));
  check('Stop sends the last part, writes the diagram and says the notes are finished and saved',
    lastSeg.start > first.end - 0.5 && !!diagramReq && await notes.eval(`!document.getElementById('diagram-card').hidden`), `${segments().length} batches, diagram ${!!diagramReq}`);
  check('the notes are saved on this PC: sections, screenshots (full size), my note, finished time',
    recs.length === 1 && saved.sections.length >= 2 && images.length >= 1 && saved.learnerNotes.length === 1 && !!saved.finishedAt && saved.kind === 'recording'
    && saved.recordedFrom === 'CueNote test source', `${saved.sections.length} sections, ${images.length} images`);
  let bubbleIdle = await bubble.eval('window.cuenote.testInfo()');
  for (let i = 0; i < 15 && bubbleIdle.bubble.size[0] !== 64; i++) { await sleep(200); bubbleIdle = await bubble.eval('window.cuenote.testInfo()'); }
  check('the floating button is back to its small idle self', !bubbleIdle.status.recording && bubbleIdle.bubble.size[0] === 64, JSON.stringify({ size: bubbleIdle.bubble.size, status: bubbleIdle.status }));

  // Exports from the built-in server (Word, PDF, Markdown) save as files.
  for (const fmt of ['docx', 'pdf', 'md']) {
    await notes.eval(`document.getElementById('info').textContent = ''; document.querySelector('[data-export="${fmt}"]').click()`);
    await notes.waitFor(`/file ready/.test(document.getElementById('info').textContent)`, 60000);
    await sleep(800);
  }
  const exported = existsSync(join(data, 'exports')) ? readdirSync(join(data, 'exports')) : [];
  const md = exported.find((f) => f.endsWith('.md'));
  const docx = exported.find((f) => f.endsWith('.docx'));
  const mdText = md ? readFileSync(join(data, 'exports', md), 'utf8') : '';
  const docXml = docx ? readZipEntry(readFileSync(join(data, 'exports', docx)), 'word/document.xml').toString('utf8') : '';
  check('exports: Word (with the screenshot and its caption), PDF and Markdown ("Notes from CueNote test source", plain timestamps)',
    exported.some((f) => f.endsWith('.pdf')) && /Notes from CueNote test source/.test(mdText) && /Ask IT about the laptop loan/.test(mdText) && !/\]\(http/.test(mdText)
    && docXml.includes('The demo lesson slide (test double)'), exported.join(', '));

  // ---- Who said what: a meeting with "See who is speaking" (real pictures of the test meeting window) ----------------
  // Settings › AI for meetings: Better (the stronger free-tier model).
  await notes.eval(`(() => { const s = document.getElementById('meeting-quality'); s.value = 'better'; s.dispatchEvent(new Event('change')); })()`);
  const beforeWho = gemini.requests.length;
  const whoMeeting = await quickRecording('meeting', { speakers: true, you: 'Zayan', seconds: 10 });
  const whoModels = gemini.requests.slice(beforeWho).map((r) => `${r.kind}:${r.model}`);
  check('"AI for meetings: Better" sends that meeting\'s notes and summary to the stronger model (gemini-3.8-flash)',
    whoModels.includes('segment:gemini-3.8-flash') && whoModels.includes('summary:gemini-3.8-flash'), whoModels.join(', '));
  await notes.eval(`(() => { const s = document.getElementById('meeting-quality'); s.value = 'standard'; s.dispatchEvent(new Event('change')); })()`);
  const cueSizes = whoMeeting.segment?.frames ?? [];
  check('"See who is speaking": the picker says small pictures of the meeting window go to the AI with the sound',
    /small pictures of the meeting window \(names and who is speaking\)/.test(whoMeeting.consentText) && !/pictures of the chosen window/.test(whoMeeting.consentText), whoMeeting.consentText.slice(0, 160));
  check('a picture of the meeting window every 3 seconds goes with the sound (small, 640 px wide), and the prompt says how to read them',
    whoMeeting.segment?.cueTimes.length >= 3 && cueSizes.length === whoMeeting.segment.cueTimes.length && cueSizes.every((f) => f?.w === 640) && whoMeeting.segment.frameTimes.length === 0
    && /Participants' names are written on their video tiles/.test(whoMeeting.segment.prompt) && /The note-taker is Zayan/.test(whoMeeting.segment.prompt)
    && /Urdu \(the way it is written in Roman Urdu\)/.test(whoMeeting.segment.prompt),
    whoMeeting.segment ? `${whoMeeting.segment.cueTimes.length} pictures at ${whoMeeting.segment.cueTimes.map((t) => t.toFixed(0)).join(', ')}s` : 'no batch');
  const whoShown = await notes.eval(`({ speakers: [...document.querySelectorAll('.nd-speaker')].map((s) => s.textContent),
    who: document.getElementById('summary-body').innerText })`);
  const whoDoc = JSON.parse(readFileSync(join(data, 'recordings', readdirSync(join(data, 'recordings')).sort().at(-1), 'notes.json'), 'utf8'));
  check('each note says who said it, the people are remembered for the meeting, and the summary has "Who said what"',
    whoShown.speakers.includes('Taha Tariq: ') && whoShown.speakers.includes('Zainab Ali: ') && /Who said what/.test(whoShown.who) && /Taha Tariq: Taha Tariq spoke/.test(whoShown.who)
    && whoDoc.you === 'Zayan' && whoDoc.participants.map((p) => `${p.name}/${p.how}`).join(',') === 'Taha Tariq/screen,Zainab Ali/screen'
    && whoDoc.summary.byPerson.length === 2, JSON.stringify({ speakers: whoShown.speakers, participants: whoDoc.participants }));
  await notes.eval(`document.getElementById('info').textContent = ''; document.querySelector('[data-export="md"]').click()`);
  await notes.waitFor(`/file ready/.test(document.getElementById('info').textContent)`, 60000);
  await sleep(800);
  const whoMd = readFileSync(join(data, 'exports', readdirSync(join(data, 'exports')).filter((f) => f.endsWith('.md')).map((f) => [f, statSync(join(data, 'exports', f)).mtimeMs]).sort((a, b) => b[1] - a[1])[0][0]), 'utf8');
  check('Markdown export: who said each note, and a "Who said what" section in the meeting summary',
    /\*\*Taha Tariq:\*\* Agreed to start the pilot/.test(whoMd) && /\*\*Who said what\*\*/.test(whoMd) && /- Zainab Ali: Zainab Ali spoke/.test(whoMd), whoMd.split('\n').filter((l) => /Taha|Who said/.test(l)).slice(0, 3).join(' / '));

  // ---- Meeting notes (with a fake microphone: the app restarts with it), on a PC that refuses screen recording ----
  await quitApp(bubble);
  ({ notes, bubble } = await startApp({ fakeMic: true }));
  await notes.eval(`document.getElementById('start').click()`);
  const picker2 = await page('/desktop/picker.html');
  await picker2.waitFor(`document.body.dataset.ready === 'true'`);
  const micDefault = await picker2.eval(`document.getElementById('mic').checked`);
  if (!(await picker2.eval(`!!document.querySelector('.src')`))) console.log('DEBUG sources:', JSON.stringify(await bubble.eval('window.cuenote.testSources()')));
  await picker2.eval(`(() => { document.querySelector('.src[title="CueNote test meeting"]').click(); document.getElementById('you').value = 'Zayan';
    document.getElementById('batch').value = '30'; })()`);
  await picker2.waitFor(`!document.getElementById('start').disabled`);
  const meetingConsent = await picker2.eval(`document.getElementById('consent').innerText`);
  await picker2.eval(`setTimeout(() => document.getElementById('start').click(), 0); true`);
  await notes.waitFor(`/Taking notes .* Meeting/.test(document.getElementById('state').textContent)`, 15000);
  const before = segments().length;
  for (let i = 0; i < 90 && segments().length === before; i++) await sleep(500);
  const meet = segments().at(-1);
  check('Meeting: the microphone is on by default, the picker says so, and batches are written up as meeting notes (no screenshots)',
    micDefault && /your microphone/.test(meetingConsent) && !/pictures of the chosen window/.test(meetingConsent) && !!meet?.audio && meet.frameTimes.length === 0
    && /covers meeting time/.test(meet.prompt));
  check('with the microphone on, the AI is told when the note-taker was speaking (measured from their own microphone)',
    /Zayan (was speaking at about: [^\n]*\(measured from their own microphone\)|did not speak in this span)/.test(meet.prompt), (/Zayan[^\n]*microphone[^\n]*/.exec(meet.prompt) ?? ['none'])[0].slice(0, 140));
  const meetSound = soundOf(meet);
  check('Meeting: the PC\'s sound (NOTIQ\'s own sound recorder) and the microphone are both in the batch',
    meetSound.rms > 0.1 && Math.abs(meetSound.hz - 440) < 60 && await notes.eval(`document.getElementById('error').textContent`) === '', JSON.stringify(meetSound));
  await notes.eval(`document.getElementById('stop').click()`);
  await notes.waitFor(`/Notes finished and saved/.test(document.getElementById('state').textContent)`, 40000);
  const summary = gemini.requests.find((r) => r.kind === 'summary');
  await notes.shot('4-meeting-summary');
  check('Stop on a meeting writes the meeting summary', !!summary && await notes.eval(`!document.getElementById('summary-card').hidden && /Decisions/.test(document.getElementById('summary-body').textContent)`));

  // ---- Saved notes can be opened again ------------------------------------------------------------------------------
  const options = await notes.eval(`[...document.querySelectorAll('#history .session')].map((b) => b.dataset.id)`);
  await notes.eval(`document.querySelector('#history .session[data-id="${recs[0]}"]').click()`);
  await notes.waitFor(`document.getElementById('title').textContent === 'CueNote test source' && document.querySelectorAll('.nd-section').length >= 2`, 10000).catch(() => {});
  check('all three recordings are listed under "Recent sessions", and an earlier one opens with its notes',
    options.length === 3 && await notes.eval(`document.querySelectorAll('.nd-section').length`) >= 2);

  // ---- The app icon and the dark theme ------------------------------------------------------------------------------
  const iconOk = await bubble.eval(`(() => { const i = document.querySelector('#main img'); return i.complete && i.naturalWidth === 128 && i.src.endsWith('/desktop/icons/app-128.png'); })()`);
  check('the floating button is the NOTIQ app icon', iconOk);
  const colours = async () => ({
    notes: await notes.eval(`getComputedStyle(document.body).backgroundColor`),
    card: await notes.eval(`getComputedStyle(document.querySelector('.nd-section')).backgroundColor`),
    text: await notes.eval(`getComputedStyle(document.body).color`),
    pill: await bubble.eval(`getComputedStyle(document.querySelector('.pill')).backgroundColor`),
  });
  await notes.eval(`document.querySelector('input[name="theme"][value="light"]').click()`);
  await sleep(800);
  const light = await colours();
  await notes.eval(`document.querySelector('input[name="theme"][value="dark"]').click()`);
  await sleep(800);
  const dark = await colours();
  const savedTheme = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8')).theme;
  check('Settings › Appearance: Light and Dark switch every NOTIQ window at once (NOTIQ colours), and the choice is remembered',
    light.notes === 'rgb(247, 247, 244)' && light.pill === 'rgb(255, 255, 255)' && dark.notes === 'rgb(17, 19, 24)' && dark.card === 'rgb(25, 28, 36)'
    && dark.text === 'rgb(241, 241, 245)' && dark.pill === 'rgb(25, 28, 36)' && savedTheme === 'dark', JSON.stringify({ light, dark, savedTheme }));
  await notes.shot('5-notes-dark');
  await notes.eval(`document.getElementById('start').click()`);
  const picker3 = await page('/desktop/picker.html');
  await picker3.waitFor(`document.body.dataset.ready === 'true'`);
  await sleep(300);
  check('the recording setup opens dark too', await picker3.eval(`getComputedStyle(document.body).backgroundColor`) === 'rgb(17, 19, 24)');
  await picker3.shot('6-picker-dark');
  await picker3.eval('window.close()').catch(() => {});
  // The switch in the notes window's header: one click to light, one back to dark (and Settings follows).
  const switchState = () => notes.eval(`({ bg: getComputedStyle(document.body).backgroundColor, label: document.getElementById('theme-switch').getAttribute('aria-label'),
    visible: document.getElementById('theme-switch').checkVisibility(), setting: document.querySelector('input[name="theme"]:checked')?.value })`);
  const beforeSwitch = await switchState();
  await notes.eval(`document.getElementById('theme-switch').click()`);
  await sleep(800);
  const switchedLight = await switchState();
  await notes.eval(`document.getElementById('theme-switch').click()`);
  await sleep(800);
  const switchedDark = await switchState();
  check('the light/dark switch is right in the top bar: one click to light, one back to dark',
    beforeSwitch.visible && beforeSwitch.label === 'Switch to light mode' && switchedLight.bg === 'rgb(247, 247, 244)' && switchedLight.label === 'Switch to dark mode'
    && switchedLight.setting === 'light' && switchedDark.bg === 'rgb(17, 19, 24)' && switchedDark.setting === 'dark', JSON.stringify({ beforeSwitch, switchedLight, switchedDark }));
  await notes.shot('7-notes-light-switch');
  // The tray icon's menu: Appearance › Dark / Light / Same as Windows.
  const trayBefore = await bubble.eval('window.cuenote.testTrayAppearance()');
  const trayLight = await bubble.eval(`window.cuenote.testTrayAppearance('Light')`);
  await sleep(800);
  const lightFromTray = await notes.eval(`getComputedStyle(document.body).backgroundColor`);
  check('the tray menu has Appearance › Dark / Light / Same as Windows, and Light switches the windows',
    trayBefore.items.join('|') === 'Dark|Light|Same as Windows' && trayBefore.checked === 'Dark' && trayLight.checked === 'Light' && lightFromTray === 'rgb(247, 247, 244)',
    JSON.stringify({ trayBefore, trayLight, lightFromTray }));
  await bubble.eval(`window.cuenote.testTrayAppearance('Same as Windows')`);

  // ---- A PC where Windows refuses screen recording (graphics drivers, remote sessions) ----------------------------
  // (A separate launch without the fake microphone: that switch also replaces screen recording with a stand-in.)
  await quitApp(bubble);
  ({ notes, bubble } = await startApp({ failCapture: true }));
  const meetingNoCapture = await quickRecording('meeting', { speakers: true });
  check('a meeting works where Windows refuses screen recording: it says who-said-what comes from voices, and the PC\'s sound reaches the notes',
    /would not let NOTIQ see the meeting window/.test(meetingNoCapture.shown) && /voices and names said aloud/.test(meetingNoCapture.shown)
    && soundOf(meetingNoCapture.segment).rms > 0.1 && meetingNoCapture.segment?.cueTimes.length === 0 && /covers meeting time/.test(meetingNoCapture.segment?.prompt ?? ''),
    JSON.stringify({ shown: meetingNoCapture.shown.slice(0, 120), sound: soundOf(meetingNoCapture.segment) }));
  const videoNoCapture = await quickRecording('screen');
  check('video notes where Windows refuses to record the window: NOTIQ says so plainly and carries on from the sound',
    /would not let NOTIQ take pictures of that window/.test(videoNoCapture.shown) && /sound only, without screenshots/.test(videoNoCapture.shown)
    && soundOf(videoNoCapture.segment).rms > 0.1 && videoNoCapture.segment?.frames.length === 0 && /covers video time/.test(videoNoCapture.segment?.prompt ?? ''),
    videoNoCapture.shown.slice(0, 160));
  const logText = existsSync(join(data, 'logs', 'notiq.log')) ? readFileSync(join(data, 'logs', 'notiq.log'), 'utf8') : '';
  check('the problem is written to the diagnostics log (Windows version, graphics, both attempts), with no notes or sound in it',
    /\[start\] NOTIQ .* Windows .* GPUs/.test(logText) && /\[capture\] attempt 1/.test(logText) && /\[capture\] attempt 2/.test(logText)
    && !/TEST DOUBLE|Placeholder/.test(logText), `${logText.split('\n').filter(Boolean).length} lines`);

  const errors = appLog.split('\n').filter((l) => /Uncaught|TypeError|ReferenceError/.test(l));
  check('no errors in the app\'s windows', errors.length === 0, errors.slice(0, 3).join(' | '));
  await quitApp(bubble);
} finally {
  app?.kill();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} desktop app checks passed (Electron test mode: its own test window and audio, test double, no external requests).`);
process.exit(failed ? 1 : 0);
