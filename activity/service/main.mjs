// NOTIQ's activity service (built as the Activity Recorder service until 0.4.2).
//
// Inside NOTIQ it runs in Electron's utilityProcess, started by activity/controller.mjs, and talks over
// process.parentPort. Run by itself (tests, tools) it reads JSON lines on standard input and writes them on standard
// output. Either way the messages are the same:
//   in:  { type: 'line', line }   one reading line from NotiqProbe.exe (JSON, checked here), or the reading itself:
//        { type: 'hello', t, computer, user, os }
//        { type: 'fg', t, idle, exe, path, product, company, signer, signed }   or   { type: 'fg', t, none: true }
//        { type: 'procs', t, list: [{ exe, path, product, company, signer, signed, count }] }
//        { type: 'session', t, event }
//        { type: 'report', id? }          today's report → { type: 'report', id, ok, path | message }
//        { type: 'sample-report', id? }   a made-up day's report (never real activity) → the same, with sample: true
//        { type: 'summary', id, day? }    the day's summary (history read first) → { type: 'summary', id, summary }
//        { type: 'reports', id }          the saved reports → { type: 'reports', id, list: [{ day, madeAt, complete, pdf }] }
//        { type: 'printed', id, pdf | error }   the main process's answer to a print request
//        { type: 'quit', report? }        stop; report: true saves today's report first (NOTIQ › Quit)
//   out: { type: 'status', text, apps, sites }   every minute; { type: 'print', id, html, footerTemplate } (NOTIQ only:
//        the main process prints with Electron's printToPDF, so no browser is needed); the answers above.
// It writes records to data\YYYY-MM-DD.jsonl, reads the Chrome and Edge history every minute and just before each
// report or summary (an unchanged history file is skipped), makes the reports (18:00 "day so far"; after midnight or at
// the next start a final report for each recent day without one; reports older than 90 days are deleted), and deletes
// records older than 30 days.
// Without consent.json (the person turning activity insights on) it collects nothing and stops with exit code 3.
// Company mode (0.15.0): with NOTIQ_ACTIVITY_COMPANY_KEY (the organisation's public key, base64) every record is sealed
// (activity/crypto.mjs) into data\YYYY-MM-DD.jsonl.enc; no reports, summaries or report lists are made on this PC (the
// organisation makes them with NOTIQ's company tool). An unusable key: nothing is collected, exit code 4.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { summarizeDay } from './analysis/day.mjs';
import { loadRules } from './analysis/rules.mjs';
import { createBrowserReader } from './browsers.mjs';
import { browserRoots, dataDir, loadConfig, VERSION } from './config.mjs';
import { sampleDay } from './demo/sample-day.mjs';
import { makeReport, pruneReports, reportInfo, reportsDir } from './report/make.mjs';
import { printPdf } from './report/print.mjs';
import { createSampler } from './sampler.mjs';
import { createLog, loadState, readConsent, saveState } from './state.mjs';
import { createSealedStore, createStore, localDay, recordTime } from './store.mjs';
import { createSealer, parsePublicKey } from '../crypto.mjs';

const env = process.env;
const DATA = dataDir(env);
const cfg = loadConfig(env);
const log = createLog(join(DATA, 'logs', 'service.log'));

// ---- Transport: Electron's parentPort inside NOTIQ, or standard input and output on its own ----
const port = process.parentPort ?? null;
const send = (m) => (port ? port.postMessage(m) : process.stdout.write(`${JSON.stringify(m)}\n`));

const consent = readConsent(DATA);
if (!consent) {
  log('stop', 'no consent recorded: nothing is collected');
  process.stderr.write('NOTIQ activity: insights have not been turned on (no consent.json); nothing is collected.\n');
  process.exit(3);
}

const COMPANY = env.NOTIQ_ACTIVITY_COMPANY_KEY ? parsePublicKey(env.NOTIQ_ACTIVITY_COMPANY_KEY) : null;
if (env.NOTIQ_ACTIVITY_COMPANY_KEY && !COMPANY) {
  log('stop', "the organisation's key is not usable: nothing is collected");
  process.stderr.write("NOTIQ activity: the organisation's public key is not usable; nothing is collected.\n");
  process.exit(4);
}
const store = COMPANY ? createSealedStore(join(DATA, 'data'), createSealer(COMPANY)) : createStore(join(DATA, 'data'));
const SEALED = 'On this device, activity records are sealed for your organisation.';
const statePath = join(DATA, 'state.json');
const state = loadState(statePath);
const tmpDir = join(DATA, 'tmp');
rmSync(tmpDir, { recursive: true, force: true });   // copies left by a crash

// Today's counts, for the status line.
const today = { day: null, apps: new Set(), sites: new Set() };
function emit(rec) {
  store.append(rec);
  const day = localDay(recordTime(rec));
  if (day !== localDay(Date.now())) return;
  if (today.day !== day) Object.assign(today, { day, apps: new Set(), sites: new Set() });
  if (rec.k === 'app') today.apps.add(rec.exe.toLowerCase());
  if (rec.k === 'web') today.sites.add(rec.domain);
}

const sampler = createSampler({ gapSec: cfg.gapSec, idleAfterSec: cfg.idleAfterSec, maxIntervalSec: cfg.maxIntervalSec, emit });
const reader = createBrowserReader({
  roots: browserRoots(env), state, tmpDir, sinceMs: Date.parse(consent.acceptedAt), emit, log,
});

// ---- Printing: inside NOTIQ the main process prints (Electron's printToPDF); on its own, headless Chrome or Edge ----
const prints = new Map();
let printId = 0;
function remotePrint(html, { footerTemplate, timeoutMs = 90000 } = {}) {
  return new Promise((resolve, reject) => {
    const id = ++printId;
    const timer = setTimeout(() => { prints.delete(id); reject(new Error('Making the PDF took too long.')); }, timeoutMs);
    prints.set(id, { resolve: (pdf) => { clearTimeout(timer); resolve(pdf); }, reject: (err) => { clearTimeout(timer); reject(err); } });
    send({ type: 'print', id, html, footerTemplate });
  });
}
const print = port ? remotePrint : printPdf;

// ---- Readings from NotiqProbe.exe (checked: plain strings and numbers only, with length limits) ----
const text = (v, max = 300) => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : undefined);
const time = (v) => (Number.isFinite(v) && v > 1e12 && v < 1e13 ? v : NaN);
const SIGNED = new Set(['valid', 'invalid', 'none', 'unknown']);
const appFrom = (m) => ({
  exe: text(m.exe, 120), path: text(m.path, 400), product: text(m.product, 120), company: text(m.company, 120),
  signer: text(m.signer, 160), signed: SIGNED.has(m.signed) ? m.signed : undefined,
  ...(Number.isInteger(m.count) && m.count > 0 ? { count: m.count } : {}),
});

let badLines = 0;
let readings = 0;
function handle(m) {
  switch (m?.type) {
    case 'line': {
      let r;
      try { r = JSON.parse(String(m.line)); } catch { badLines++; return undefined; }
      return ['hello', 'fg', 'procs', 'session'].includes(r?.type) ? handle(r) : void badLines++;
    }
    case 'hello':
      return emit({ k: 'device', t: new Date(time(m.t) || Date.now()).toISOString(), computer: text(m.computer, 64), user: text(m.user, 64), os: text(m.os, 120), version: VERSION });
    case 'fg':
      readings++;
      return sampler.sample(m.none ? { t: time(m.t), none: true } : { t: time(m.t), idle: Number(m.idle) || 0, ...appFrom(m) });
    case 'procs':
      return sampler.procs(time(m.t), Array.isArray(m.list) ? m.list.slice(0, 3000).map(appFrom) : []);
    case 'session':
      return sampler.session(time(m.t), text(m.event, 20));
    case 'report':
      if (COMPANY) return send({ type: 'report', id: m.id, ok: false, message: SEALED });
      return queueReport(localDay(Date.now()), 'on request').then((r) => send({ type: 'report', id: m.id, ...r }));
    case 'sample-report':
      if (COMPANY) return send({ type: 'report', id: m.id, ok: false, message: SEALED });
      return sampleReport().then((r) => send({ type: 'report', id: m.id, sample: true, ...r }));
    case 'summary':
      if (COMPANY) return send({ type: 'summary', id: m.id, summary: null, message: SEALED });
      return send({ type: 'summary', id: m.id, summary: daySummary(/^\d{4}-\d{2}-\d{2}$/.test(m.day ?? '') ? m.day : localDay(Date.now())) });
    case 'reports':
      return send({ type: 'reports', id: m.id, list: COMPANY ? [] : reportList() });
    case 'printed': {
      const p = prints.get(m.id);
      if (!p) return undefined;
      prints.delete(m.id);
      return m.error ? p.reject(new Error(String(m.error))) : p.resolve(Buffer.from(m.pdf));
    }
    case 'quit':
      return finish('quit', m.report === true);
    default:
      badLines++;
      return undefined;
  }
}

// ---- History, old records, status ----
function readHistory() {
  try {
    reader.readAll();
    saveState(statePath, state);
  } catch (err) {
    log('error', `history: ${err.message}`);
  }
}
function prune() {
  try {
    const removed = store.prune(cfg.retentionDays);
    if (removed.length) log('prune', `deleted ${removed.length} day file(s) older than ${cfg.retentionDays} days`);
    const reports = pruneReports(DATA, cfg.reportRetentionDays);
    if (reports.length) log('prune', `deleted ${reports.length} report file(s) older than ${cfg.reportRetentionDays} days`);
  } catch (err) {
    log('error', `prune: ${err.message}`);
  }
}
function status() {
  if (today.day !== localDay(Date.now())) Object.assign(today, { day: localDay(Date.now()), apps: new Set(), sites: new Set() });
  send({ type: 'status', text: `Activity recording on · ${today.apps.size} apps, ${today.sites.size} sites today`, apps: today.apps.size, sites: today.sites.size });
}

/** A day's summary for NOTIQ's Activity view, with the newest browser history. */
function daySummary(day) {
  if (day === localDay(Date.now())) readHistory();
  return summarizeDay(store.read(day), { rules: loadRules(DATA), day, countingFrom: consent.acceptedAt });
}
/** The saved reports, newest first (one per day: the newest made). */
function reportList() {
  const dir = reportsDir(DATA);
  if (!existsSync(dir)) return [];
  const days = new Set(readdirSync(dir).map((f) => /^(?:NOTIQ-Report|Activity-Recorder)-(\d{4}-\d{2}-\d{2})-/.exec(f)?.[1]).filter(Boolean));
  return [...days].sort().reverse().map((day) => {
    const info = reportInfo(DATA, day);
    return info ? { day, madeAt: info.madeAt, complete: info.complete, pdf: info.pdf ? join(dir, info.pdf) : null } : null;
  }).filter((r) => r && r.pdf && existsSync(r.pdf));
}

// ---- Reports: one at a time; a failed day is retried after reportRetryAfterMin, not every minute ----
let reporting = Promise.resolve();
const failedAt = new Map();
/** A report of a made-up day (service/demo/sample-day.mjs), in its own folder <data>\sample\: never real activity. */
function sampleReport() {
  const dir = join(DATA, 'sample');
  rmSync(dir, { recursive: true, force: true });
  const sampleStore = createStore(join(dir, 'data'));
  const day = localDay(Date.now() - 86400000);
  for (const r of sampleDay(day)) sampleStore.append(r);
  return queueReport(day, 'sample', dir);
}

function queueReport(day, why, dataDir = DATA) {
  const run = reporting.then(async () => {
    try {
      // The newest browser history first, so a report never misses visits made since the last regular read.
      if (dataDir === DATA) readHistory();
      const r = await makeReport({ dataDir, day, print });
      if (dataDir === DATA) failedAt.delete(day);
      log('report', `${day} (${why}): ${r.summary.totals.sites} sites, ${r.summary.totals.programsInFront} programs, ${r.meta.complete ? 'complete day' : 'day so far'}`);
      return { ok: true, path: r.pdf };
    } catch (err) {
      if (dataDir === DATA) failedAt.set(day, Date.now());
      log('error', `report ${day} (${why}): ${err.message}`);
      return { ok: false, message: err.message };
    }
  });
  reporting = run;
  return run;
}
const reportAtToday = (now) => {
  const [h, m] = cfg.reportAt.split(':').map(Number);
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
};
let checkingReports = false;
async function reportTick() {
  if (checkingReports || finished) return;
  checkingReports = true;
  try {
    const now = Date.now();
    const todayDay = localDay(now);
    const oldest = localDay(now - cfg.reportCatchUpDays * 86400000);
    const due = (day) => !(failedAt.get(day) > now - cfg.reportRetryAfterMin * 60000);
    for (const day of store.days()) {
      if (finished || day >= todayDay || day < oldest || !due(day)) continue;
      const info = reportInfo(DATA, day);
      if (!info || !info.complete) await queueReport(day, info ? 'final' : 'catch-up');
    }
    const info = reportInfo(DATA, todayDay);
    if (!finished && now >= reportAtToday(now) && due(todayDay) && (!info || Date.parse(info.madeAt) < reportAtToday(now))) await queueReport(todayDay, 'daily');
  } catch (err) {
    log('error', `reports: ${err.message}`);
  } finally {
    checkingReports = false;
  }
}

const every = (sec, fn) => setInterval(fn, Math.max(0.2, sec) * 1000).unref();
if (!COMPANY) setTimeout(() => { reportTick(); every(cfg.reportCheckEverySec, reportTick); }, cfg.reportFirstAfterSec * 1000).unref();
setTimeout(() => { readHistory(); every(cfg.historyEverySec, readHistory); }, cfg.historyFirstAfterSec * 1000).unref();
every(cfg.statusEverySec, status);
every(cfg.pruneEveryHours * 3600, prune);
prune();

let finished = false;
/** saveReport: NOTIQ › Quit saves today's report (up to 90 s) after the last records are written. */
function finish(reason, saveReport = false) {
  if (finished) return;
  finished = true;
  sampler.end();
  readHistory();
  emit({ k: 'service', t: new Date().toISOString(), event: 'stop' });
  log('stop', `${reason}; ${readings} readings${badLines ? `, ${badLines} unreadable lines` : ''}`);
  // A report being made is allowed to finish.
  if (saveReport && !COMPANY) queueReport(localDay(Date.now()), 'on quit');
  Promise.race([reporting, new Promise((r) => setTimeout(r, saveReport ? 90000 : 30000))]).finally(() => process.exit(0));
}

log('start', `NOTIQ activity service ${VERSION}, pid ${process.pid}${port ? ' (in NOTIQ)' : ''}${COMPANY ? `, sealing for key ${COMPANY.keyId}` : ''}`);
emit({ k: 'service', t: new Date().toISOString(), event: 'start', version: VERSION });
status();

const onMessage = (m) => {
  try { handle(m); } catch (err) { log('error', `reading ${String(m?.type).slice(0, 20)}: ${err.message}`); }
};
if (port) {
  port.on('message', (e) => onMessage(e.data));
} else {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { badLines++; return; }
    onMessage(m);
  });
  lines.on('close', () => finish('input closed'));
}
