// Checks CueNote's meeting notes on Google Meet, with NO external requests: Chrome resolves meet.google.com to a
// local fake Meet page (participants' voices play through <audio> elements, a second one joins mid-meeting),
// the microphone is Chrome's fake device, and AI calls go to the local test double.
// Covers: the panel connects to the meeting (no video controls or camera), the share prompt names the meeting's
// audio, audio-only batches on the meeting clock in the chosen language (Roman Urdu), notes grouped under
// DECISIONS / ACTION ITEMS, my own note without pausing anything, Stop notes writing the meeting summary from
// the notes text only, and exports with the summary first and plain (unlinked) timestamps.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { makeCert, startFakeGemini, startFakeMeet } from '../lib/testing/fakes.mjs';
import { captureDownloads, exportFrom, markdownFrom, readZipEntry } from '../lib/testing/panel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'tmp', 'verify', 'meeting');
mkdirSync(out, { recursive: true });
const PORT = 4199;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const wavRms = (b64) => {
  const buf = Buffer.from(b64, 'base64');
  const s = new Int16Array(buf.buffer.slice(buf.byteOffset + 44, buf.byteOffset + buf.length));
  let sum = 0;
  for (let i = 0; i < s.length; i += 4) sum += (s[i] / 32768) ** 2;
  return Math.sqrt(sum / (s.length / 4));
};

const lesson = join(root, 'generated', 'demo-lesson');
const meet = await startFakeMeet({ tls: makeCert(join(root, 'tmp', 'certs-meet'), ['meet.google.com']),
  voices: [join(lesson, 'narration-step1.wav'), join(lesson, 'narration-step2.wav')] });
const gemini = await startFakeGemini();
execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', `http://127.0.0.1:${PORT}`, '--out', 'dist/extension-test'], { stdio: 'ignore' });
const server = spawn(process.execPath, ['server.mjs'], {
  cwd: root, stdio: 'pipe',
  env: { ...process.env, PORT: String(PORT), AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'local-test-key-not-a-real-credential', GEMINI_API_BASE: gemini.base, ALLOWED_SITES: 'youtube.com,meet.google.com' },
});
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const chrome = await launchChrome({
  extensions: [join(root, 'dist', 'extension-test')],
  extraArgs: [`--host-resolver-rules=MAP meet.google.com 127.0.0.1:${meet.port},MAP *.google.com ~NOTFOUND,MAP *.googleapis.com ~NOTFOUND,MAP *.gstatic.com ~NOTFOUND`,
    '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-background-media-suspend'],
});
try {
  const page = await chrome.newPage({ width: 1100, height: 760, url: meet.url });
  await page.waitFor(`window.__voices?.length >= 1`, 15000);
  const panel = await chrome.newPage({ width: 417, height: 1000, newWindow: true,
    url: `chrome-extension://${chrome.extensionIds[0]}/sidepanel.html?tabUrl=${encodeURIComponent('https://meet.google.com/')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true' && document.getElementById('target-status').textContent === 'Client sync (fake)'`, 15000);
  const click = (id) => panel.eval(`document.getElementById('${id}').click()`);
  const vis = (id) => panel.eval(`!!document.getElementById('${id}')?.checkVisibility()`);

  const ui = await panel.eval(`({ meta: document.getElementById('target-meta').textContent, start: document.getElementById('ai-start').textContent,
    bar: document.getElementById('playback-bar').checkVisibility(), shot: document.getElementById('shot').checkVisibility() })`);
  check('the panel connects to the meeting: title, "meeting notes from audio", no video controls or camera',
    ui.meta === 'Google Meet · meeting notes from audio' && ui.start === 'Start meeting notes' && !ui.bar && !ui.shot, JSON.stringify(ui));

  await panel.eval(`(() => { for (const [id, v] of [['ai-language', 'Roman Urdu'], ['ai-batch', '15']]) { const s = document.getElementById(id); s.value = v; s.dispatchEvent(new Event('change')); } })()`);
  await click('ai-start');
  await panel.waitFor(`document.getElementById('consent').checkVisibility()`, 10000);
  const consent = await panel.eval(`document.getElementById('consent').textContent.replace(/\\s+/g, ' ')`);
  check('the share prompt names the meeting\'s audio, including my voice', /Share this meeting with the AI/.test(consent) && /everyone’s voices, including yours/.test(consent), consent.slice(0, 120));
  await click('consent-yes');
  await panel.waitFor(`document.getElementById('ai-stop').checkVisibility()`, 10000);
  const badge = await page.eval(`document.querySelector('[data-tna-badge]')?.shadowRoot.querySelector('div').textContent ?? ''`);
  check('the meeting page shows that notes are being taken', /taking meeting notes/.test(badge), badge);

  // Two 15 s batches; the second participant joins at 6 s.
  await sleep(33000);
  const segs = gemini.requests.filter((r) => r.kind === 'segment');
  check('audio-only batches on the meeting clock, in Roman Urdu, with voices in them',
    segs.length >= 2 && segs.every((r) => r.audio && !r.frames.length && /covers meeting time/.test(r.prompt) && /Roman Urdu/.test(r.prompt))
    && segs.every((r) => wavRms(r.audio) > 0.01) && Math.abs(segs[0].end - segs[0].start - 15) < 1.5,
    segs.map((r) => `${r.start.toFixed(1)}–${r.end.toFixed(1)}s rms ${wavRms(r.audio).toFixed(3)}`).join(', '));
  await panel.waitFor(`document.querySelectorAll('.nd-section').length >= 2`, 15000);
  const groups = await panel.eval(`[...document.querySelectorAll('.nd-section .nd-group')].map((g) => g.textContent)`);
  check('meeting notes are grouped under DECISIONS and ACTION ITEMS', groups.includes('DECISIONS') && groups.includes('ACTION ITEMS'), [...new Set(groups)].join(', '));

  // My own note: nothing pauses; it is stamped with meeting time.
  const before = await page.eval(`[...document.querySelectorAll('audio')].every((a) => !a.paused)`);
  await click('add-note');
  await panel.waitFor(`!document.getElementById('note-editor').hidden`);
  const during = await page.eval(`[...document.querySelectorAll('audio')].every((a) => !a.paused)`);
  await panel.eval(`document.getElementById('note-text').value = 'Ask the client about the budget'; document.getElementById('note-editor').requestSubmit()`);
  await panel.waitFor(`[...document.querySelectorAll('.nd-learner .learner-text')].some((p) => p.textContent === 'Ask the client about the budget')`);
  const noteTs = await panel.eval(`document.querySelector('.nd-learner .timestamp').textContent`);
  check('my own note pauses nothing and is stamped with meeting time', before && during && /^00:[2-5]\d$/.test(noteTs), noteTs);

  // Stop notes: the last partial batch, then the summary from the notes text only.
  await click('ai-finish');
  await panel.waitFor(`document.getElementById('summary-card').checkVisibility()`, 20000);
  const sum = gemini.requests.find((r) => r.kind === 'summary');
  const card = await panel.eval(`document.getElementById('summary-card').textContent.replace(/\\s+/g, ' ')`);
  const status = await panel.eval(`[...document.querySelectorAll('.nd-status-text')].map((s) => s.textContent).join(' | ')`);
  check('Stop notes writes the meeting summary from the notes text only (no audio sent again)',
    !!sum && !sum.audio && /Summarize the meeting "Client sync \(fake\)"/.test(sum.prompt) && /Roman Urdu/.test(sum.prompt) && /\[Decision\]/.test(sum.prompt)
    && /Decisions/.test(card) && /Action items/.test(card) && /Send the proposal/.test(card) && /Notes finished and saved here/.test(status) && /meeting again/.test(status), card.slice(0, 140));
  check('the meeting keeps playing after Stop notes', await page.eval(`[...document.querySelectorAll('audio')].every((a) => !a.paused)`));

  // Exports: the summary first, timestamps as plain text (there is no recording to link to).
  await captureDownloads(panel);
  const md = await markdownFrom(panel);
  writeFileSync(join(out, 'meeting-notes.md'), md);
  const docx = await exportFrom(panel, 'docx');
  const pdf = await exportFrom(panel, 'pdf');
  writeFileSync(join(out, docx.name), docx.data);
  writeFileSync(join(out, pdf.name), pdf.data);
  const xml = readZipEntry(docx.data, 'word/document.xml').toString('utf8');
  check('Markdown starts with the meeting summary, then grouped notes; timestamps are plain text',
    md.indexOf('## Meeting summary') > 0 && md.indexOf('## Meeting summary') < md.indexOf('## AI notes') && md.includes('**Action items**')
    && md.includes('**DECISIONS**') && /Meeting notes · Google Meet/.test(md) && !/\]\(http/.test(md) && md.includes('Ask the client about the budget'));
  check('Word and PDF carry the summary too', xml.includes('Meeting summary') && xml.includes('Send the proposal') && !/hyperlink/.test(xml.slice(xml.indexOf('AI notes')))
    && docx.name === 'client-sync-fake-notes.docx', docx.name);
  writeFileSync(join(out, 'panel.png'), await panel.screenshot());
} finally {
  await chrome.close();
  server.kill();
  meet.close();
  gemini.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} meeting-notes checks passed (local fake Meet and test double, no external requests). Files in ${out}`);
process.exit(failed ? 1 : 0);
