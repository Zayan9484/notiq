// LIVE test against the real Gemini API. Sends audio clips and frames of the ORIGINAL local demo lesson
// (nothing else) to Google, using the key in the backend's .env. Run only after explicit approval:
//   node scripts/live-ai-test.mjs --approve-sending-demo-video
// Passes when a generated note (not the prewritten demo notes) captures the on-screen 14-day approval rule.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { loadAiConfig, OFFICIAL_API_BASE } from '../lib/ai/config.mjs';

if (!process.argv.includes('--approve-sending-demo-video')) {
  console.error('Refusing to run: this sends the demo video\'s audio and frames to Google Gemini. Re-run with --approve-sending-demo-video once approved.');
  process.exit(2);
}
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 4199;
const origin = `http://127.0.0.1:${PORT}`;
const config = loadAiConfig(root, { ...process.env, GEMINI_API_BASE: OFFICIAL_API_BASE });
if (!config.ready) {
  console.error(`Live test pending: ${config.problems.join(' ')}`);
  process.exit(3);
}
const out = join(root, 'tmp', 'verify', 'live');
mkdirSync(out, { recursive: true });

execFileSync(process.execPath, [join(root, 'scripts', 'build-extension.mjs'), '--origin', origin, '--out', 'dist/extension-test'], { stdio: 'inherit' });
const env = { ...process.env, PORT: String(PORT) };
delete env.GEMINI_API_BASE; // always the official endpoint here
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'] });
const backendLog = [];
server.stdout.on('data', (d) => { backendLog.push(d.toString()); process.stdout.write(`[backend] ${d}`); });
await new Promise((res) => server.stdout.on('data', (d) => d.toString().includes('http://') && res()));

const chrome = await launchChrome({ extensions: [join(root, 'dist', 'extension-test')] });
let exitCode = 1;
try {
  const [extId] = chrome.extensionIds;
  const page = await chrome.newPage({ url: `${origin}/` });
  await page.waitFor(`document.body.dataset.ready === 'true' && document.getElementById('video').readyState >= 2`);
  // autoDiagram=0: only audio/frame segment requests are sent during this run.
  const panel = await chrome.newPage({ width: 400, height: 1000, url: `chrome-extension://${extId}/sidepanel.html?autoDiagram=0&tabUrl=${encodeURIComponent(origin + '/')}` });
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  // Start from empty AI notes for this run.
  await panel.eval(`chrome.storage.local.clear().then(() => location.reload())`);
  await panel.waitFor(`document.body.dataset.ready === 'true'`);
  // Same 15 s batches as the earlier approved runs, so results stay comparable.
  await panel.eval(`(() => { const b = document.getElementById('ai-batch'); b.value = '15'; b.dispatchEvent(new Event('change')); })()`);
  await panel.eval(`document.getElementById('ai-start').click()`);
  await panel.waitFor(`document.getElementById('capture-indicator').checkVisibility()`);
  await page.eval(`(() => { const v = document.getElementById('video'); v.currentTime = 0; return v.play(); })()`);
  // Watch for the first error or quota message: stop at once, no retries.
  const failed = `document.getElementById('quota-banner').checkVisibility() || document.getElementById('ai-error').checkVisibility()`;
  const end = Date.now() + 120000;
  let stoppedEarly = false;
  while (Date.now() < end) {
    if (await panel.eval(failed)) { stoppedEarly = true; break; }
    if (await page.eval(`document.getElementById('video').ended`)) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  await page.eval(`document.getElementById('video').pause()`);
  if (await panel.eval(`document.getElementById('ai-stop').checkVisibility()`)) await panel.eval(`document.getElementById('ai-stop').click()`);
  // Wait until every batch already sent has come back (no "Making your notes…" row left).
  await panel.waitFor(`!document.getElementById('capture-indicator').checkVisibility() && !document.querySelector('.nd-status-making')`, 180000);
  if (stoppedEarly) console.log('Stopped early: an error or quota message appeared. Not retrying.');

  // Study-note sections as stored by the panel (frames left out), plus a flat list for the replay mode.
  const sections = await panel.eval(`chrome.storage.local.get(null).then((all) => {
    const ai = Object.entries(all).find(([k]) => k.startsWith('ai:'))?.[1];
    return (ai?.sections ?? []).map(({ frame, ...s }) => s);
  })`);
  const ts = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const result = await panel.eval(`({
    label: document.getElementById('ai-label').textContent,
    quota: document.getElementById('quota-banner').checkVisibility() ? document.getElementById('quota-banner').textContent : null,
    error: document.getElementById('ai-error').checkVisibility() ? document.getElementById('ai-error').textContent : null,
    diagram: document.getElementById('diagram-source').textContent,
  })`);
  result.sections = sections;
  result.notes = sections.flatMap((s) => s.points.map((p) => ({
    ts: ts(Number.isFinite(p.t) ? p.t : s.t), title: s.heading, onScreen: !!p.onScreen,
    text: [p.tag ? `[${p.tag}]` : '', p.text, p.children?.length ? `(${p.children.join('; ')})` : ''].filter(Boolean).join(' '),
  })));
  writeFileSync(join(out, 'live-ai-notes.json'), JSON.stringify(result, null, 2));
  writeFileSync(join(out, 'live-panel.png'), await panel.screenshot());
  for (const s of sections) {
    console.log(`  ## [${ts(s.t)}] ${s.heading}`);
    for (const p of s.points) console.log(`     - ${p.tag ? `[${p.tag}] ` : ''}${p.onScreen ? '(on screen) ' : ''}${p.text}${p.children?.length ? ` → ${p.children.join('; ')}` : ''}`);
  }
  if (result.quota) console.log(`QUOTA: ${result.quota}`);
  if (result.error) console.log(`ERROR: ${result.error}`);
  const rule = result.notes.find((n) => /14[\s-]*days?|fourteen days/i.test(`${n.title} ${n.text}`) && /approv/i.test(`${n.title} ${n.text}`));
  console.log(rule
    ? `\nPASS  a Gemini-generated note captures the on-screen 14-day approval rule: [${rule.ts}] ${rule.text}`
    : '\nFAIL  no generated note mentions the 14-day manager approval rule');
  exitCode = rule ? 0 : 1;
} finally {
  await chrome.close();
  server.kill();
  writeFileSync(join(out, 'backend.log'), backendLog.join(''));
}
process.exit(exitCode);
