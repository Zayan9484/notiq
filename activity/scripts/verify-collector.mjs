// Checks NOTIQ's activity service (collection) with made-up data only. It never reads this PC's real
// browser history or activity: the browser history comes from sample History databases built here, and the
// readings from NotiqProbe.exe are written by this script. Output: activity/tmp/verify-collector/.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createBrowserReader, domainOf, findProfiles } from '../service/browsers.mjs';
import { createSampler } from '../service/sampler.mjs';
import { createStore, localDay } from '../service/store.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'verify-collector');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
};
const sec = 1000;

// ---- 1. A self-contained module: imports stay inside activity/, no app ports or folders ---------------------
{
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) {
    if (['tmp', 'bin', 'node_modules'].includes(n.name)) continue;
    const p = join(d, n.name);
    if (n.isDirectory()) walk(p); else if (/\.(mjs|js|cs|json)$/.test(n.name)) files.push(p);
  } };
  walk(root);
  const outside = [];
  const synora = [];
  let local = 0;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    // Static imports and exports (statements starting a line) and dynamic import() calls.
    for (const m of src.matchAll(/^\s*import\s[^;'"]*?['"]([^'"]+)['"]|^\s*export\s[^;'"]*?\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm)) {
      const spec = m[1] ?? m[2] ?? m[3];
      // Node's own modules, and Electron (the runtime NOTIQ's controller uses since 0.12.0), are not NOTIQ app code.
      if (spec.startsWith('node:') || spec === 'electron') continue;
      local++;
      const target = resolve(dirname(f), spec);
      if (!spec.startsWith('.') || relative(root, target).startsWith('..')) outside.push(`${relative(root, f)} → ${spec}`);
    }
    if (f !== fileURLToPath(import.meta.url) && /CueNote Desktop|Programs\\\\Synora|127\.0\.0\.1:417\d|cuenote\.log/i.test(src)) synora.push(relative(root, f));
  }
  check('every import stays inside activity/ (the module uses none of the NOTIQ app code)', files.length > 5 && local >= 20 && outside.length === 0, `${local} local imports; outside: ${outside.join(', ')}`);
  check('no Synora ports, folders or logs are referred to', synora.length === 0, synora.join(', '));
}

// ---- 2. Day files ------------------------------------------------------------------------------------
{
  const store = createStore(join(tmp, 'store'));
  const day1 = new Date(2026, 9, 1, 10, 0, 0).getTime();
  const day2 = new Date(2026, 10, 12, 10, 0, 0).getTime();
  store.append({ k: 'session', t: new Date(day1).toISOString(), event: 'lock' });
  store.append({ k: 'app', from: new Date(day2).toISOString(), to: new Date(day2 + 5000).toISOString(), exe: 'a.exe' });
  writeFileSync(store.file(localDay(day2)), `${readFileSync(store.file(localDay(day2)), 'utf8')}{"k":"app","fro`);   // a line cut off
  check('records go into the file of their local day', store.days().join() === `${localDay(day1)},${localDay(day2)}`, store.days().join());
  check('a damaged line is skipped when reading', store.read(localDay(day2)).length === 1);
  const removed = store.prune(30, day2);
  check('day files older than 30 days are deleted, newer ones kept', removed.join() === localDay(day1) && store.days().join() === localDay(day2), removed.join());
}

// ---- 3. App intervals, idle, gaps, midnight, sessions, running programs -----------------------------------
{
  const recs = [];
  const s = createSampler({ gapSec: 10, idleAfterSec: 120, maxIntervalSec: 300, emit: (r) => recs.push(r) });
  const t0 = new Date(2026, 10, 12, 9, 0, 0).getTime();
  const A = { exe: 'Editor.exe', path: 'C:\\Program Files\\Editor\\Editor.exe', product: 'Editor', signed: 'valid', signer: 'Editor Ltd' };
  const B = { exe: 'Browser.exe', path: 'C:\\Program Files\\Browser\\Browser.exe', signed: 'valid' };
  for (let i = 0; i <= 10; i += 2) s.sample({ t: t0 + i * sec, idle: 0, ...A });
  for (let i = 12; i <= 20; i += 2) s.sample({ t: t0 + i * sec, idle: 1, ...B });
  s.sample({ t: t0 + 22 * sec, none: true });
  const apps = recs.filter((r) => r.k === 'app');
  check('switching programs closes one interval and starts the next', apps.length === 2 && apps[0].exe === 'Editor.exe' && apps[1].exe === 'Browser.exe', JSON.stringify(apps));
  check('durations: 12 s for the first program, 10 s for the second (to the next reading)', apps[0]?.activeSec === 12 && apps[1]?.activeSec === 10 && apps[1]?.to === new Date(t0 + 22 * sec).toISOString(), JSON.stringify(apps.map((a) => a.activeSec)));
  check('program details are kept (product, signer, signature)', apps[0]?.product === 'Editor' && apps[0]?.signer === 'Editor Ltd' && apps[0]?.signed === 'valid');

  recs.length = 0;
  s.sample({ t: t0 + 100 * sec, idle: 0, ...A });
  s.sample({ t: t0 + 102 * sec, idle: 100, ...A });
  s.sample({ t: t0 + 104 * sec, idle: 121, ...A });
  s.sample({ t: t0 + 106 * sec, idle: 300, ...A });
  s.session(t0 + 107 * sec, 'lock');
  const idleRec = recs.find((r) => r.k === 'app');
  check('no input for over 2 minutes counts as idle, not active', idleRec?.activeSec === 3 && idleRec?.idleSec === 3, JSON.stringify(idleRec));
  check('a lock closes the interval and is recorded', recs.at(-1)?.k === 'session' && recs.at(-1)?.event === 'lock');

  recs.length = 0;
  s.sample({ t: t0 + 200 * sec, idle: 0, ...A });
  s.sample({ t: t0 + 202 * sec, idle: 0, ...A });
  s.sample({ t: t0 + 230 * sec, idle: 0, ...A });   // 28 s without readings
  s.sample({ t: t0 + 232 * sec, idle: 0, ...A });
  s.end();
  const gaps = recs.filter((r) => r.k === 'app');
  check('time without readings (asleep, service down) is not counted', gaps.length === 2 && gaps[0].activeSec === 2 && gaps[1].activeSec === 2, JSON.stringify(gaps.map((g) => g.activeSec)));

  const long = [];
  const s2 = createSampler({ gapSec: 10, idleAfterSec: 120, maxIntervalSec: 10, emit: (r) => long.push(r) });
  for (let i = 0; i <= 24; i += 2) s2.sample({ t: t0 + i * sec, idle: 0, ...A });
  s2.end();
  const total = long.reduce((n, r) => n + r.activeSec, 0);
  check('a long interval is written in parts (at most a few minutes lost in a crash), nothing double-counted', long.length >= 2 && total === 24, `${long.length} parts, ${total} s`);

  const night = [];
  const s3 = createSampler({ emit: (r) => night.push(r) });
  const late = new Date(2026, 10, 12, 23, 59, 50).getTime();
  for (let i = 0; i <= 20; i += 2) s3.sample({ t: late + i * sec, idle: 0, ...A });
  s3.end();
  check('an interval across midnight is split between the two days', night.length === 2 && localDay(Date.parse(night[0].from)) !== localDay(Date.parse(night[1].from)) && night[0].activeSec === 10 && night[1].activeSec === 10, JSON.stringify(night.map((n) => [n.from, n.activeSec])));

  const procs = [];
  const s4 = createSampler({ emit: (r) => procs.push(r) });
  const P = (exe) => ({ exe, path: `C:\\Apps\\${exe}`, signed: 'none' });
  s4.procs(t0, [P('one.exe'), P('two.exe')]);
  s4.procs(t0 + 60 * sec, [P('two.exe'), P('three.exe')]);
  s4.procs(t0 + 86400 * sec, [P('two.exe')]);
  const ev = procs.map((p) => `${p.event}:${p.exe}`).join(' ');
  check('running programs: what runs at first, what starts and ends, and what runs on a new day', ev === 'running:one.exe running:two.exe start:three.exe end:one.exe running:two.exe', ev);
}

// ---- 4. Browser history (sample databases) -----------------------------------------------------------
const T0 = Date.now() - 3600 * sec;   // "recording turned on" an hour ago
const chromeTime = (ms) => (BigInt(Math.floor(ms)) + 11644473600000n) * 1000n;
function addVisits(file, visits, modern = true) {
  mkdirSync(dirname(file), { recursive: true });
  const fresh = !existsSync(file);
  const db = new DatabaseSync(file);
  if (fresh) {
    db.exec(`CREATE TABLE urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL,
                typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL);
             CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER,
                transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL
                ${modern ? ", originator_cache_guid TEXT DEFAULT '' NOT NULL" : ''});
             ${modern ? 'CREATE TABLE visit_source(id INTEGER PRIMARY KEY, source INTEGER NOT NULL);' : ''}`);
  }
  for (const v of visits) {
    const u = db.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)').run(v.url, v.title ?? 'A page title', chromeTime(v.ms));
    const vis = modern
      ? db.prepare('INSERT INTO visits(url, visit_time, transition, originator_cache_guid) VALUES (?, ?, ?, ?)').run(u.lastInsertRowid, chromeTime(v.ms), v.tr | 0, v.origin ?? '')
      : db.prepare('INSERT INTO visits(url, visit_time, transition) VALUES (?, ?, ?)').run(u.lastInsertRowid, chromeTime(v.ms), v.tr | 0);
    if (modern && v.source !== undefined) db.prepare('INSERT INTO visit_source(id, source) VALUES (?, ?)').run(vis.lastInsertRowid, v.source);
  }
  db.close();
}
const browserDir = join(tmp, 'browsers');
const chromeRoot = join(browserDir, 'Google', 'Chrome', 'User Data');
const edgeRoot = join(browserDir, 'Microsoft', 'Edge', 'User Data');
const roots = [{ browser: 'chrome', dir: chromeRoot }, { browser: 'edge', dir: edgeRoot }];
const chromeHistory = join(chromeRoot, 'Default', 'History');
addVisits(chromeHistory, [
  { ms: T0 - 60 * sec, url: 'https://before-consent.test/', tr: 1 },
  { ms: T0 + 10 * sec, url: 'https://www.Example.COM/secret-path?q=salary-review', title: 'Secret project plan', tr: 1 },
  { ms: T0 + 20 * sec, url: 'https://docs.company.test/handbook/page', tr: 0 },
  { ms: T0 + 30 * sec, url: 'https://ads.tracker.test/frame', tr: 3 },
  { ms: T0 + 40 * sec, url: 'https://synced-source.test/', tr: 1, source: 0 },
  { ms: T0 + 50 * sec, url: 'https://synced-origin.test/', tr: 1, origin: 'another-device' },
  { ms: T0 + 60 * sec, url: 'chrome://settings/passwords', tr: 1 },
  { ms: T0 + 70 * sec, url: 'file:///C:/Users/someone/Documents/payslip.pdf', tr: 1 },
  { ms: T0 + 80 * sec, url: 'https://redirected.test/landing', tr: 0x80000000 | 0 },
  { ms: T0 + 90 * sec, url: 'https://added-by-extension.test/', tr: 0, source: 2 },
  { ms: T0 + 100 * sec, url: 'https://xn--80ak6aa92e.com/login', tr: 0, source: 1 },
]);
mkdirSync(join(chromeRoot, 'Profile 1'), { recursive: true });   // a profile without history
addVisits(join(edgeRoot, 'Default', 'History'), [{ ms: T0 + 15 * sec, url: 'https://outlook.office.com/mail/inbox/id/AAMkPrivateMessageId', tr: 1 }], false);
addVisits(join(edgeRoot, 'System Profile', 'History'), [{ ms: T0 + 16 * sec, url: 'https://system-profile.test/', tr: 1 }], false);

{
  check('domains: host name only, lower case; non-web addresses are refused',
    domainOf('https://WWW.Site.test./a/b?c=d') === 'www.site.test' && domainOf('chrome://settings') === null && domainOf('file:///C:/x') === null && domainOf('not a url') === null);
  const profiles = findProfiles(roots).map((p) => p.key).join(' ');
  check('Chrome and Edge profiles with a history are found (not the system profile)', profiles === 'chrome|Default edge|Default', profiles);

  const visits = [];
  const logs = [];
  const state = {};
  const reader = createBrowserReader({ roots, state, tmpDir: join(tmp, 'history-tmp'), sinceMs: T0, emit: (r) => visits.push(r), log: (k, m) => logs.push(m) });
  const n = reader.readAll();
  const got = visits.map((v) => `${v.browser}:${v.domain}:${v.how}${v.redirect ? ':redirect' : ''}`).sort().join(' ');
  check('visits read: typed, link, redirect, punycode; Edge with an older history format', n === 5 && got === 'chrome:docs.company.test:link chrome:redirected.test:link:redirect chrome:www.example.com:typed chrome:xn--80ak6aa92e.com:link edge:outlook.office.com:typed', got);
  check('left out: before turning on, pages inside pages, synced, extension-added, settings pages, local files',
    !/before-consent|ads\.tracker|synced|added-by-extension|settings|payslip|system-profile/.test(JSON.stringify(visits)));
  const text = JSON.stringify(visits);
  check('no full address, path, search term, page title or message id is kept', !/secret|salary|Secret project|AAMk|inbox|handbook|landing|login/.test(text), text);
  check('visit times are right (to the second)', visits.find((v) => v.domain === 'www.example.com')?.t === new Date(T0 + 10 * sec).toISOString());
  check('the browser history copies are deleted after reading', readdirSync(join(tmp, 'history-tmp')).length === 0);

  check('an unchanged history is not read again', reader.readAll() === 0 && visits.length === 5);
  addVisits(chromeHistory, [{ ms: T0 + 200 * sec, url: 'https://new-visit.test/', tr: 1 }]);
  check('new visits are read once', reader.readAll() === 1 && visits.at(-1).domain === 'new-visit.test');

  rmSync(chromeHistory);
  addVisits(chromeHistory, [{ ms: T0 + 150 * sec, url: 'https://older-than-last-read.test/', tr: 1 }, { ms: T0 + 300 * sec, url: 'https://after-clear.test/', tr: 1 }]);
  const before = visits.length;
  reader.readAll();
  check('a cleared history: new visits are read, nothing is counted twice', visits.length === before + 1 && visits.at(-1).domain === 'after-clear.test', visits.slice(before).map((v) => v.domain).join());

  writeFileSync(join(edgeRoot, 'Default', 'History'), 'not a database');
  let threw = false;
  try { reader.readAll(); } catch { threw = true; }
  check('an unreadable history is logged without stopping (and the log has no addresses)', !threw && logs.some((m) => m.startsWith('edge|Default: could not be read')) && !logs.join(' ').includes('.test'), logs.join(' | '));
  addVisits(join(edgeRoot, 'Default', 'History.fresh'), []);
}

// ---- 5. The service end to end (readings written by this script) ---------------------------------------
async function runService({ data, lines = [], consent = true, waitMs = 1500 }) {
  mkdirSync(data, { recursive: true });
  if (consent) writeFileSync(join(data, 'consent.json'), JSON.stringify({ acceptedAt: new Date(T0).toISOString(), noticeVersion: 1 }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'service', 'main.mjs')], {
    env: { ...process.env, NOTIQ_ACTIVITY_DATA: data, NOTIQ_ACTIVITY_BROWSER_ROOTS: JSON.stringify(roots),
      NOTIQ_ACTIVITY_CONFIG: JSON.stringify({ historyFirstAfterSec: 0, historyEverySec: 0.3, statusEverySec: 0.3 }) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((res) => child.on('exit', (code) => res(code)));
  for (const l of lines) child.stdin.write(`${typeof l === 'string' ? l : JSON.stringify(l)}\n`);
  await Promise.race([exited, new Promise((r) => setTimeout(r, waitMs))]);
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 15000);
  const code = await exited;
  clearTimeout(timer);
  return { code, out, err };
}
const readDays = (data) => {
  const dir = join(data, 'data');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
};
{
  // Fresh sample histories for this run.
  rmSync(browserDir, { recursive: true, force: true });
  addVisits(chromeHistory, [{ ms: T0 + 10 * sec, url: 'https://www.example.com/x?q=private', tr: 1 }, { ms: T0 + 20 * sec, url: 'https://docs.company.test/', tr: 0 }]);
  const data = join(tmp, 'service');
  const now = Date.now();
  const A = { exe: 'Editor.exe', path: 'C:\\Program Files\\Editor\\Editor.exe', product: 'Editor', company: 'Editor Ltd', signer: 'Editor Ltd', signed: 'valid' };
  const lines = [
    { type: 'hello', t: now, computer: 'TEST-PC', user: 'tester', os: 'Windows 11 Pro' },
    { type: 'procs', t: now, list: [{ ...A, count: 2 }, { exe: 'Helper.exe', path: '%USERPROFILE%\\Downloads\\Helper.exe', signed: 'none', count: 1 }] },
    ...[0, 2, 4, 6].map((i) => ({ type: 'fg', t: now + i * sec, idle: 0, ...A })),
    'this is not JSON',
    { type: 'fg', t: now + 8 * sec, idle: 0, exe: 'X'.repeat(5000), path: 'C:\\x.exe' },
    { type: 'fg', t: now + 10 * sec, none: true },
    { type: 'session', t: now + 11 * sec, event: 'lock' },
    { type: 'session', t: now + 20 * sec, event: 'unlock' },
  ];
  const r = await runService({ data, lines });
  const recs = readDays(data);
  const kinds = (k) => recs.filter((x) => x.k === k);
  check('service: stops cleanly when its input closes', r.code === 0, `exit ${r.code} ${r.err}`);
  check('service: device record (computer, user, Windows, version)', kinds('device')[0]?.computer === 'TEST-PC' && kinds('device')[0]?.version === JSON.parse(readFileSync(join(root, '..', 'package.json'), 'utf8')).version);
  check('service: app intervals from the readings', kinds('app').some((a) => a.exe === 'Editor.exe' && a.activeSec === 8), JSON.stringify(kinds('app')));
  check('service: overlong text from a reading is cut short', kinds('app').every((a) => a.exe.length <= 120));
  check('service: running programs, with their count and file location', kinds('proc').some((p) => p.exe === 'Helper.exe' && p.path.startsWith('%USERPROFILE%')) && kinds('proc').some((p) => p.count === 2));
  check('service: lock and unlock', kinds('session').map((s) => s.event).join() === 'lock,unlock');
  check('service: websites from the browser history', kinds('web').map((w) => w.domain).sort().join() === 'docs.company.test,www.example.com', kinds('web').map((w) => w.domain).join());
  check('service: start and stop recorded', kinds('service').map((s) => s.event).join() === 'start,stop');
  check('service: status lines for the tray icon', /"type":"status","text":"Activity recording on · \d+ apps, \d+ sites today"/.test(r.out), r.out.slice(0, 200));
  const log = readFileSync(join(data, 'logs', 'service.log'), 'utf8');
  check('service log: start, stop and counts only (no programs or websites)', /\[start\]/.test(log) && /\[stop\]/.test(log) && /1 unreadable lines/.test(log) && !/Editor|example|company\.test|TEST-PC/.test(log), log);
  check('service: where the history reading got to is saved', JSON.parse(readFileSync(join(data, 'state.json'), 'utf8')).history?.['chrome|Default']?.lastId === 2);

  const none = join(tmp, 'no-consent');
  const r2 = await runService({ data: none, consent: false, lines: [{ type: 'fg', t: now, idle: 0, ...A }] });
  check('without consent nothing is collected (exit code 3, no records)', r2.code === 3 && !existsSync(join(none, 'data')), `exit ${r2.code}`);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} collector checks passed (made-up data only; no real history or activity read).`);
process.exit(failed ? 1 : 0);
