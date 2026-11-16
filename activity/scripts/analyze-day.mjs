// Prints one day's figures as plain text (or JSON with --json). It only reads the data folder.
//   node --disable-warning=ExperimentalWarning scripts/analyze-day.mjs [--day YYYY-MM-DD] [--data <folder>] [--json]
// Defaults: today, and %LOCALAPPDATA%\NOTIQ\activity (the real data: run it yourself to see your own day).
import { join } from 'node:path';
import { loadRules } from '../service/analysis/rules.mjs';
import { summarizeDay } from '../service/analysis/day.mjs';
import { dataDir } from '../service/config.mjs';
import { readConsent } from '../service/state.mjs';
import { createStore, localDay } from '../service/store.mjs';

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const DATA = arg('--data') ?? dataDir();
const day = arg('--day') ?? localDay(Date.now());
if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { console.error('--day must look like 2026-11-12'); process.exit(2); }

const store = createStore(join(DATA, 'data'));
const records = store.read(day);
const summary = summarizeDay(records, { rules: loadRules(DATA), day, countingFrom: readConsent(DATA)?.acceptedAt ?? null });
if (process.argv.includes('--json')) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }

const hm = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
const dur = (sec) => { const m = Math.round(sec / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
const out = [];
const p = (s = '') => out.push(s);
p(`NOTIQ activity · ${day}`);
if (!records.length) { p(`No records for this day in ${join(DATA, 'data')}.`); console.log(out.join('\n')); process.exit(0); }
const d = summary.device;
if (d) p(`Device: ${d.computer} · ${d.user} · ${d.os} · version ${d.version}`);
const c = summary.coverage;
p(`Recorded: ${c.periods.map((x) => `${hm(x.from).slice(0, 5)}–${hm(x.to).slice(0, 5)}`).join(', ')} (${dur(c.recordedSec)}); locked ${c.locks}×, asleep ${c.sleeps}×`);
const t = summary.totals;
p(`Active ${dur(t.activeSec)}${t.firstActive ? ` (${hm(t.firstActive).slice(0, 5)}–${hm(t.lastActive).slice(0, 5)})` : ''} · idle ${dur(t.idleSec)} · ${t.programsInFront} programs in front · ${t.programsRunning} running · ${t.sites} sites, ${t.visits} visits (${t.typedVisits} typed)`);
p();
p('Programs in front (time active):');
for (const a of summary.apps.slice(0, 12)) p(`  ${dur(a.activeSec).padStart(10)}  ${a.name}  [${a.category}]`);
p();
p('Websites by category (visits):');
for (const w of summary.webCategories) p(`  ${String(w.amount).padStart(5)}  ${w.category}`);
p();
p('Top sites (visits):');
for (const s of summary.websites.slice(0, 15)) p(`  ${String(s.visits).padStart(5)}  ${s.site}  [${s.category}]`);
p();
if (summary.rules.problems.length) { for (const pr of summary.rules.problems) p(`Rule file problem: ${pr}`); p(); }
console.log(out.join('\n'));
