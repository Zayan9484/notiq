// NOTIQ's activity controller: runs in the Electron main process and owns the activity component's processes.
//   - the service (activity/service/main.mjs) in an Electron utilityProcess: no console window, ended with NOTIQ;
//   - NotiqProbe.exe (Windows readings), started hidden; its JSON lines go straight to the service.
// It starts both only when activity insights are turned on (consent.json with the NOTIQ notice), restarts either one
// if it stops unexpectedly (after 3 s, at most 5 times an hour each), prints the service's reports with Electron's own
// printToPDF in a hidden window (no Chrome or Edge needed), answers the UI's requests, and stops both cleanly.
// One controller per NOTIQ, and NOTIQ itself runs once (its one-copy lock), so there is never a second probe or service.
import { BrowserWindow, utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const NOTICE_VERSION = 2;   // 1: the earlier standalone app's notice; 2: NOTIQ's notice (activity/notice.mjs)
const RESTART_MS = Number(process.env.NOTIQ_ACTIVITY_RESTART_MS ?? 3000);
const MAX_RESTARTS_PER_HOUR = 5;

/** The consent record when the NOTIQ notice was accepted (or acknowledged), else null. */
export function readActivityConsent(dataDir) {
  try {
    const c = JSON.parse(readFileSync(join(dataDir, 'consent.json'), 'utf8').replace(/^﻿/, ''));
    return Number.isFinite(Date.parse(c.acceptedAt)) && (c.noticeVersion ?? 0) >= NOTICE_VERSION ? c : null;
  } catch {
    return null;
  }
}

/** Prints an HTML page to PDF with Electron (hidden, offscreen window; no scripts; loaded from a file, not a URL). */
export async function printHtmlToPdf(html, { footerTemplate = '<span></span>', tmpDir, timeoutMs = 90000 }) {
  mkdirSync(tmpDir, { recursive: true });
  const file = join(tmpDir, `print-${process.pid}-${Date.now()}.html`);
  writeFileSync(file, html);
  const win = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { offscreen: true, sandbox: true, javascript: false } });
  let timer;
  try {
    const work = (async () => {
      await win.loadFile(file);
      return win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate });
    })();
    return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Making the PDF took too long.')), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
    rmSync(file, { force: true });
  }
}

/**
 * root: the app folder (activity/ and desktop/bin/ are under it); dataDir: the activity data folder; probeExe: the probe;
 * env: extra environment for both (tests); log(kind, message): NOTIQ's diagnostics log; onStatus(status): UI updates.
 */
export function createActivityController({ root, dataDir, probeExe, env = {}, log = () => {}, onStatus = () => {} }) {
  const procs = { service: null, probe: null };
  const restarts = { service: [], probe: [] };
  const timers = { service: null, probe: null };
  const pending = new Map();
  let nextId = 0;
  let stopping = false;
  let running = false;
  let status = { running: false, text: '', apps: 0, sites: 0, problem: null };
  const setStatus = (patch) => { status = { ...status, ...patch }; onStatus(status); };
  const childEnv = () => ({ ...process.env, ...env, NOTIQ_ACTIVITY_DATA: dataDir });

  function allowRestart(which) {
    const now = Date.now();
    restarts[which] = restarts[which].filter((t) => now - t < 3600000);
    if (restarts[which].length >= MAX_RESTARTS_PER_HOUR) return false;
    restarts[which].push(now);
    return true;
  }
  function scheduleRestart(which, start) {
    if (stopping || !running) return;
    if (!allowRestart(which)) {
      log('activity', `${which} stopped again; not restarted (5 restarts in the last hour)`);
      setStatus({ running: false, problem: `The activity ${which} stopped repeatedly.` });
      return;
    }
    clearTimeout(timers[which]);
    timers[which] = setTimeout(() => { if (!stopping && running) start(); }, RESTART_MS);
  }

  // ---- The service (utilityProcess) ----
  function startService() {
    if (procs.service) return;
    const child = utilityProcess.fork(join(root, 'activity', 'service', 'main.mjs'), [], { serviceName: 'NOTIQ activity', stdio: 'pipe', env: childEnv() });
    procs.service = child;
    child.stderr?.on('data', (d) => log('activity', `service: ${String(d).trim().slice(0, 300)}`));
    child.stdout?.on('data', () => {});
    child.on('message', (m) => onServiceMessage(m));
    child.once('exit', (code) => {
      if (procs.service === child) procs.service = null;
      for (const [id, p] of pending) if (p.from === 'service') { p.reject(new Error('The activity service stopped.')); pending.delete(id); }
      if (stopping || !running) return;
      log('activity', `service stopped (exit code ${code})`);
      if (code === 3) { running = false; stopProbe(); setStatus({ running: false, problem: null }); return; }   // no consent
      scheduleRestart('service', startService);
    });
  }
  async function onServiceMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'status') return setStatus({ running: true, text: String(m.text ?? ''), apps: m.apps ?? 0, sites: m.sites ?? 0, problem: null });
    if (m.type === 'print') {
      try {
        const pdf = await printHtmlToPdf(String(m.html), { footerTemplate: String(m.footerTemplate ?? '<span></span>'), tmpDir: join(dataDir, 'tmp') });
        procs.service?.postMessage({ type: 'printed', id: m.id, pdf: new Uint8Array(pdf) });
      } catch (err) {
        procs.service?.postMessage({ type: 'printed', id: m.id, error: err.message });
      }
      return undefined;
    }
    const p = m.id !== undefined && pending.get(m.id);
    if (p) { pending.delete(m.id); p.resolve(m); }
    return undefined;
  }
  /** A request to the service, answered by a message with the same id. */
  function request(message, timeoutMs = 120000) {
    if (!procs.service) return Promise.reject(new Error('Activity insights are not running.'));
    return new Promise((resolve, reject) => {
      const id = `r${++nextId}`;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('The activity service did not answer.')); }, timeoutMs);
      pending.set(id, { from: 'service', resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      procs.service.postMessage({ ...message, id });
    });
  }

  // ---- The probe (NotiqProbe.exe) ----
  function startProbe() {
    if (procs.probe) return;
    if (!existsSync(probeExe) && !env.NOTIQ_ACTIVITY_PROBE_SCRIPT) {
      log('activity', 'NotiqProbe.exe is missing from this copy of NOTIQ');
      setStatus({ problem: 'The activity probe is missing from this copy of NOTIQ.' });
      return;
    }
    // Tests may use a stand-in script (run by Electron's own Node) instead of the probe.
    const child = env.NOTIQ_ACTIVITY_PROBE_SCRIPT
      ? spawn(process.execPath, [env.NOTIQ_ACTIVITY_PROBE_SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...childEnv(), ELECTRON_RUN_AS_NODE: '1' } })
      : spawn(probeExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: childEnv() });
    procs.probe = child;
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      if (line.trim()) procs.service?.postMessage({ type: 'line', line });
    });
    child.stderr.on('data', (d) => log('activity', `probe: ${String(d).trim().slice(0, 300)}`));
    child.on('error', (err) => log('activity', `probe: ${err.message}`));
    child.once('exit', (code) => {
      if (procs.probe === child) procs.probe = null;
      if (stopping || !running) return;
      log('activity', `probe stopped (exit code ${code})`);
      scheduleRestart('probe', startProbe);
    });
  }
  function stopProbe() {
    const p = procs.probe;
    procs.probe = null;
    if (!p) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(); }, 3000);
      p.once('exit', () => { clearTimeout(timer); resolve(); });
      try { p.stdin.end(); } catch { try { p.kill(); } catch { /* gone */ } }
    });
  }

  return {
    get running() { return running; },
    get status() { return status; },
    /** Process ids, for tests: { service, probe }. */
    pids: () => ({ service: procs.service?.pid ?? null, probe: procs.probe?.pid ?? null }),
    /** Starts the probe and the service if insights are turned on. Returns whether they run. */
    start() {
      if (running || stopping) return running;
      if (!readActivityConsent(dataDir)) { setStatus({ running: false, problem: null }); return false; }
      running = true;
      startService();
      startProbe();
      setStatus({ running: true, problem: null });
      log('activity', 'started');
      return true;
    },
    /** Stops both. saveReport: the service saves today's report first (NOTIQ › Quit). */
    async stop({ saveReport = false } = {}) {
      if (stopping) return;
      stopping = true;
      running = false;
      clearTimeout(timers.service);
      clearTimeout(timers.probe);
      await stopProbe();
      const s = procs.service;
      if (s) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => { try { s.kill(); } catch { /* gone */ } resolve(); }, saveReport ? 100000 : 35000);
          s.once('exit', () => { clearTimeout(timer); resolve(); });
          s.postMessage({ type: 'quit', report: saveReport });
        });
      }
      procs.service = null;
      stopping = false;
      setStatus({ running: false, text: '', apps: 0, sites: 0 });
      log('activity', saveReport ? 'stopped (today\'s report saved)' : 'stopped');
    },
    request,
  };
}
