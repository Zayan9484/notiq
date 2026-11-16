// Checks NOTIQ's activity insights inside the app (Stage 3 of docs/NOTIQ-PLAN.md), with NO external requests and nothing
// real looked at: NOTIQ runs in Electron test mode (every window off-screen, without focus), the real NotiqProbe.exe
// runs with made-up readings (NOTIQ_ACTIVITY_FAKE=1), and the browser history comes from sample Chrome (two profiles)
// and Edge History files made here. The person's own activity folder and Activity Recorder install are never touched.
// Checks: off until turned on; one probe and one service; restarted when stopped; programs and websites reach the
// Activity view; a report printed by Electron; turning off stops everything; quitting saves the report and leaves
// nothing running; the next start needs no new consent; company mode refuses the records to the app's windows;
// Activity Recorder's data folder is brought in.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildActivityProbe } from './build-activity-probe.mjs';
import { generateCompanyKeys } from '../activity/crypto.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electron = createRequire(import.meta.url)('electron');
const PORT = 4196;
const DEBUG_PORT = 9341;
const run = join(root, 'tmp', 'desktop-activity-run');
rmSync(run, { recursive: true, force: true });
mkdirSync(run, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
};
buildActivityProbe();

// ---- A small DevTools client for the app's windows (as in verify-desktop.mjs) ----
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
  const call = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    const timer = setTimeout(() => { pending.delete(i); rej(new Error(`${method} got no answer from ${match}`)); }, 30000);
    pending.set(i, (m) => { clearTimeout(timer); res(m); });
    try { ws.send(JSON.stringify({ id: i, method, params })); } catch (err) { clearTimeout(timer); rej(err); }
  });
  const p = {
    async eval(expression) {
      const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
      return r.result?.result?.value;
    },
    async waitFor(expression, ms = 20000) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (await p.eval(`(async () => !!(await (${expression})))()`).catch(() => false)) return true;
        await sleep(250);
      }
      throw new Error(`Timed out waiting for ${expression}`);
    },
    async shot(name) {
      try {
        const r = await call('Page.captureScreenshot', { format: 'png' });
        mkdirSync(join(root, 'tmp', 'verify', 'desktop'), { recursive: true });
        writeFileSync(join(root, 'tmp', 'verify', 'desktop', `${name}.png`), Buffer.from(r.result.data, 'base64'));
      } catch { /* pictures are for people, not checks */ }
    },
    close: () => ws.close(),
  };
  return p;
}

// ---- Sample browser histories (Chrome's format; Edge uses the same) ----
const ct = (ms) => (BigInt(Math.floor(ms)) + 11644473600000n) * 1000n;
function visit(file, url, ms, tr = 0) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL);
    CREATE TABLE IF NOT EXISTS visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL, originator_cache_guid TEXT DEFAULT '' NOT NULL);
    CREATE TABLE IF NOT EXISTS visit_source(id INTEGER PRIMARY KEY, source INTEGER NOT NULL);`);
  if (url) {
    const u = db.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)').run(url, 'A page title', ct(ms));
    db.prepare('INSERT INTO visits(url, visit_time, transition) VALUES (?, ?, ?)').run(u.lastInsertRowid, ct(ms), tr);
  }
  db.close();
}
const browsers = join(run, 'browsers');
const chromeRoot = join(browsers, 'Chrome', 'User Data');
const edgeRoot = join(browsers, 'Edge', 'User Data');
const H = { chromeA: join(chromeRoot, 'Default', 'History'), chromeB: join(chromeRoot, 'Profile 10', 'History'), edge: join(edgeRoot, 'Default', 'History') };
for (const f of Object.values(H)) visit(f, null, 0);
visit(H.chromeA, 'https://www.before-turning-on.example/', Date.now() - 600000, 1);   // before activity insights: never read

// ---- Starting and stopping NOTIQ ----
const procAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const probesOf = (parent) => {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "@(Get-CimInstance Win32_Process -Filter \"Name = 'NotiqProbe.exe'\" | ForEach-Object { '{0}:{1}' -f $_.ProcessId, $_.ParentProcessId }) -join ' '"], { encoding: 'utf8', windowsHide: true }).trim();
  return out.split(/\s+/).filter(Boolean).map((s) => s.split(':').map(Number)).filter(([, ppid]) => ppid === parent).map(([pid]) => pid);
};
let app = null;
let appLog = '';
const baseEnv = (dataDir, activityDir, extra = {}) => ({
  ...process.env, CUENOTE_DESKTOP_TEST: '1', CUENOTE_DESKTOP_DATA: dataDir, CUENOTE_DESKTOP_PORT: String(PORT), AI_PROVIDER: 'none', GEMINI_API_KEY: '',
  NOTIQ_ACTIVITY_DATA: activityDir, NOTIQ_ACTIVITY_TEST: '1', NOTIQ_ACTIVITY_FAKE: '1', NOTIQ_ACTIVITY_SAMPLE_MS: '300', NOTIQ_ACTIVITY_PROCS_MS: '1000',
  NOTIQ_ACTIVITY_RESTART_MS: '500', NOTIQ_ACTIVITY_BROWSER_ROOTS: JSON.stringify([{ browser: 'chrome', dir: chromeRoot }, { browser: 'edge', dir: edgeRoot }]),
  NOTIQ_ACTIVITY_CONFIG: JSON.stringify({ historyFirstAfterSec: 1, historyEverySec: 2, statusEverySec: 1, reportFirstAfterSec: 3600 }),
  ...extra,
});
async function startApp(env) {
  app = spawn(electron, [join(root, 'desktop', 'main.mjs'), `--remote-debugging-port=${DEBUG_PORT}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env });
  app.stdout.on('data', (d) => { appLog += d; });
  app.stderr.on('data', (d) => { appLog += d; });
  const notes = await page('/desktop/notes.html');
  await notes.waitFor(`document.body.dataset.ready === 'true'`);
  return notes;
}
async function quitApp(notes) {
  const exited = new Promise((res) => app.once('exit', res));
  await notes.eval('window.cuenote.testQuit()').catch(() => {});
  const code = await Promise.race([exited, sleep(60000).then(() => 'timeout')]);
  if (code === 'timeout') app.kill();
  await sleep(800);
  return code;
}
const info = (notes) => notes.eval('window.cuenote.testActivity()');
const records = (dir) => (existsSync(join(dir, 'data')) ? readdirSync(join(dir, 'data')).flatMap((f) => readFileSync(join(dir, 'data', f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) : []);

try {
  // ==== 1. Personal use: off until turned on ====
  const data = join(run, 'data');
  const act = join(run, 'activity');
  let notes = await startApp(baseEnv(data, act));
  let s = await info(notes);
  check('NOTIQ starts with activity insights off: no probe and no service run until they are turned on', s.on === false && !s.pids.probe && !s.pids.service && probesOf(app.pid).length === 0, JSON.stringify(s));
  await notes.eval(`document.getElementById('nav-activity').click()`);
  check('the Activity tab shows what is and is never recorded, and a button to turn insights on',
    await notes.eval(`!document.getElementById('act-notice').hidden && /Never recorded/.test(document.getElementById('act-notice').textContent) && /Keystrokes/.test(document.getElementById('act-notice').textContent) && document.getElementById('act-enable').textContent === 'Turn on activity insights' && document.getElementById('activity-chip').hidden`));
  await notes.shot('8-activity-off');

  await notes.eval(`document.getElementById('act-enable').click()`);
  await notes.waitFor(`!document.getElementById('activity-chip').hidden`, 15000);
  s = await info(notes);
  const consent = JSON.parse(readFileSync(join(act, 'consent.json'), 'utf8'));
  check('turning insights on records consent (NOTIQ notice) and starts exactly one probe and one service, with no window or console',
    s.running && s.pids.probe && s.pids.service && consent.noticeVersion === 2 && probesOf(app.pid).length === 1, JSON.stringify({ s, consent, probes: probesOf(app.pid) }));
  check('the indicator shows that activity recording is on, and the setting is switched on',
    await notes.eval(`document.getElementById('activity-chip-text').textContent === 'Activity on' && document.getElementById('act-toggle').checked`));

  // Browsing after insights were turned on: an internal portal in Chrome Profile 10, two sites in Edge.
  const t1 = Date.now();
  visit(H.chromeB, 'https://support.portal-internal.example/tickets/42?user=someone', t1, 1);
  visit(H.chromeB, 'https://support.portal-internal.example/tickets/42?user=someone', t1 + 1500, 8);   // a reload
  visit(H.edge, 'https://www.w3schools.com/js/', t1 + 500, 0);
  visit(H.edge, 'https://www.ilovepdf.com/merge_pdf', t1 + 900, 0);
  await sleep(5000);
  await notes.eval(`document.getElementById('act-refresh').click()`);
  await notes.waitFor(`/portal-internal\\.example/.test(document.getElementById('act-site-list').textContent)`, 20000).catch(() => {});
  const view = await notes.eval(`({ apps: document.getElementById('act-app-list').textContent, sites: document.getElementById('act-site-list').textContent,
    active: document.getElementById('act-active').textContent, programs: document.getElementById('act-programs').textContent })`);
  check('the Activity view shows today\'s programs (from the probe) with their time', /FakeEditor/.test(view.apps) && /FakeBrowser/.test(view.apps) && Number(view.programs) >= 2, JSON.stringify(view));
  check('the Activity view shows the websites from Chrome (two profiles) and Edge, the portal\'s reload not counted again',
    /portal-internal\.example/.test(view.sites) && /w3schools\.com/.test(view.sites) && /ilovepdf\.com/.test(view.sites) && /portal-internal\.example1visit/.test(view.sites.replace(/\s+/g, '')) && !/before-turning-on/.test(view.sites), view.sites);
  await notes.shot('9-activity-today');

  // ---- One of each; restarted when stopped ----
  const before = await info(notes);
  process.kill(before.pids.probe);
  await notes.waitFor(`window.cuenote.testActivity().then((x) => x.pids.probe && x.pids.probe !== ${before.pids.probe})`, 15000).catch(() => {});
  const afterProbe = await info(notes);
  check('a stopped probe is started again (and there is still only one)', afterProbe.pids.probe && afterProbe.pids.probe !== before.pids.probe && probesOf(app.pid).length === 1, JSON.stringify({ before: before.pids, after: afterProbe.pids }));
  process.kill(before.pids.service);
  await notes.waitFor(`window.cuenote.testActivity().then((x) => x.pids.service && x.pids.service !== ${before.pids.service})`, 15000).catch(() => {});
  const afterService = await info(notes);
  await sleep(1500);
  const n1 = records(act).filter((r) => r.k === 'app').length;
  await sleep(2500);
  const n2 = records(act).filter((r) => r.k === 'app').length;
  check('a stopped service is started again, and recording carries on', afterService.pids.service && afterService.pids.service !== before.pids.service && !procAlive(before.pids.service) && n2 > n1, JSON.stringify({ before: before.pids, after: afterService.pids, n1, n2 }));

  // ---- A report, printed by Electron (no browser needed) ----
  await notes.eval(`document.getElementById('act-report').click()`);
  await notes.waitFor(`document.getElementById('act-report').textContent === 'Create today\\'s report' && /Day so far/.test(document.getElementById('act-reports').textContent)`, 60000).catch(() => {});
  const pdfs = existsSync(join(act, 'reports')) ? readdirSync(join(act, 'reports')).filter((f) => f.endsWith('.pdf')) : [];
  const pdf = pdfs[0] ? readFileSync(join(act, 'reports', pdfs[0])) : Buffer.alloc(0);
  check('"Create today\'s report" makes the PDF with Electron and lists it', pdfs.length === 1 && /^NOTIQ-Report-\d{4}-\d{2}-\d{2}-TEST-PC\.pdf$/.test(pdfs[0]) && pdf.subarray(0, 5).toString() === '%PDF-' && pdf.length > 20000, pdfs.join());
  // Stage 5, points 8 to 11: the figures saved beside the PDF are NOTIQ's (no findings or security status), and the
  // PDF is titled NOTIQ (Chromium writes the page title into the PDF, plain or as UTF-16).
  const saved = pdfs[0] ? JSON.parse(readFileSync(join(act, 'reports', pdfs[0].replace(/\.pdf$/, '.json')), 'utf8')) : {};
  const pdfText = pdf.toString('latin1');
  const utf16 = (s) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('').toUpperCase();
  check('the report\'s figures: programs and websites of the day, active and idle time, no findings or security status; the PDF is titled NOTIQ',
    saved.summary?.apps?.some((a) => a.name === 'FakeEditor') && saved.summary?.websites?.some((w) => w.site === 'w3schools.com') && saved.summary.totals.activeSec > 0
    && !['findings', 'security', 'notChecked', 'counts'].some((k) => k in saved.summary) && (pdfText.includes('(NOTIQ') || pdfText.toUpperCase().includes(`FEFF${utf16('NOTIQ')}`)) && !/Activity Recorder/.test(pdfText),
    JSON.stringify({ apps: saved.summary?.apps?.map((a) => a.name), keys: Object.keys(saved.summary ?? {}) }));

  // ---- Stage 5, point 4: opening NOTIQ again while it runs starts nothing more ----
  const one = await info(notes);
  const second = spawn(electron, [join(root, 'desktop', 'main.mjs')], { cwd: root, stdio: 'ignore', env: baseEnv(data, act) });
  const secondExit = await Promise.race([new Promise((res) => second.once('exit', res)), sleep(30000).then(() => 'still running')]);
  if (secondExit === 'still running') second.kill();
  await sleep(1500);
  const stillOne = await info(notes);
  check('opening NOTIQ a second time while it runs: the second copy leaves at once; still one probe and one service, the same ones',
    secondExit === 0 && stillOne.pids.probe === one.pids.probe && stillOne.pids.service === one.pids.service && probesOf(app.pid).length === 1
    && probesOf(second.pid).length === 0, JSON.stringify({ secondExit, one: one.pids, now: stillOne.pids }));

  // ---- Stage 5, point 14: what NOTIQ shows says NOTIQ (the extension and kit keep CueNote: decision 2) ----
  const shown = await notes.eval(`(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll('script, style, template').forEach((n) => n.remove());
    return { title: document.title, text: clone.textContent.replace(/\\s+/g, ' '),
      labels: [...document.querySelectorAll('[title], [aria-label], [placeholder], [alt]')].map((e) => [e.title, e.getAttribute('aria-label'), e.placeholder, e.alt].filter(Boolean).join(' ')).join(' | ') };
  })()`);
  const titles = (await notes.eval('window.cuenote.testInfo()')).windows.filter((t) => !/^CueNote test (source|meeting)$/.test(t));   // the test-only windows
  const wrong = [shown.title, shown.text, shown.labels, ...titles].join(' ').match(/Synora|CueNote|Activity Recorder|Activity-Recorder/gi) ?? [];
  check('every word and label in NOTIQ\'s window (Settings and the Activity tab included), and every window title, says NOTIQ: no Synora, CueNote or Activity Recorder',
    wrong.length === 0 && /NOTIQ/.test(shown.title) && titles.every((t) => /NOTIQ/.test(t) || t === ''), `${wrong.join(', ')} · titles: ${titles.join(' | ')}`);

  // ---- Turning off stops everything; on again ----
  const running = await info(notes);
  await notes.eval(`(() => { const t = document.getElementById('act-toggle'); t.checked = false; t.dispatchEvent(new Event('change')); })()`);
  await notes.waitFor(`document.getElementById('activity-chip').hidden`, 40000).catch(() => {});
  await sleep(1000);
  s = await info(notes);
  check('turning insights off in Settings stops the probe and the service and removes the consent (nothing more is recorded)',
    !s.running && !procAlive(running.pids.probe) && !procAlive(running.pids.service) && probesOf(app.pid).length === 0 && !existsSync(join(act, 'consent.json')), JSON.stringify({ s, probes: probesOf(app.pid) }));
  await notes.eval(`(() => { const t = document.getElementById('act-toggle'); t.checked = true; t.dispatchEvent(new Event('change')); })()`);
  await notes.waitFor(`window.cuenote.testActivity().then((x) => x.running && x.pids.probe && x.pids.service)`, 15000).catch(() => {});
  const on2 = await info(notes);
  check('turning it on again starts one probe and one service', on2.running && on2.pids.probe && on2.pids.service && probesOf(app.pid).length === 1, JSON.stringify(on2));

  // ---- Quitting: today's report saved, nothing left running ----
  await quitApp(notes);   // (the next start below quits with the report)
  check('quitting stops the probe and the service: nothing is left running', !procAlive(on2.pids.probe) && !procAlive(on2.pids.service) && probesOf(app.pid).length === 0);

  // ==== 2. The next start: no new consent needed; Quit saves today's report ====
  notes = await startApp(baseEnv(data, act, { NOTIQ_ACTIVITY_TEST_QUIT_REPORT: '1' }));
  await notes.waitFor(`window.cuenote.testActivity().then((x) => x.running && x.pids.probe && x.pids.service)`, 15000).catch(() => {});
  const again = await info(notes);
  check('the next NOTIQ start resumes activity insights by itself (no new consent, no window)', again.running && again.pids.probe && again.pids.service
    && await notes.eval(`document.getElementById('act-notice').hidden`));
  await sleep(2500);
  const quitCode = await quitApp(notes);
  const svcLog = readFileSync(join(act, 'logs', 'service.log'), 'utf8');
  const recs = records(act);
  check('Quit saves today\'s report after the last records, then everything stops', quitCode === 0 && /\[report\].*\(on quit\)/.test(svcLog) && recs.filter((r) => r.k === 'service').at(-1)?.event === 'stop'
    && !procAlive(again.pids.probe) && !procAlive(again.pids.service), JSON.stringify({ quitCode }));
  const recText = readFileSync(join(act, 'data', readdirSync(join(act, 'data'))[0]), 'utf8');
  check('only domains and times are recorded (no paths, ticket numbers, user names or page titles)', recText.includes('support.portal-internal.example') && !/tickets|someone|merge_pdf|A page title/.test(recText));

  // ==== 3. Company deployment (0.15.0: records sealed to the organisation's key) ====
  const cdata = join(run, 'company-data');
  const cact = join(run, 'company-activity');
  const KP = 'a made-up test passphrase';
  const ckeys = generateCompanyKeys(KP);
  mkdirSync(join(run, 'keys'), { recursive: true });
  writeFileSync(join(run, 'keys', 'private.pem'), ckeys.privateKeyPem);
  // The person's own records from before the PC became a company PC: they must stay as they are.
  mkdirSync(join(cact, 'data'), { recursive: true });
  const personalDay = `${JSON.stringify({ k: 'web', t: '2026-11-01T09:00:00.000Z', domain: 'www.my-own-site.example', browser: 'chrome', profile: 'Default', how: 'typed' })}\n`;
  writeFileSync(join(cact, 'data', '2026-11-01.jsonl'), personalDay);
  writeFileSync(join(cact, 'consent.json'), JSON.stringify({ acceptedAt: '2026-11-01T08:00:00.000Z', noticeVersion: 2, basis: 'turned on by the person' }));

  // 3a. Company mode, but the organisation's key is not installed: nothing is recorded, and NOTIQ says so.
  notes = await startApp(baseEnv(cdata, cact, { NOTIQ_DEPLOYMENT: 'company', NOTIQ_COMPANY_PUBLIC_KEY: '' }));
  await sleep(2500);
  const w = await info(notes);
  await notes.eval(`document.getElementById('nav-activity').click()`);
  const noticeFirst = await notes.eval(`!document.getElementById('act-notice').hidden && document.getElementById('act-enable').textContent === 'OK'`);
  await notes.eval(`document.getElementById('act-enable').click()`);
  await notes.waitFor(`!document.getElementById('act-managed').hidden`, 10000).catch(() => {});
  const waitView = await notes.eval(`({ title: document.getElementById('act-managed-title').textContent, waiting: !document.getElementById('act-managed-waiting').hidden, chip: !document.getElementById('activity-chip').hidden })`);
  check('company mode without the organisation\'s key: the notice is shown (OK); nothing runs or is recorded, and NOTIQ says it is waiting for the key',
    noticeFirst && w.mode === 'company' && w.waiting === true && !w.running && !w.pids.probe && !w.pids.service && waitView.title === 'Activity recording is waiting' && waitView.waiting && !waitView.chip
    && !existsSync(join(cact, 'company', 'data')), JSON.stringify({ w, waitView }));
  await quitApp(notes);

  // 3b. With the key: recording follows the policy, sealed, in its own folder.
  notes = await startApp(baseEnv(cdata, cact, { NOTIQ_DEPLOYMENT: 'company', NOTIQ_COMPANY_PUBLIC_KEY: ckeys.publicKey }));
  await notes.waitFor(`window.cuenote.testActivity().then((x) => x.running && x.pids.probe && x.pids.service)`, 15000).catch(() => {});
  const c = await info(notes);
  visit(H.edge, 'https://www.company-intranet.example/handbook?section=leave', Date.now());
  await notes.eval(`document.getElementById('nav-activity').click()`);
  const companyView = await notes.eval(`({ notice: !document.getElementById('act-notice').hidden, ok: document.getElementById('act-enable').textContent, today: !document.getElementById('act-today').hidden,
    toggle: document.getElementById('act-toggle').disabled, chip: document.getElementById('activity-chip-text').textContent })`);
  check('company mode with the key: recording starts by itself (the notice, acknowledged before, is not shown again) with the indicator', c.mode === 'company' && c.running && !c.waiting && c.keyId === ckeys.keyId && c.acknowledged && !companyView.notice &&companyView.chip === 'Activity recorded' && !companyView.today && companyView.toggle, JSON.stringify({ c, companyView }));
  const refused = await notes.eval(`Promise.all([window.cuenote.activitySummary(), window.cuenote.activityReports(), window.cuenote.activityReport(false), window.cuenote.activityDisable()].map((p) => p.then(() => 'given', (e) => /kept for your organisation/.test(e.message) ? 'refused' : e.message)))`);
  check('company mode: the records, reports and switching off are refused to this PC\'s NOTIQ windows by the app itself', refused.every((r) => r === 'refused'), JSON.stringify(refused));
  await notes.eval(`document.getElementById('act-enable').click()`);
  await notes.waitFor(`!document.getElementById('act-managed').hidden`, 10000).catch(() => {});
  check('company mode: after OK, the view says recording is on and the records are sealed for the organisation', await notes.eval(`!document.getElementById('act-managed').hidden && document.getElementById('act-notice').hidden && document.getElementById('act-managed-title').textContent === 'Activity recording is on' && /sealed/.test(document.getElementById('act-managed').textContent)`) && JSON.parse(readFileSync(join(cact, 'company', 'consent.json'), 'utf8')).acknowledged === true);
  await notes.shot('10-activity-company');
  await sleep(5000);
  await quitApp(notes);
  const sealedFiles = existsSync(join(cact, 'company', 'data')) ? readdirSync(join(cact, 'company', 'data')) : [];
  const sealedText = sealedFiles.map((f) => readFileSync(join(cact, 'company', 'data', f), 'latin1')).join('');
  check('company mode: the records are sealed day files in activity\\company; nothing readable (no programs, sites or computer name) and no reports on the PC',
    sealedFiles.length >= 1 && sealedFiles.every((f) => f.endsWith('.jsonl.enc')) && sealedText.length > 500 && !/FakeEditor|FakeBrowser|company-intranet|handbook|TEST-PC/.test(sealedText)
    && !existsSync(join(cact, 'company', 'reports')), sealedFiles.join());
  check('the person\'s own records from before company mode are left exactly as they were', readFileSync(join(cact, 'data', '2026-11-01.jsonl'), 'utf8') === personalDay
    && JSON.parse(readFileSync(join(cact, 'consent.json'), 'utf8')).basis === 'turned on by the person');

  // 3c. The company tool, unattended: daily reports from the sealed folder with the private key.
  const toolOut = join(run, 'company-reports');
  const tool = spawn(electron, [join(root, 'desktop', 'main.mjs'), '--company-report', '--records', join(cact, 'company'), '--key', join(run, 'keys', 'private.pem'), '--out', toolOut,
    '--passphrase-env', 'NOTIQ_TEST_PASSPHRASE', '--result', join(run, 'tool-result.json')], { cwd: root, stdio: 'ignore', env: { ...process.env, CUENOTE_DESKTOP_TEST: '1', NOTIQ_TEST_PASSPHRASE: KP } });
  const toolExit = await Promise.race([new Promise((res) => tool.once('exit', res)), sleep(90000).then(() => 'timeout')]);
  const tr = existsSync(join(run, 'tool-result.json')) ? JSON.parse(readFileSync(join(run, 'tool-result.json'), 'utf8')) : {};
  const toolPdf = tr.reports?.[0]?.pdf && existsSync(tr.reports[0].pdf) ? readFileSync(tr.reports[0].pdf) : Buffer.alloc(0);
  check('the company tool (NOTIQ.exe --company-report) opens the sealed records with the private key and makes the daily report (printed by Electron)',
    toolExit === 0 && tr.ok && tr.keyId === ckeys.keyId && tr.reports.length >= 1 && tr.reports[0].records > 5 && tr.reports[0].missing === 0 && tr.reports[0].damaged === 0
    && /NOTIQ-Report-\d{4}-\d{2}-\d{2}-TEST-PC\.pdf$/.test(tr.reports[0].pdf) && toolPdf.subarray(0, 5).toString() === '%PDF-', JSON.stringify({ toolExit, tr }));

  // 3d. The company tool's window: a key pair, then the reports, as a person would (off-screen).
  const toolWin = spawn(electron, [join(root, 'desktop', 'main.mjs'), '--company-tool', `--remote-debugging-port=${DEBUG_PORT}`], { cwd: root, stdio: 'ignore', env: { ...process.env, CUENOTE_DESKTOP_TEST: '1' } });
  const ct = await page('company.html');
  await ct.waitFor(`document.body.dataset.ready === 'true'`);   // the window's script has attached its buttons
  const kgDir = join(run, 'tool-keys');
  const fill = (pairs) => ct.eval(`(() => { for (const [id, x] of ${JSON.stringify(pairs)}) document.getElementById(id).value = x; })()`);
  await fill([['kg-out', kgDir], ['kg-pass', 'short'], ['kg-pass2', 'short']]);
  await ct.eval(`document.getElementById('kg-go').click()`);
  await ct.waitFor(`!document.getElementById('kg-out-msg').hidden && document.getElementById('kg-go').textContent === 'Make the key'`, 20000).catch(() => {});
  const shortMsg = await ct.eval(`document.getElementById('kg-out-msg').textContent`);
  await fill([['kg-pass', KP], ['kg-pass2', KP]]);
  await ct.eval(`document.getElementById('kg-go').click()`);
  await ct.waitFor(`/Key made/.test(document.getElementById('kg-out-msg').textContent)`, 30000).catch(() => {});
  const kgMsg = await ct.eval(`document.getElementById('kg-out-msg').textContent`);
  const winOut = join(run, 'company-reports-window');
  await fill([['rp-records', join(cact, 'company')], ['rp-key', join(run, 'keys', 'private.pem')], ['rp-pass', 'the wrong passphrase'], ['rp-out', winOut]]);
  await ct.eval(`document.getElementById('rp-go').click()`);
  await ct.waitFor(`!document.getElementById('rp-out-msg').hidden && document.getElementById('rp-go').textContent === 'Make the reports'`, 30000).catch(() => {});
  const wrongMsg = await ct.eval(`document.getElementById('rp-out-msg').textContent`);
  await fill([['rp-pass', KP]]);
  await ct.eval(`document.getElementById('rp-go').click()`);
  await ct.waitFor(`/reports? made/.test(document.getElementById('rp-out-msg').textContent)`, 60000).catch(() => {});
  const rpMsg = await ct.eval(`document.getElementById('rp-out-msg').textContent`);
  await ct.shot('11-company-tool');
  check('the company tool\'s window: refuses a short passphrase, makes the key files, refuses a wrong passphrase, then makes the reports',
    /at least 12/.test(shortMsg) && /Key made/.test(kgMsg) && existsSync(join(kgDir, 'notiq-company-private-key.pem')) && existsSync(join(kgDir, 'NOTIQ-company-policy.reg'))
    && /wrong passphrase/.test(wrongMsg) && /reports? made/.test(rpMsg) && existsSync(winOut) && readdirSync(winOut).some((f) => f.endsWith('.pdf'))
    && await ct.eval(`document.getElementById('rp-pass').value === '' && document.getElementById('kg-pass').value === ''`), JSON.stringify({ shortMsg, kgMsg, wrongMsg, rpMsg }));
  await ct.eval('window.close()').catch(() => {});
  const toolWinExit = await Promise.race([new Promise((res) => toolWin.once('exit', res)), sleep(20000).then(() => 'timeout')]);
  if (toolWinExit === 'timeout') toolWin.kill();
  check('closing the company tool\'s window ends it', toolWinExit !== 'timeout', String(toolWinExit));

  // ==== 4. Activity Recorder's data folder is brought in ====
  const tdata = join(run, 'rec-data');
  const old = join(run, 'Activity Recorder');
  const tact = join(run, 'rec-target', 'activity');
  mkdirSync(join(old, 'data'), { recursive: true });
  mkdirSync(join(old, 'reports'), { recursive: true });
  writeFileSync(join(old, 'consent.json'), JSON.stringify({ acceptedAt: '2026-11-11T12:20:11.430Z', noticeVersion: 1 }));
  writeFileSync(join(old, 'data', '2026-11-11.jsonl'), `${JSON.stringify({ k: 'web', t: '2026-11-11T12:20:35.000Z', domain: 'www.w3schools.com', browser: 'edge', profile: 'Default', how: 'link' })}\n`);
  writeFileSync(join(old, 'reports', 'Activity-Recorder-2026-11-11-TEST-PC.pdf'), '%PDF-1.4 old');
  notes = await startApp(baseEnv(tdata, tact, { CUENOTE_RECORDER_DATA: old, CUENOTE_RECORDER_INSTALL_DIR: join(run, 'no-rec-install') }));
  const m = await info(notes);
  check('Activity Recorder\'s records and reports are moved into NOTIQ (one rename); its old notice is not taken as consent for NOTIQ',
    !existsSync(old) && existsSync(join(tact, 'data', '2026-11-11.jsonl')) && existsSync(join(tact, 'reports', 'Activity-Recorder-2026-11-11-TEST-PC.pdf')) && m.on === false && !m.pids.probe,
    JSON.stringify({ oldLeft: existsSync(old), m }));
  const tlog = existsSync(join(tdata, 'logs', 'notiq.log')) ? readFileSync(join(tdata, 'logs', 'notiq.log'), 'utf8') : '';
  check('NOTIQ\'s own log says Activity Recorder was brought in (the line was lost before 0.13.1)', /\[activity\] Activity Recorder brought into NOTIQ: .*data true/.test(tlog), tlog.slice(-400));
  await quitApp(notes);

  // What a real PC showed: Activity Recorder's uninstaller writes a last log line after the data has moved, which makes a
  // new "Activity Recorder\logs\app.log". The next start keeps that line in NOTIQ's activity logs and removes the folder.
  mkdirSync(join(old, 'logs'), { recursive: true });
  writeFileSync(join(old, 'logs', 'app.log'), '2026-11-12T11:32:44.2982997Z uninstalled unknown (records and reports kept)\n');
  notes = await startApp(baseEnv(tdata, tact, { CUENOTE_RECORDER_DATA: old, CUENOTE_RECORDER_INSTALL_DIR: join(run, 'no-rec-install') }));
  const kept = existsSync(join(tact, 'logs', 'activity-recorder-uninstall.log')) ? readFileSync(join(tact, 'logs', 'activity-recorder-uninstall.log'), 'utf8') : '';
  check('a leftover "Activity Recorder" folder holding only the uninstaller\'s log is tidied away, its line kept in NOTIQ\'s activity logs; the moved records stay',
    !existsSync(old) && /uninstalled unknown/.test(kept) && existsSync(join(tact, 'data', '2026-11-11.jsonl')), JSON.stringify({ oldLeft: existsSync(old), kept }));
  await quitApp(notes);
} catch (err) {
  check(`no error (${err.message})`, false, appLog.slice(-2000));
} finally {
  if (app && app.exitCode === null) app.kill();
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} activity-in-NOTIQ checks passed (off-screen; made-up readings and histories).`);
process.exit(failed ? 1 : 0);
