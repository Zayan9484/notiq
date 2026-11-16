// Minimal Chrome DevTools Protocol driver using only Node built-ins.
// Used to record the demo video, render the Mermaid diagram, print PDFs and run UI checks.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

export function findChrome() {
  const found = CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('Chrome/Edge not found. Set CHROME_PATH.');
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Unpacked extensions are loaded with the CDP Extensions.loadUnpacked command, which branded Chrome only
// allows over --remote-debugging-pipe (the --load-extension flag is no longer honoured).
// extensionsLater: start without extensions but able to load one later (loadExtension), e.g. after pages are open.
export async function launchChrome({ extraArgs = [], extensions = [], extensionsLater = false } = {}) {
  const userDir = mkdtempSync(join(tmpdir(), 'tna-chrome-'));
  const usePipe = extensions.length > 0 || extensionsLater;
  const proc = spawn(findChrome(), [
    '--headless=new',
    usePipe ? '--remote-debugging-pipe' : '--remote-debugging-port=0',
    ...(usePipe ? ['--enable-unsafe-extension-debugging'] : ['--disable-extensions']),
    `--user-data-dir=${userDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
    // Containers often run as root, where Chrome needs --no-sandbox (Word/PDF export on a hosted backend).
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    ...extraArgs,
    'about:blank',
  ], { stdio: usePipe ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore' });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  const onMessage = (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else {
      for (const l of listeners) l(msg);
    }
  };

  let write, closeTransport;
  if (usePipe) {
    const [, , , toChrome, fromChrome] = proc.stdio;
    let buf = '';
    fromChrome.setEncoding('utf8');
    fromChrome.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\0')) >= 0) { onMessage(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    write = (s) => toChrome.write(s + '\0');
    closeTransport = () => toChrome.end();
  } else {
    const portFile = join(userDir, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    if (!existsSync(portFile)) throw new Error('Chrome did not start');
    const [port] = readFileSync(portFile, 'utf8').split('\n');
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = (ev) => onMessage(ev.data);
    write = (s) => ws.send(s);
    closeTransport = () => ws.close();
  }

  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    write(JSON.stringify({ id, method, params, sessionId }));
  });

  const extensionIds = [];
  for (const path of extensions) extensionIds.push((await send('Extensions.loadUnpacked', { path })).id);

  // newWindow: true keeps the page visible next to others (a background tab gets its timers throttled).
  async function newPage({ width = 1280, height = 800, url = 'about:blank', newWindow = false } = {}) {
    const { targetId } = await send('Target.createTarget', { url, ...(newWindow ? { newWindow: true, width, height } : {}) });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    await call('Page.enable');
    await call('Runtime.enable');
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const consoleLines = [];
    const contexts = new Map();    // execution contexts of this page: the page's own and extensions' content scripts
    listeners.add((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.executionContextCreated') contexts.set(m.params.context.id, m.params.context);
      if (m.method === 'Runtime.executionContextDestroyed') contexts.delete(m.params.executionContextId);
      if (m.method === 'Runtime.executionContextsCleared') contexts.clear();
      if (m.method === 'Runtime.consoleAPICalled') consoleLines.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
      if (m.method === 'Runtime.exceptionThrown') consoleLines.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text));
      // Only reported after Log.enable / Audits.enable (deprecation warnings arrive this way).
      if (m.method === 'Log.entryAdded') consoleLines.push(`LOG ${m.params.entry.source} ${m.params.entry.level}: ${m.params.entry.text}`);
      if (m.method === 'Audits.issueAdded') consoleLines.push(`ISSUE ${m.params.issue.code} ${JSON.stringify(m.params.issue.details)}`);
    });
    return {
      call,
      consoleLines,
      // timeoutMs: give up instead of waiting forever (Chrome silently refuses some URLs, e.g. data: URLs over 2 MB).
      async goto(url, { timeoutMs = 0 } = {}) {
        let l;
        const loaded = new Promise((res) => {
          l = (m) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') { listeners.delete(l); res(); } };
          listeners.add(l);
        });
        const { errorText } = await call('Page.navigate', { url });
        if (errorText) { listeners.delete(l); throw new Error(`Could not open the page: ${errorText}`); }
        if (!timeoutMs) return loaded;
        let timer;
        try {
          await Promise.race([loaded, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('The page took too long to load.')), timeoutMs); })]);
        } finally { clearTimeout(timer); listeners.delete(l); }
      },
      /** Replaces the page's HTML without a URL, so its size is not limited (unlike a data: URL). */
      async setContent(html) {
        const { frameTree } = await call('Page.getFrameTree');
        await call('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
      },
      async eval(expression) {
        const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      },
      /** Ids of an extension's content-script worlds in this page, oldest first. */
      extensionContexts: (extensionId) => [...contexts.values()]
        .filter((c) => c.origin === `chrome-extension://${extensionId}` && c.auxData?.type === 'isolated').map((c) => c.id),
      /** Evaluates in one execution context (null if it is gone or throws). */
      async evalInContext(contextId, expression) {
        const r = await call('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true }).catch(() => null);
        return r && !r.exceptionDetails ? r.result.value : null;
      },
      /** Evaluates in an extension's newest content-script world in this page (null if it has none here). */
      async evalInExtension(extensionId, expression) {
        const id = this.extensionContexts(extensionId).at(-1);
        return id === undefined ? null : this.evalInContext(id, expression);
      },
      async waitFor(expression, timeoutMs = 15000) {
        const end = Date.now() + timeoutMs;
        let lastError = null;
        while (Date.now() < end) {
          try {
            if (await this.eval(`!!(${expression})`)) return;
          } catch (err) {
            lastError = err; // the page may still be loading
          }
          await sleep(100);
        }
        throw new Error(`Timed out waiting for: ${expression}${lastError ? ` (last error: ${lastError.message})` : ''}`);
      },
      async screenshot(clip) {
        const { data } = await call('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}), captureBeyondViewport: !!clip });
        return Buffer.from(data, 'base64');
      },
      async pdf(opts = {}) {
        const { data } = await call('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, ...opts });
        return Buffer.from(data, 'base64');
      },
      close: () => send('Target.closeTarget', { targetId }),
    };
  }

  async function close() {
    try { await Promise.race([send('Browser.close'), sleep(3000)]); } catch { /* already gone */ }
    closeTransport();
    await new Promise((r) => proc.once('exit', r).once('error', r) && setTimeout(r, 3000));
    try { rmSync(userDir, { recursive: true, force: true }); } catch { /* Chrome may hold files briefly */ }
  }

  const loadExtension = async (path) => {
    const { id } = await send('Extensions.loadUnpacked', { path });
    extensionIds.push(id);
    return id;
  };

  return { newPage, close, send, extensionIds, loadExtension };
}
