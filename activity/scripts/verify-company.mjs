// Checks company mode (NOTIQ 0.15.0, Stage 7 of docs/NOTIQ-PLAN.md) with made-up readings and a sample browser history
// only: the organisation's key files, the activity service sealing every record, restarts, what the PC refuses, and the
// company tool opening the records into NOTIQ's daily reports (printed headless). Output: activity/tmp/verify-company/.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { companyReports, makeKeyFiles, openRecords, POLICY_FILE, PRIVATE_FILE, PUBLIC_FILE } from '../company.mjs';
import { generateCompanyKeys, openPrivateKey, parsePublicKey } from '../crypto.mjs';
import { summarizeDay } from '../service/analysis/day.mjs';
import { loadRules } from '../service/analysis/rules.mjs';
import { printPdf, stopProcessesUsing } from '../service/report/print.mjs';
import { localDay } from '../service/store.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'verify-company');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
};
const PASS = 'a made-up test passphrase';

// ---- 1. The organisation's key files ----
const keys = join(tmp, 'keys');
const made = makeKeyFiles({ outDir: keys, passphrase: PASS });
const reg = readFileSync(join(keys, POLICY_FILE), 'utf16le');
const pubB64 = readFileSync(join(keys, PUBLIC_FILE), 'utf8').trim();
const pem = readFileSync(join(keys, PRIVATE_FILE), 'utf8');
check('key files: a passphrase-protected private key, the public key, and a registry file setting company mode and the key',
  /BEGIN ENCRYPTED PRIVATE KEY/.test(pem) && parsePublicKey(pubB64)?.keyId === made.keyId && /\[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\NOTIQ\]/.test(reg)
  && reg.includes('"Mode"="company"') && reg.includes(`"PublicKey"="${pubB64}"`) && !reg.includes('PRIVATE'), reg.slice(0, 200));
let refused = '';
try { makeKeyFiles({ outDir: keys, passphrase: PASS }); } catch (err) { refused = err.message; }
check('a key is never overwritten (the folder already has one)', /already exists/.test(refused) && readFileSync(join(keys, PRIVATE_FILE), 'utf8') === pem, refused);
let short = '';
try { generateCompanyKeys('too short'); } catch (err) { short = err.message; }
check('a passphrase shorter than 12 characters is refused', /at least 12/.test(short));
let wrong = '';
try { openPrivateKey(pem, 'not the passphrase'); } catch (err) { wrong = err.message; }
check('the private key does not open with a wrong passphrase', /wrong passphrase/.test(wrong));
check('anything that is not an RSA public key is refused as the organisation key', [null, '', 'abc', 'not base64 at all!', Buffer.alloc(300).toString('base64')].every((x) => parsePublicKey(x) === null));

// ---- 2. The service in company mode ----
const ct = (ms) => (BigInt(Math.floor(ms)) + 11644473600000n) * 1000n;
const chrome = join(tmp, 'browsers', 'Chrome', 'User Data', 'Default', 'History');
function visit(url, ms, tr = 1) {
  mkdirSync(dirname(chrome), { recursive: true });
  const db = new DatabaseSync(chrome);
  db.exec(`CREATE TABLE IF NOT EXISTS urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL);
    CREATE TABLE IF NOT EXISTS visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL, originator_cache_guid TEXT DEFAULT '' NOT NULL);
    CREATE TABLE IF NOT EXISTS visit_source(id INTEGER PRIMARY KEY, source INTEGER NOT NULL);`);
  const u = db.prepare('INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)').run(url, 'A secret page title', ct(ms));
  db.prepare('INSERT INTO visits(url, visit_time, transition) VALUES (?, ?, ?)').run(u.lastInsertRowid, ct(ms), tr);
  db.close();
}
const T0 = Date.now() - 600000;
visit('https://portal.example-company.test/tickets/77?user=someone', T0 + 60000);
visit('https://www.w3schools.com/js/', T0 + 120000, 0);
async function runService({ data, key, lines, waitMs = 2500 }) {
  mkdirSync(data, { recursive: true });
  if (!existsSync(join(data, 'consent.json'))) writeFileSync(join(data, 'consent.json'), JSON.stringify({ acceptedAt: new Date(T0).toISOString(), noticeVersion: 2, basis: 'organisation policy' }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'service', 'main.mjs')], {
    env: { ...process.env, NOTIQ_ACTIVITY_DATA: data, NOTIQ_ACTIVITY_BROWSER_ROOTS: JSON.stringify([{ browser: 'chrome', dir: join(tmp, 'browsers', 'Chrome', 'User Data') }]),
      NOTIQ_ACTIVITY_CONFIG: JSON.stringify({ historyFirstAfterSec: 0, historyEverySec: 0.3, statusEverySec: 0.3, reportFirstAfterSec: 0, reportCheckEverySec: 0.3, reportAt: '00:00' }),
      ...(key !== undefined ? { NOTIQ_ACTIVITY_COMPANY_KEY: key } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((res) => child.on('exit', (code) => res(code)));
  for (const l of lines) child.stdin.write(`${JSON.stringify(l)}\n`);
  await Promise.race([exited, new Promise((r) => setTimeout(r, waitMs))]);
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 15000);
  const code = await exited;
  clearTimeout(timer);
  return { code, out };
}
const now = Date.now();
const A = { exe: 'Editor.exe', path: 'C:\\Program Files\\Editor\\Editor.exe', product: 'Editor Pro', company: 'Editor Ltd', signer: 'Editor Ltd', signed: 'valid' };
const lines = [
  { type: 'hello', t: now, computer: 'TEST-PC', user: 'tester', os: 'Windows 11 Pro' },
  { type: 'procs', t: now, list: [{ ...A, count: 1 }] },
  ...[0, 2, 4, 6].map((i) => ({ type: 'fg', t: now + i * 1000, idle: 0, ...A })),
  { type: 'fg', t: now + 8000, none: true },
  { type: 'summary', id: 1 }, { type: 'report', id: 2 }, { type: 'reports', id: 3 },
];
const company = join(tmp, 'company');
const run1 = await runService({ data: company, key: pubB64, lines });
const files = existsSync(join(company, 'data')) ? readdirSync(join(company, 'data')) : [];
const everything = (dir) => readdirSync(dir, { recursive: true }).filter((f) => !f.endsWith('consent.json')).map((f) => join(dir, f)).filter((p) => statSync(p).isFile());
const onDisk = everything(company).map((p) => { try { return readFileSync(p, 'latin1'); } catch { return ''; } }).join('\n');
check('company mode: records go only into sealed day files (data\\<day>.jsonl.enc)', run1.code === 0 && files.length === 1 && files[0] === `${localDay(now)}.jsonl.enc`, `${run1.code} ${files.join()}`);
check('company mode: nothing readable on disk: no computer, user, program, publisher, website, path or page title',
  onDisk.length > 500 && !/TEST-PC|tester|Editor|example-company|w3schools|tickets|someone|secret page/i.test(onDisk), (onDisk.match(/TEST-PC|tester|Editor|example-company|w3schools/i) ?? [])[0]);
const answers = run1.out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
check('company mode: the PC refuses summaries, reports and the report list; no report is made, also at the daily time',
  answers.find((m) => m.type === 'summary')?.summary === null && /sealed for your organisation/.test(answers.find((m) => m.type === 'summary')?.message)
  && answers.find((m) => m.type === 'report')?.ok === false && answers.find((m) => m.type === 'reports')?.list?.length === 0 && !existsSync(join(company, 'reports')),
  JSON.stringify(answers.filter((m) => m.type !== 'status')));
check('company mode: the service log names the key, never activity', /sealing for key [0-9a-f]{16}/.test(readFileSync(join(company, 'logs', 'service.log'), 'utf8')) && !/Editor|TEST-PC|w3schools/.test(readFileSync(join(company, 'logs', 'service.log'), 'utf8')));

// A restart: a new segment, with its own key.
visit('https://www.ilovepdf.com/merge', Date.now() - 1000, 0);
const run2 = await runService({ data: company, key: pubB64, lines: [{ type: 'hello', t: Date.now(), computer: 'TEST-PC', user: 'tester', os: 'Windows 11 Pro' }, ...[0, 2].map((i) => ({ type: 'fg', t: Date.now() + i * 1000, idle: 0, ...A }))] });
const opened = openRecords({ recordsDir: company, keyPem: pem, passphrase: PASS });
const day = opened.days.find((d) => d.day === localDay(now));
check('a restart starts a new segment with its own key; the private key opens both, nothing damaged or missing',
  run2.code === 0 && day?.segments === 2 && day.damaged === 0 && day.missing === 0 && day.otherKey === 0 && day.records.filter((r) => r.k === 'service' && r.event === 'start').length === 2, JSON.stringify({ ...day, records: day?.records.length }));
check('opened: the device, programs and websites are all there (portal, W3Schools, iLovePDF)',
  day.records.some((r) => r.k === 'device' && r.computer === 'TEST-PC') && day.records.some((r) => r.k === 'app' && r.exe === 'Editor.exe')
  && ['portal.example-company.test', 'www.w3schools.com', 'www.ilovepdf.com'].every((d) => day.records.some((r) => r.k === 'web' && r.domain === d)));

// The same readings without company mode, for comparison.
const plain = join(tmp, 'personal');
await runService({ data: plain, lines: lines.filter((l) => !['summary', 'report', 'reports'].includes(l.type)), waitMs: 1500 });
const bad = await runService({ data: join(tmp, 'bad-key'), key: 'bm90IGEga2V5', lines });
check('an unusable organisation key: nothing is collected, exit code 4', bad.code === 4 && !existsSync(join(tmp, 'bad-key', 'data')), `exit ${bad.code}`);

// ---- 3. The company tool: daily reports from a copied folder ----
const copy = join(tmp, 'copied-records');
mkdirSync(join(copy, 'data'), { recursive: true });
for (const f of readdirSync(join(company, 'data'))) writeFileSync(join(copy, 'data', f), readFileSync(join(company, 'data', f)));
writeFileSync(join(copy, 'consent.json'), readFileSync(join(company, 'consent.json')));
const out = join(tmp, 'reports');
const t = Date.now();
const r = await companyReports({ recordsDir: copy, keyPem: pem, passphrase: PASS, outDir: out, print: printPdf });
const pdf = r.reports[0] ? readFileSync(r.reports[0].pdf) : Buffer.alloc(0);
check(`the tool makes NOTIQ's daily report from the copied records (${((Date.now() - t) / 1000).toFixed(1)} s)`,
  r.reports.length === 1 && /NOTIQ-Report-\d{4}-\d{2}-\d{2}-TEST-PC\.pdf$/.test(r.reports[0].pdf) && pdf.subarray(0, 5).toString() === '%PDF-' && r.keyId === made.keyId, JSON.stringify(r));
const rules = loadRules(null);
const sealedFigures = summarizeDay(day.records, { rules, day: day.day });
const plainFigures = summarizeDay(readFileSync(join(plain, 'data', `${localDay(now)}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), { rules, day: day.day });
check('the figures from sealed records match the same readings recorded unsealed (programs, active time, the first run\'s websites)',
  sealedFigures.apps.find((a) => a.exe === 'Editor.exe')?.activeSec >= plainFigures.apps.find((a) => a.exe === 'Editor.exe')?.activeSec
  && ['example-company.test', 'w3schools.com'].every((s) => sealedFigures.websites.some((w) => w.site === s) && plainFigures.websites.some((w) => w.site === s)),
  JSON.stringify({ sealed: sealedFigures.totals, plain: plainFigures.totals }));

// Tampering: a deleted record, a changed record, and records of another organisation's key.
const tampered = join(tmp, 'tampered');
mkdirSync(join(tampered, 'data'), { recursive: true });
const dayFile = readdirSync(join(copy, 'data'))[0];
const ls = readFileSync(join(copy, 'data', dayFile), 'utf8').split('\n').filter(Boolean);
const recIdx = ls.map((l, i) => (JSON.parse(l).s ? i : -1)).filter((i) => i >= 0);
ls.splice(recIdx[3], 1);                                                 // a record deleted
const changed = JSON.parse(ls[recIdx[1]]);
changed.d = `${changed.d.slice(0, -6)}AAAAAA`;
ls[recIdx[1]] = JSON.stringify(changed);                                 // a record changed
writeFileSync(join(tampered, 'data', dayFile), `${ls.join('\n')}\n`);
const rt = await companyReports({ recordsDir: tampered, keyPem: pem, passphrase: PASS, outDir: join(tmp, 'tampered-reports'), print: printPdf });
check('a deleted record shows as missing and a changed one as damaged; the report says so', rt.reports[0]?.missing === 1 && rt.reports[0]?.damaged === 1, JSON.stringify(rt.reports[0]));
const other = generateCompanyKeys('another made-up passphrase');
let otherOpen = null;
try { otherOpen = openRecords({ recordsDir: copy, keyPem: other.privateKeyPem, passphrase: 'another made-up passphrase' }); } catch { /* fine */ }
check('another organisation\'s private key opens nothing', otherOpen?.days[0]?.records.length === 0 && otherOpen.days[0].otherKey > 0);
let wrongPass = '';
try { await companyReports({ recordsDir: copy, keyPem: pem, passphrase: 'wrong passphrase here', outDir: join(tmp, 'x'), print: printPdf }); } catch (err) { wrongPass = err.message; }
check('a wrong passphrase makes no report', /wrong passphrase/.test(wrongPass) && !existsSync(join(tmp, 'x')));
let empty = '';
try { await companyReports({ recordsDir: keys, keyPem: pem, passphrase: PASS, outDir: join(tmp, 'y'), print: printPdf }); } catch (err) { empty = err.message; }
check('a folder without sealed records is said plainly', /No sealed NOTIQ records/.test(empty), empty);

await new Promise((res) => setTimeout(res, 1000));
check('no browser started by these tests is still running', stopProcessesUsing(tmp) === 0);
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} company-mode checks passed (made-up readings and history; printed headless).`);
process.exit(failed ? 1 : 0);
