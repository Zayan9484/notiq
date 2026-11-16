// Performance figures for Activity Recorder, without recording anyone's real activity:
//   1. the real readings' cost on this PC (ActivityRecorder.exe --bench: timings and counts only, nothing written);
//   2. the app and service running for a while at the normal intervals with made-up readings (CPU and memory);
//   3. reading a large made-up browser history (first read, unchanged, a few new visits);
//   4. a busy made-up day: day-file size, analysis time, PDF time and size.
// Prints a table and saves activity-recorder/tmp/measure/results.json. About 3 minutes.
//   node --disable-warning=ExperimentalWarning scripts/measure.mjs [--seconds 120]
import { execFileSync, spawn } from 'node:child_process';
import { cpus } from 'node:os';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { summarizeDay } from '../service/analysis/day.mjs';
import { loadRules } from '../service/analysis/rules.mjs';
import { createBrowserReader } from '../service/browsers.mjs';
import { makeReport } from '../service/report/make.mjs';
import { createStore, localDay } from '../service/store.mjs';
import { buildNative } from './build-native.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'measure');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const SECONDS = Number(arg('--seconds') ?? 120);
const out = {};
const exe = buildNative();

// ---- 1. The real readings (timings only) ----
out.bench = JSON.parse(execFileSync(exe, ['--bench'], { encoding: 'utf8', windowsHide: true }));

// ---- 2. Running for a while (made-up readings, normal intervals) ----
const ps = (pids) => JSON.parse(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
  `@(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ id = $_.Id; cpu = $_.TotalProcessorTime.TotalSeconds; ws = $_.WorkingSet64; priv = $_.PrivateMemorySize64 } }) | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true }) || '[]');
{
  const data = join(tmp, 'run');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'consent.json'), JSON.stringify({ acceptedAt: new Date().toISOString(), noticeVersion: 1 }));
  const child = spawn(exe, ['--headless', '--seconds', String(SECONDS + 15)], {
    env: { ...process.env, NOTIQ_ACTIVITY_TEST: '1', NOTIQ_ACTIVITY_FAKE: '1', NOTIQ_ACTIVITY_DATA: data, NOTIQ_ACTIVITY_NODE: process.execPath, NOTIQ_ACTIVITY_ROOT: root,
      NOTIQ_ACTIVITY_BROWSER_ROOTS: '[]', NOTIQ_ACTIVITY_SECURITY: 'off', NOTIQ_ACTIVITY_SAMPLE_MS: '2000', NOTIQ_ACTIVITY_PROCS_MS: '60000' },
    stdio: 'ignore', windowsHide: true,
  });
  await sleep(10000);
  const nodePid = Number(/pid (\d+)/.exec(readFileSync(join(data, 'logs', 'service.log'), 'utf8'))?.[1]);
  const pids = [child.pid, nodePid];
  const a = ps(pids);
  const ta = Date.now();
  await sleep(SECONDS * 1000);
  const b = ps(pids);
  const wall = (Date.now() - ta) / 1000;
  const per = (pid) => {
    const x = [a].flat().find((p) => p.id === pid);
    const y = [b].flat().find((p) => p.id === pid);
    return { cpuPctOfOneCore: Math.round(((y.cpu - x.cpu) / wall) * 1000) / 10, workingSetMB: Math.round(y.ws / 1048576), privateMB: Math.round(y.priv / 1048576) };
  };
  out.running = { seconds: Math.round(wall), cores: cpus().length, app: per(child.pid), service: per(nodePid) };
  await new Promise((r) => child.on('exit', r));
  const recs = readFileSync(join(data, 'data', `${localDay(Date.now())}.jsonl`), 'utf8');
  out.running.dayFileBytesPerHour = Math.round((recs.length / wall) * 3600);
}

// ---- 3. A large browser history ----
{
  const dir = join(tmp, 'browser', 'Default');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'History');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL);
    CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL, originator_cache_guid TEXT DEFAULT '' NOT NULL);
    CREATE TABLE visit_source(id INTEGER PRIMARY KEY, source INTEGER NOT NULL);`);
  const N = 150000;
  const start = Date.now() - 90 * 86400000;
  const insU = db.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)');
  const insV = db.prepare('INSERT INTO visits(url, visit_time, transition) VALUES (?, ?, ?)');
  const ct = (ms) => (BigInt(Math.floor(ms)) + 11644473600000n) * 1000n;
  db.exec('BEGIN');
  for (let i = 0; i < N; i++) {
    const ms = start + (i / N) * 90 * 86400000;
    const u = insU.run(`https://site${i % 2000}.example/page/${i}?q=${i}`, `A made-up page title ${i}`, ct(ms));
    insV.run(u.lastInsertRowid, ct(ms), i % 5 === 0 ? 1 : 0);
  }
  db.exec('COMMIT');
  db.close();
  const size = statSync(file).size;
  const state = {};
  let n = 0;
  const reader = createBrowserReader({ roots: [{ browser: 'chrome', dir: join(tmp, 'browser') }], state, tmpDir: join(tmp, 'hist-tmp'), sinceMs: Date.now() - 86400000, emit: () => n++ });
  let t = Date.now();
  reader.readAll();
  const first = Date.now() - t;
  const firstVisits = n;
  t = Date.now();
  reader.readAll();
  const unchanged = Date.now() - t;
  const db2 = new DatabaseSync(file);
  for (let i = 0; i < 100; i++) {
    const u = db2.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)').run(`https://new${i}.example/`, 'new', ct(Date.now()));
    db2.prepare('INSERT INTO visits(url, visit_time, transition) VALUES (?, ?, ?)').run(u.lastInsertRowid, ct(Date.now()), 1);
  }
  db2.close();
  n = 0;
  t = Date.now();
  reader.readAll();
  out.history = { historyMB: Math.round(size / 1e5) / 10, visitsInFile: N, firstReadMs: first, firstReadVisits: firstVisits, unchangedMs: unchanged, newVisitsMs: Date.now() - t, newVisits: n };
}

// ---- 4. A busy made-up day ----
{
  const day = localDay(Date.now() - 86400000);
  const [y, m, d] = day.split('-').map(Number);
  const t0 = new Date(y, m - 1, d, 8, 0).getTime();
  const data = join(tmp, 'busy');
  const store = createStore(join(data, 'data'));
  const apps = Array.from({ length: 40 }, (_, i) => ({ exe: `App${i}.exe`, path: `C:\\Program Files\\Vendor${i}\\App${i}.exe`, product: `Application ${i}`, company: `Vendor ${i} Ltd`, signer: `Vendor ${i} Ltd`, signed: 'valid' }));
  store.append({ k: 'service', t: new Date(t0).toISOString(), event: 'start', version: '0.4.0' });
  store.append({ k: 'device', t: new Date(t0).toISOString(), computer: 'TEST-PC', user: 'tester', os: 'Windows 11', version: '0.4.0' });
  for (const a of apps) store.append({ k: 'proc', t: new Date(t0).toISOString(), event: 'running', ...a });
  // 10 hours, a different program every 30 s, and a website visit every 20 s.
  for (let s = 0; s < 10 * 3600; s += 30) {
    store.append({ k: 'app', from: new Date(t0 + s * 1000).toISOString(), to: new Date(t0 + (s + 30) * 1000).toISOString(), ...apps[(s / 30) % 40], activeSec: 28, idleSec: 2 });
  }
  for (let s = 0; s < 10 * 3600; s += 20) store.append({ k: 'web', t: new Date(t0 + s * 1000).toISOString(), domain: `www.site${(s / 20) % 300}.example`, browser: 'chrome', profile: 'Default', how: 'link' });
  store.append({ k: 'service', t: new Date(t0 + 10 * 3600000).toISOString(), event: 'stop' });
  const bytes = statSync(store.file(day)).size;
  const records = store.read(day);
  let t = Date.now();
  summarizeDay(records, { rules: loadRules(null), day });
  const analysis = Date.now() - t;
  t = Date.now();
  const r = await makeReport({ dataDir: data, day });
  out.busyDay = { records: records.length, dayFileKB: Math.round(bytes / 1024), analysisMs: analysis, reportMs: Date.now() - t, pdfKB: Math.round(statSync(r.pdf).size / 1024) };
}

writeFileSync(join(tmp, 'results.json'), JSON.stringify(out, null, 2));
const b = out.bench;
const r = out.running;
console.log(`
| What | Result |
|---|---|
| One reading of the program in front (every 2 s) | ${b.sampleMs} ms |
| Listing running programs (every 60 s) | ${b.listMs} ms (${b.programs} programs); the first listing ${(b.listFirstMs / 1000).toFixed(1)} s, reading each program's signature once |
| Estimated cost of the real readings | ${((b.sampleMs / 2000 + b.listMs / 60000) * 100).toFixed(3)} % of one core |
| App (ActivityRecorder.exe), ${r.seconds} s at normal intervals | ${r.app.cpuPctOfOneCore} % of one core, ${r.app.workingSetMB} MB working set, ${r.app.privateMB} MB private |
| Service (node.exe), same run | ${r.service.cpuPctOfOneCore} % of one core, ${r.service.workingSetMB} MB working set, ${r.service.privateMB} MB private |
| Day file with a switch every 2-6 s (made-up, extreme) | about ${Math.round(r.dayFileBytesPerHour / 1024)} KB per hour |
| Browser history of ${out.history.visitsInFile.toLocaleString('en-GB')} visits (${out.history.historyMB} MB) | first read ${out.history.firstReadMs} ms (${out.history.firstReadVisits} visits since "turned on"), unchanged ${out.history.unchangedMs} ms, 100 new visits ${out.history.newVisitsMs} ms |
| Busy day (10 h, a program switch every 30 s, a site every 20 s: ${out.busyDay.records.toLocaleString('en-GB')} records) | day file ${out.busyDay.dayFileKB} KB, analysis ${out.busyDay.analysisMs} ms, PDF ${out.busyDay.reportMs} ms (${out.busyDay.pdfKB} KB) |
`);
