// Makes a day's PDF report by hand.
//   node --disable-warning=ExperimentalWarning scripts/make-report.mjs [--day YYYY-MM-DD] [--data <folder>]
//   ... --sample   a made-up day (service/demo/sample-day.mjs) in activity-recorder/tmp/sample-report/, for a look or a demo
// Defaults: today, and %LOCALAPPDATA%\Activity Recorder (your own data). Prints where the PDF was saved.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../service/config.mjs';
import { makeReport } from '../service/report/make.mjs';
import { createStore, localDay } from '../service/store.mjs';
import { sampleDay } from '../service/demo/sample-day.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
let DATA = arg('--data') ?? dataDir();
let day = arg('--day') ?? localDay(Date.now());
if (process.argv.includes('--sample')) {
  DATA = join(root, 'tmp', 'sample-report');
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(DATA, { recursive: true });
  day = arg('--day') ?? localDay(Date.now() - 86400000);
  const store = createStore(join(DATA, 'data'));
  for (const r of sampleDay(day, { security: arg('--security') ?? 'good' })) store.append(r);
}
const t = Date.now();
const r = await makeReport({ dataDir: DATA, day });
console.log(`Saved ${r.pdf} (${r.summary.findings.length} findings, ${r.meta.complete ? 'complete day' : 'day so far'}, ${((Date.now() - t) / 1000).toFixed(1)} s)`);
