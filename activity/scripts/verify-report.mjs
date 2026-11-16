// Checks NOTIQ's daily PDF report (simplified in NOTIQ 0.13.0) with made-up days only (service/demo/sample-day.mjs). PDFs are printed by the
// headless browser on this PC (no window). Output: activity/tmp/verify-report/ (open the PDFs to look at them).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeDay } from '../service/analysis/day.mjs';
import { loadRules } from '../service/analysis/rules.mjs';
import { footerHtml, reportHtml } from '../service/report/html.mjs';
import { makeReport, pruneReports, reportInfo } from '../service/report/make.mjs';
import { findBrowsers, printPdf, stopProcessesUsing } from '../service/report/print.mjs';
import { createStore, localDay } from '../service/store.mjs';
import { sampleDay } from '../service/demo/sample-day.mjs';
import { DatabaseSync } from 'node:sqlite';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'verify-report');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
};
const pdfPages = (buf) => (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
const rules = loadRules(null);
const DAY = '2026-11-10';
const meta = (complete = true) => ({ day: DAY, madeAt: new Date(2026, 10, complete ? 11 : 10, 18, 0).toISOString(), complete, version: '0.3.0' });

check('a browser to print with is found on this PC (Chrome, then Edge)', findBrowsers().length > 0, 'none found');

// ---- The page ----
{
  const recs = sampleDay(DAY);
  recs.push({ k: 'app', from: new Date(2026, 10, 10, 17, 36).toISOString(), to: new Date(2026, 10, 10, 17, 36, 40).toISOString(), exe: 'odd.exe', product: '<script>alert(1)</script>', path: 'C:\\x\\odd.exe', signed: 'valid', activeSec: 40, idleSec: 0 });
  const s = summarizeDay(recs, { rules, day: DAY });
  const html = reportHtml(s, meta(true));
  const text = html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ');
  check('page: NOTIQ\'s sections are there: the figures, a daily summary, applications, websites',
    ['Daily activity report', 'Active time', 'Idle time', 'Programs used', 'Daily summary', '>Applications<', '>Websites<'].every((x) => html.includes(x)));
  check('page: the security and compliance sections, "About this report", rule notes and claims are gone',
    !/Security and compliance|Device security|About this report|What this does not show|Rules used|Findings|threat|lookalike|Not checked|not sent anywhere|Activity Recorder|Signature|Publisher/i.test(text), (text.match(/Security and compliance|Device security|About this report|What this does not show|Rules used|Findings|threat|lookalike|Not checked|not sent anywhere|Activity Recorder|Signature|Publisher/i) ?? [])[0]);
  check('page: NOTIQ\'s logo and wordmark are drawn in (no files or fonts fetched)', /<svg[^>]*width="30"[\s\S]*?rotate\(180 399\.75 399\.75\)/.test(html) && /<svg[^>]*viewBox="0 0 378\.58 79\.3"/.test(html));
  check('page: values from records are escaped (no script can run)', !html.includes('<script>') && html.includes('&lt;script&gt;'));
  check('page: loads nothing from the internet (no web addresses, no external files)', !/https?:\/\//i.test(html) && !/<link|<script|@import|url\((?!#)/i.test(html));
  check('page: heading shows the day, computer and user', html.includes('DEMO-LT-0042') && html.includes('demo.user') && /Tuesday,? 10 November 2026/.test(html));
  check('page: the daily summary is in plain sentences', text.includes('Active for 7 h 34 min between 08:57 and 17:36, with 23 min idle.') && text.includes('Most time went to Microsoft Word (1 h 27 min), Microsoft Outlook (1 h 21 min) and Microsoft Teams (1 h 16 min).') && text.includes('The PC was locked once.'), text.slice(text.indexOf('Daily summary'), text.indexOf('Daily summary') + 500));
  check('page: an hour-by-hour chart of active and idle time', /aria-label="Active and idle time hour by hour"/.test(html) && /Idle \(no keyboard or mouse use for 2 minutes\)/.test(html));
  check('page: Teams (two folders after an update) is one row; parts of Windows are one row, "Windows itself"', (html.match(/>Microsoft Teams</g) ?? []).length === 1 && html.includes('>Windows itself<') && !/SearchHost|LockApp/.test(html));
  check('page: programs used under a minute are named in one line', /Also used for under a minute each: [^<]*&lt;script&gt;/.test(html));
  check('page: websites with their times, a site in other letters also shown as it reads', html.includes('w3schools') === false && html.includes('xn--mnchen-reisen-') && html.includes('(münchen-reisen.test)') && /chatgpt\.com<\/td><td>AI tools<\/td><td class="n">2<\/td><td><span class="nw">13:44–13:50<\/span><\/td>/.test(html));
  check('page: a complete day has no "day so far" note', !html.includes('Day so far'));
  check('page: a report during the day says "day so far"', reportHtml(s, meta(false)).includes('Day so far: up to'));
  const empty = summarizeDay([], { rules, day: DAY });
  const emptyHtml = reportHtml(empty, meta(true));
  check('page: a day without records says so, with no made-up figures', emptyHtml.includes('Nothing was recorded on this day.') && !emptyHtml.includes('Daily summary') && emptyHtml.includes('No programs recorded.') && emptyHtml.includes('No websites visited'));
  const footer = footerHtml(s);
  check('footer: page numbers, NOTIQ, computer and day (no claims)', footer.includes('pageNumber') && footer.includes('totalPages') && footer.includes('NOTIQ daily activity report') && footer.includes('DEMO-LT-0042') && footer.includes(DAY) && !/sent anywhere|Activity Recorder/.test(footer));
}

// ---- Making reports ----
const data = join(tmp, 'data');
const store = createStore(join(data, 'data'));
for (const r of sampleDay(DAY)) store.append(r);
{
  const t = Date.now();
  const r = await makeReport({ dataDir: data, day: DAY });
  const secs = (Date.now() - t) / 1000;
  const buf = readFileSync(r.pdf);
  check(`PDF made: NOTIQ-Report-<day>-<computer>.pdf, a real PDF (${pdfPages(buf)} pages, ${Math.round(buf.length / 1024)} KB, ${secs.toFixed(1)} s)`,
    r.pdf.endsWith('NOTIQ-Report-2026-11-10-DEMO-LT-0042.pdf') && buf.subarray(0, 5).toString() === '%PDF-' && pdfPages(buf) >= 2 && secs < 60);
  const saved = JSON.parse(readFileSync(r.json, 'utf8'));
  check('the summary is saved beside it, marked as a complete day', saved.meta.complete === true && saved.summary.totals.activeSec === r.summary.totals.activeSec && !('findings' in saved.summary) && saved.meta.pdf === 'NOTIQ-Report-2026-11-10-DEMO-LT-0042.pdf');
  check('the browser\'s temporary profile is deleted after printing', !existsSync(join(data, 'tmp')) || readdirSync(join(data, 'tmp')).filter((n) => n.startsWith('print-')).length === 0);

  const during = await makeReport({ dataDir: data, day: DAY, now: new Date(2026, 10, 10, 18, 0).getTime() });
  const info = reportInfo(data, DAY);
  check('a report made during the day is "day so far"; reportInfo gives the newest', during.meta.complete === false && info.complete === false);

  // The old PDF is "open in a viewer": a folder stands where the file would go, so it cannot be replaced.
  rmSync(during.pdf, { force: true });
  mkdirSync(during.pdf);
  const locked = await makeReport({ dataDir: data, day: DAY });
  check('if the old PDF cannot be replaced (open in a viewer), the new one is saved beside it', /NOTIQ-Report-2026-11-10-DEMO-LT-0042-\d{6}\.pdf$/.test(locked.pdf) && existsSync(locked.pdf));
  rmSync(during.pdf, { recursive: true, force: true });

  const sampleOut = join(tmp, 'sample-report.pdf');
  writeFileSync(sampleOut, readFileSync(locked.pdf));
  console.log(`      (the sample report is in ${sampleOut})`);
}

// ---- Old reports deleted ----
{
  const dir = join(data, 'reports');
  writeFileSync(join(dir, 'Activity-Recorder-2020-01-01-OLD.pdf'), 'x');
  writeFileSync(join(dir, 'Activity-Recorder-2020-01-01-OLD.json'), '{}');
  const removed = pruneReports(data, 90);
  check('reports older than 90 days are deleted, newer ones kept', removed.length === 2 && readdirSync(dir).some((f) => f.includes('2026-11-10')));
}

// ---- Failures: no browser, time limit ----
{
  const printTmp = join(tmp, 'print-fail');
  let msg = '';
  try { await printPdf('<p>x</p>', { tmpDir: printTmp, browser: join(tmp, 'no-such-browser.exe') }); } catch (err) { msg = err.message; }
  check('a missing browser gives a clear error', /could not be made.*could not start/i.test(msg), msg);
  let slow = '';
  const t = Date.now();
  try { await printPdf('<p>x</p>', { tmpDir: printTmp, timeoutMs: 1 }); } catch (err) { slow = err.message; }
  check('the time limit stops a slow print with an error', /took too long/.test(slow) && Date.now() - t < 20000, slow);
  await new Promise((r) => setTimeout(r, 1500));
  const running = stopProcessesUsing(tmp);
  // Edge's crash reporter can hold its empty folder a moment longer; the next print clears such leftovers first.
  await printPdf('<p>ok</p>', { tmpDir: printTmp });
  const left = readdirSync(printTmp).filter((n) => n.startsWith('print-')).length;
  check('after failures nothing is left running, and the next print clears the leftover folders', running === 0 && left === 0, `${running} running, ${left} folders`);
}

// ---- A laptop with only Edge (headless Edge hands over to a background process: the port fallback) ----
{
  const edge = findBrowsers().find((b) => /msedge/i.test(b));
  if (edge) {
    const edgeTmp = join(tmp, 'edge-only');
    let ok = false;
    let msg = '';
    const t = Date.now();
    try { ok = (await printPdf('<h1>Edge only</h1>', { tmpDir: edgeTmp, browser: edge, timeoutMs: 60000 })).subarray(0, 5).toString() === '%PDF-'; } catch (err) { msg = err.message; }
    await new Promise((r) => setTimeout(r, 1500));
    check(`Edge alone can make the PDF (through a loopback port; ${((Date.now() - t) / 1000).toFixed(1)} s) and leaves nothing running`, ok && stopProcessesUsing(edgeTmp) === 0, msg);
  } else {
    check('Edge alone can make the PDF (Edge is not installed here: not checked)', true);
  }
}

// ---- The service's schedule ----
{
  const svc = join(tmp, 'service');
  const svcStore = createStore(join(svc, 'data'));
  const yesterday = localDay(Date.now() - 86400000);
  const today = localDay(Date.now());
  for (const r of sampleDay(yesterday)) svcStore.append(r);
  writeFileSync(join(svc, 'consent.json'), JSON.stringify({ acceptedAt: new Date(Date.now() - 2 * 86400000).toISOString(), noticeVersion: 1 }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'service', 'main.mjs')], {
    env: { ...process.env, NOTIQ_ACTIVITY_DATA: svc, NOTIQ_ACTIVITY_BROWSER_ROOTS: '[]',
      NOTIQ_ACTIVITY_CONFIG: JSON.stringify({ reportAt: '00:00', reportFirstAfterSec: 0, reportCheckEverySec: 1 }) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', r));
  const until = Date.now() + 60000;
  while (Date.now() < until && !(reportInfo(svc, yesterday)?.complete && reportInfo(svc, today))) await new Promise((r) => setTimeout(r, 500));
  check('service: a day that ended without a complete report gets its final report', reportInfo(svc, yesterday)?.complete === true);
  check('service: today\'s report is made at the set time, as "day so far"', reportInfo(svc, today)?.complete === false);
  child.stdin.write('{"type":"report"}\n');
  const until2 = Date.now() + 60000;
  while (Date.now() < until2 && !out.includes('"type":"report"')) await new Promise((r) => setTimeout(r, 300));
  const line = out.split('\n').find((l) => l.includes('"type":"report"'));
  const answer = line ? JSON.parse(line) : {};
  check('service: "Create today\'s report" answers with the saved PDF', answer.ok === true && existsSync(answer.path ?? ''), line ?? out.slice(0, 200));
  child.stdin.write('{"type":"quit","report":true}\n');
  child.stdin.end();
  await exited;
  const log = readFileSync(join(svc, 'logs', 'service.log'), 'utf8');
  check('service: quit with report saves today\'s report after the last records', /\[stop\][\s\S]*\[report\].*\(on quit\)/.test(log), log);
  check('service log: reports noted with counts only (no sites or programs)', /\[report\].*catch-up/.test(log) && /\[report\].*daily/.test(log) && /\[report\].*on request/.test(log) && !/example-shop|AnyDesk|paypal|DEMO-LT/.test(log), log);
}

// ---- From browser history to the report: a visit made seconds before "Create today's report" is in it (0.4.2) ----
{
  const svc = join(tmp, 'fresh-history');
  const chromeRoot = join(svc, 'browsers', 'Chrome', 'User Data');
  const edgeRoot = join(svc, 'browsers', 'Edge', 'User Data');
  const ct = (ms) => (BigInt(Math.floor(ms)) + 11644473600000n) * 1000n;
  // Sample History files in Chrome's format (Edge uses the same format; one profile each here, two Chrome profiles).
  const history = (file) => {
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE IF NOT EXISTS urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL);
      CREATE TABLE IF NOT EXISTS visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL, originator_cache_guid TEXT DEFAULT '' NOT NULL);
      CREATE TABLE IF NOT EXISTS visit_source(id INTEGER PRIMARY KEY, source INTEGER NOT NULL);`);
    return db;
  };
  const visit = (file, url, ms, tr = 0) => {
    const db = history(file);
    const u = db.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)').run(url, 'A page title', ct(ms));
    db.prepare('INSERT INTO visits(url, visit_time, transition) VALUES (?, ?, ?)').run(u.lastInsertRowid, ct(ms), tr);
    db.close();
  };
  const now = Date.now();
  const chromeA = join(chromeRoot, 'Default', 'History');
  const chromeB = join(chromeRoot, 'Profile 10', 'History');
  const edge = join(edgeRoot, 'Default', 'History');
  visit(chromeA, 'https://www.example.com/before-consent', now - 3600000, 1);   // before recording was turned on: not read
  history(chromeB).close();
  history(edge).close();
  mkdirSync(svc, { recursive: true });
  writeFileSync(join(svc, 'consent.json'), JSON.stringify({ acceptedAt: new Date(now - 600000).toISOString(), noticeVersion: 1 }));
  // History is due only every hour here: only the report itself can have read the new visits.
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'service', 'main.mjs')], {
    env: { ...process.env, NOTIQ_ACTIVITY_DATA: svc,
      NOTIQ_ACTIVITY_BROWSER_ROOTS: JSON.stringify([{ browser: 'chrome', dir: chromeRoot }, { browser: 'edge', dir: edgeRoot }]),
      NOTIQ_ACTIVITY_CONFIG: JSON.stringify({ historyFirstAfterSec: 3600, historyEverySec: 3600, reportFirstAfterSec: 3600 }) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', r));
  await new Promise((r) => setTimeout(r, 1500));
  const t1 = Date.now() - 4000;
  visit(chromeB, 'https://support.portal-internal.example/tickets/1234?user=someone', t1, 1);       // an internal portal, typed
  visit(chromeB, 'https://support.portal-internal.example/tickets/1234?user=someone', t1 + 2000, 8); // its reload
  visit(edge, 'https://www.w3schools.com/js/default.asp', t1 + 500);
  visit(edge, 'https://www.ilovepdf.com/merge_pdf', t1 + 1000);
  child.stdin.write('{"type":"report"}\n');
  const until = Date.now() + 60000;
  while (Date.now() < until && !out.includes('"type":"report"')) await new Promise((r) => setTimeout(r, 300));
  child.stdin.end();
  await exited;
  const info = reportInfo(svc, localDay(now));
  const saved = info ? JSON.parse(readFileSync(info.json, 'utf8')) : null;
  const sites = saved?.summary.websites ?? [];
  const site = (n) => sites.find((s) => s.site === n);
  check('a report made right after browsing includes those visits (history read just before the report)',
    site('portal-internal.example')?.visits === 1 && site('w3schools.com')?.visits === 1 && site('ilovepdf.com')?.visits === 1, JSON.stringify(sites.map((s) => [s.site, s.visits])));
  check('visits from two browsers and two Chrome profiles, with their times', site('portal-internal.example')?.browsers.join() === 'chrome' && site('ilovepdf.com')?.browsers.join() === 'edge'
    && Math.abs(Date.parse(site('w3schools.com')?.first) - (t1 + 500)) < 1000 && Math.abs(Date.parse(site('portal-internal.example')?.first) - t1) < 1000);
  check('nothing from before recording was turned on; when counting started is kept', !site('example.com') && saved?.summary.coverage.websitesFrom === new Date(now - 600000).toISOString());
  check('the internal portal is kept, as "Uncategorized"', site('portal-internal.example')?.category === 'Uncategorized');
  const recs = readFileSync(join(svc, 'data', `${localDay(now)}.jsonl`), 'utf8');
  check('only domains and times are recorded (no paths, ticket numbers, user names or titles)', recs.includes('support.portal-internal.example') && !/tickets|1234|someone|merge_pdf|default\.asp|A page title/.test(recs));
  const html = reportHtml(saved.summary, saved.meta);
  // A busy day: every site visited is on the page, not only the top 20 (a site visited once was hidden in 0.4.1).
  const many = { ...saved.summary, websites: Array.from({ length: 45 }, (_, i) => ({ site: `site${i}.example`, category: 'Uncategorized', visits: 45 - i, pageLoads: 45 - i, typed: 0,
    first: new Date(now).toISOString(), last: new Date(now).toISOString(), periods: [{ from: new Date(now).toISOString(), to: new Date(now).toISOString() }], hosts: [{ host: `site${i}.example`, visits: 1 }], browsers: ['edge'] })) };
  const manyHtml = reportHtml(many, saved.meta);
  check('every site visited is on the report page, also beyond the first 25 (a compact list)', Array.from({ length: 45 }, (_, i) => `site${i}.example`).every((x) => manyHtml.includes(`>${x}<`) || manyHtml.includes(`${x} <span`)) && manyHtml.includes('Other sites (20)'));
  check('the report page shows the sites, their times, and when NOTIQ was recording', html.includes('portal-internal.example') && html.includes('w3schools.com') && html.includes('ilovepdf.com') && /Recorded on this PC \d\d:\d\d/.test(html) && !html.includes('Counted from'));
}

check('no browser started by these tests is still running', stopProcessesUsing(tmp) === 0);
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} report checks passed (made-up days only; printed headless).`);
process.exit(failed ? 1 : 0);
