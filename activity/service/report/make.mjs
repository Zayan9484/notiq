// Makes the daily report: the day's records → summary (analysis/day.mjs) → HTML → PDF, saved in <data>\reports\ as
// NOTIQ-Report-<day>-<computer>.pdf (Activity-Recorder-… before NOTIQ; both are recognised) with the summary beside it (.json, which also says whether the day was
// complete when the report was made). A report made during the day is "day so far"; after midnight the final one
// replaces it. If the old PDF is open in a viewer (locked), the new one is saved beside it with the time added.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { summarizeDay } from '../analysis/day.mjs';
import { loadRules } from '../analysis/rules.mjs';
import { VERSION } from '../config.mjs';
import { readConsent } from '../state.mjs';
import { createStore, localDay } from '../store.mjs';
import { footerHtml, reportHtml } from './html.mjs';
import { printPdf } from './print.mjs';

const pad = (n) => String(n).padStart(2, '0');
// Report file names: NOTIQ-Report-… now; Activity-Recorder-… from the standalone app (moved into NOTIQ with its data).
const PREFIX = 'NOTIQ-Report';
const DAY_OF = /^(?:NOTIQ-Report|Activity-Recorder)-(\d{4}-\d{2}-\d{2})-/;
const safe = (s) => (String(s ?? '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'this-laptop');
export const reportsDir = (dataDir) => join(dataDir, 'reports');
export const dayEnd = (day) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d + 1).getTime(); };

/** The newest report's details for a day ({ madeAt, complete, version, pdf, json }), or null. */
export function reportInfo(dataDir, day) {
  const dir = reportsDir(dataDir);
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((n) => DAY_OF.exec(n)?.[1] === day && n.endsWith('.json'));
  let best = null;
  for (const f of files) {
    try {
      const { meta } = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (!best || meta.madeAt > best.madeAt) best = { ...meta, json: join(dir, f) };
    } catch { /* a damaged summary: treated as no report */ }
  }
  return best;
}

function replace(tmp, target, fallback) {
  try {
    renameSync(tmp, target);
    return target;
  } catch {
    renameSync(tmp, fallback);   // the old file is open (locked): keep it and save the new one beside it
    return fallback;
  }
}

export async function makeReport({ dataDir, day, now = Date.now(), print = printPdf, timeoutMs } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) throw new Error('A day like 2026-11-12 is needed.');
  const records = createStore(join(dataDir, 'data')).read(day);
  const summary = summarizeDay(records, { rules: loadRules(dataDir), day, countingFrom: readConsent(dataDir)?.acceptedAt ?? null });
  const meta = { day, madeAt: new Date(now).toISOString(), complete: now >= dayEnd(day), version: VERSION };
  const pdf = await print(reportHtml(summary, meta), { tmpDir: join(dataDir, 'tmp'), footerTemplate: footerHtml(summary), ...(timeoutMs ? { timeoutMs } : {}) });

  const dir = reportsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const base = `${PREFIX}-${day}-${safe(summary.device?.computer)}`;
  const stamp = (() => { const d = new Date(now); return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; })();
  writeFileSync(join(dir, `${base}.pdf.new`), pdf);
  const pdfPath = replace(join(dir, `${base}.pdf.new`), join(dir, `${base}.pdf`), join(dir, `${base}-${stamp}.pdf`));
  writeFileSync(join(dir, `${base}.json.new`), JSON.stringify({ meta: { ...meta, pdf: basename(pdfPath) }, summary }, null, 1));
  const jsonPath = replace(join(dir, `${base}.json.new`), join(dir, `${base}.json`), join(dir, `${base}-${stamp}.json`));
  return { pdf: pdfPath, json: jsonPath, summary, meta: { ...meta, pdf: basename(pdfPath) } };
}

/** Deletes reports of days older than `days` days. Returns the files removed. */
export function pruneReports(dataDir, days, now = Date.now()) {
  const dir = reportsDir(dataDir);
  if (!existsSync(dir)) return [];
  const cutoff = localDay(now - days * 86400000);
  const removed = [];
  for (const f of readdirSync(dir)) {
    const day = DAY_OF.exec(f)?.[1];
    if (day && day < cutoff) { rmSync(join(dir, f), { force: true }); removed.push(f); }
  }
  return removed;
}
