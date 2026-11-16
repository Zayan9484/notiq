// Prints an HTML page to PDF with the headless Chrome or Edge already on the PC. The approach is copied from
// Synora's lib/chrome.mjs and trimmed to printing; nothing is imported from Synora. The page is loaded with
// Page.setDocumentContent, never as a URL, so its size is not limited, and it loads nothing from the internet
// (everything is inline). The browser runs with its own temporary profile, background networking off, and a time
// limit; the profile is deleted afterwards, and any browser process still using it is stopped (only those).
//
// Two ways to talk to the browser, tried in this order:
//   1. the DevTools pipe (no network port at all). Works with Chrome.
//   2. a DevTools port on 127.0.0.1 only, chosen by the browser, open for the few seconds of printing. Needed for
//      Edge: on the development laptop headless Edge 157 hands over to a background process of its own and quits at
//      once, so the pipe is lost, but that background process still writes its port into the profile folder.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** The browsers on this PC that can print, in the order tried: NOTIQ_ACTIVITY_BROWSER if set, Chrome, then Edge. */
export function findBrowsers(env = process.env) {
  const local = env.LOCALAPPDATA ?? '';
  const candidates = [
    env.NOTIQ_ACTIVITY_BROWSER,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  return [...new Set(candidates.filter((p) => existsSync(p)))];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browserName = (path) => (/msedge/i.test(path) ? 'Edge' : /chrome/i.test(path) ? 'Chrome' : 'the browser');
const FLAGS = [
  '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-default-apps',
  '--disable-background-networking', '--disable-component-update', '--no-pings', '--disable-domain-reliability',
  '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
];

/**
 * html → PDF bytes, with the first browser and connection that work. footerTemplate: Chromium's print footer (may
 * use <span class="pageNumber"> and "totalPages"). Throws when nothing worked (the message names each try).
 * browser: one browser to use (no others are tried). transports: ['pipe', 'port'] by default.
 */
export async function printPdf(html, { tmpDir, footerTemplate = '<span></span>', timeoutMs = 90000, browser, transports } = {}) {
  const browsers = browser ? [browser] : findBrowsers();
  if (!browsers.length) throw new Error('Google Chrome or Microsoft Edge was not found (needed to make the PDF).');
  const errors = [];
  // One time limit for the whole print: once it is reached, no further browser or connection is tried.
  const deadline = Date.now() + timeoutMs;
  for (const b of browsers) {
    // Edge: the port first (its pipe is lost when it hands over); Chrome: the pipe first (no port at all).
    for (const transport of transports ?? (/msedge/i.test(b) ? ['port', 'pipe'] : ['pipe', 'port'])) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`The PDF could not be made (${[...errors, 'making the PDF took too long'].join('; ')})`);
      try {
        return await printWith(b, html, { tmpDir, footerTemplate, timeoutMs: left, transport });
      } catch (err) {
        errors.push(`${browserName(b)} (${transport}): ${err.message}`);
        if (/could not start/.test(err.message)) break;   // the program itself is missing or blocked
      }
    }
  }
  throw new Error(`The PDF could not be made (${errors.join('; ')})`);
}

/** The pipe: messages end with a NUL byte; it is lost if the started process quits. */
function pipeConnection(proc, onMessage, fail) {
  proc.on('exit', () => fail(new Error('The browser stopped while making the PDF.')));
  const [, , , toBrowser, fromBrowser] = proc.stdio;
  toBrowser.on('error', () => {});
  let buf = '';
  fromBrowser.setEncoding('utf8');
  fromBrowser.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\0')) >= 0) { onMessage(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  return { write: (s) => toBrowser.write(`${s}\0`), close: () => { try { toBrowser.end(); } catch { /* gone */ } } };
}

/** The port: the browser writes it to DevToolsActivePort in its profile (also when it hands over to another process). */
async function portConnection(userDir, onMessage, fail, deadline) {
  const portFile = join(userDir, 'DevToolsActivePort');
  while (Date.now() < deadline && !existsSync(portFile)) await sleep(100);
  if (!existsSync(portFile)) throw new Error('The browser did not open its DevTools port.');
  let port = 0;
  for (let i = 0; i < 20 && !port; i++) { port = Number(readFileSync(portFile, 'utf8').split('\n')[0]); if (!port) await sleep(100); }
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  if (!/^ws:\/\/127\.0\.0\.1:\d+\//.test(webSocketDebuggerUrl)) throw new Error('Unexpected DevTools address.');
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('Could not connect to the browser.')); });
  ws.onmessage = (ev) => onMessage(String(ev.data));
  ws.onclose = () => fail(new Error('The browser closed the connection.'));
  return { write: (s) => ws.send(s), close: () => { try { ws.close(); } catch { /* gone */ } } };
}

async function printWith(browser, html, { tmpDir, footerTemplate, timeoutMs, transport }) {
  mkdirSync(tmpDir, { recursive: true });
  // Profiles left by an earlier print (a browser that held its files a little longer).
  for (const name of readdirSync(tmpDir)) if (name.startsWith('print-')) removeDir(join(tmpDir, name), 1);
  const userDir = mkdtempSync(join(tmpDir, 'print-'));
  const deadline = Date.now() + timeoutMs;
  const proc = spawn(browser, [
    ...FLAGS, transport === 'pipe' ? '--remote-debugging-pipe' : '--remote-debugging-port=0', `--user-data-dir=${userDir}`, 'about:blank',
  ], { stdio: transport === 'pipe' ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore', windowsHide: true });

  let nextId = 1;
  const pending = new Map();
  let failed = null;
  const fail = (err) => { failed ??= err; for (const { reject } of pending.values()) reject(err); pending.clear(); };
  const started = new Promise((resolve) => { proc.once('spawn', resolve); proc.once('error', resolve); });
  proc.on('error', (err) => fail(new Error(`The browser could not start (${err.code ?? err.message}).`)));
  const onMessage = (raw) => {
    const msg = JSON.parse(raw);
    const p = msg.id && pending.get(msg.id);
    if (p) { pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
  };

  let conn = null;
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Making the PDF took too long.')), timeoutMs); });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (failed) return reject(failed);
    const id = nextId++;
    pending.set(id, { resolve, reject });
    conn.write(JSON.stringify({ id, method, params, sessionId }));
  });
  const work = (async () => {
    await started;
    if (failed) throw failed;
    conn = transport === 'pipe' ? pipeConnection(proc, onMessage, fail) : await portConnection(userDir, onMessage, fail, deadline);
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    await call('Page.enable');
    const { frameTree } = await call('Page.getFrameTree');
    await call('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
    await call('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => true)', awaitPromise: true });
    const { data } = await call('Page.printToPDF', {
      printBackground: true, preferCSSPageSize: true, displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate,
    });
    return Buffer.from(data, 'base64');
  })();
  let ok = false;
  try {
    const pdf = await Promise.race([work, limit]);
    ok = true;
    return pdf;
  } finally {
    clearTimeout(timer);
    work.catch(() => {});
    try { if (conn && !failed) await Promise.race([send('Browser.close'), sleep(3000)]); } catch { /* already gone */ }
    conn?.close();
    if (proc.exitCode === null) await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(3000)]);
    try { proc.kill(); } catch { /* gone */ }
    // A browser can hand over to another process of its own (headless Edge does), which may start only after a
    // failure was noticed. After a failure, and after every port connection, wait a moment and stop the processes
    // started with this temporary profile (only those).
    if (!ok || transport === 'port') {
      await sleep(ok ? 500 : 2000);
      if (stopProcessesUsing(userDir)) await sleep(1000);
      // After a failure the hand-over can come later still (seen once in tests): look a second time.
      if (!ok) { await sleep(2000); if (stopProcessesUsing(userDir)) await sleep(1000); }
    }
    if (!removeDir(userDir, 5)) await sleep(1000);
    if (existsSync(userDir) && !removeDir(userDir, 1)) {
      stopProcessesUsing(userDir);
      await sleep(1000);
      removeDir(userDir, 5);
    }
  }
}

function removeDir(dir, tries) {
  for (let i = 0; i < tries; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return true; } catch { /* the browser may hold files briefly */ }
  }
  return !existsSync(dir);
}

/** Stops browser processes whose command line names this temporary profile folder (never the person's own browser). */
export function stopProcessesUsing(userDir) {
  const needle = userDir.replace(/'/g, "''");
  const script = `Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe' OR Name = 'chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${needle}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    return out.split(/\s+/).filter(Boolean).length;
  } catch {
    return 0;
  }
}
