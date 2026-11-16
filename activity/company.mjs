// NOTIQ's company tool (0.15.0): what an organisation runs on its own PC, never on employees' PCs.
//   makeKeyFiles({ outDir, passphrase })  a new key pair: the private key (passphrase-protected), the public key, and a
//                                         registry file that sets company mode and the public key on company PCs
//   openRecords({ recordsDir, keyPem, passphrase })        the sealed day files of a copied records folder, opened
//   companyReports({ recordsDir, keyPem, passphrase, outDir, print, days, now })   NOTIQ's daily PDFs from them
// Used by NOTIQ.exe --company-keygen / --company-report / --company-tool (desktop/main.mjs); print is Electron's
// printToPDF there, and headless Chrome or Edge (service/report/print.mjs) when run by Node in tests.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { generateCompanyKeys, openPrivateKey, openSealed } from './crypto.mjs';
import { summarizeDay } from './service/analysis/day.mjs';
import { loadRules } from './service/analysis/rules.mjs';
import { VERSION } from './service/config.mjs';
import { footerHtml, reportHtml } from './service/report/html.mjs';
import { localDay } from './service/store.mjs';

export const PRIVATE_FILE = 'notiq-company-private-key.pem';
export const PUBLIC_FILE = 'notiq-company-public-key.txt';
export const POLICY_FILE = 'NOTIQ-company-policy.reg';
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl\.enc$/;

/** Writes a new key pair into outDir (which must not already hold one). Returns { keyId, files }. */
export function makeKeyFiles({ outDir, passphrase }) {
  mkdirSync(outDir, { recursive: true });
  if (existsSync(join(outDir, PRIVATE_FILE))) throw new Error(`${join(outDir, PRIVATE_FILE)} already exists: choose an empty folder (a key is never overwritten).`);
  const k = generateCompanyKeys(passphrase);
  writeFileSync(join(outDir, PRIVATE_FILE), k.privateKeyPem, { flag: 'wx' });
  writeFileSync(join(outDir, PUBLIC_FILE), `${k.publicKey}\r\n`);
  // A .reg file for IT (Group Policy, Intune or by hand, as administrator): company mode and the public key.
  writeFileSync(join(outDir, POLICY_FILE), `﻿Windows Registry Editor Version 5.00\r\n\r\n; NOTIQ company mode. Key id ${k.keyId}. The private key stays with the organisation.\r\n[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\NOTIQ]\r\n"Mode"="company"\r\n"PublicKey"="${k.publicKey}"\r\n`, 'utf16le');
  return { keyId: k.keyId, files: [PRIVATE_FILE, PUBLIC_FILE, POLICY_FILE].map((f) => join(outDir, f)) };
}

/** The folder holding the sealed day files: the records folder itself, or its data\ (activity\company\data). */
function dayFolder(recordsDir) {
  if (!existsSync(recordsDir) || !statSync(recordsDir).isDirectory()) throw new Error(`${recordsDir} is not a folder.`);
  for (const d of [recordsDir, join(recordsDir, 'data'), join(recordsDir, 'company', 'data')]) {
    if (existsSync(d) && readdirSync(d).some((f) => DAY_FILE.test(f))) return d;
  }
  throw new Error(`No sealed NOTIQ records (data\\<day>.jsonl.enc) in ${recordsDir}.`);
}

/** Opens every sealed day file in a copied records folder. Returns { keyId, days: [{ day, records, damaged, missing, otherKey, segments }] }. */
export function openRecords({ recordsDir, keyPem, passphrase }) {
  const priv = openPrivateKey(keyPem, passphrase);
  const dir = dayFolder(recordsDir);
  const days = readdirSync(dir).map((f) => DAY_FILE.exec(f)?.[1]).filter(Boolean).sort()
    .map((day) => ({ day, ...openSealed(readFileSync(join(dir, `${day}.jsonl.enc`), 'utf8'), priv) }));
  return { keyId: priv.keyId, folder: dir, days };
}

const safe = (s) => (String(s ?? '').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'PC');

/** NOTIQ's daily report for each day (or the days asked for), saved in outDir. Returns the reports made and any problems. */
export async function companyReports({ recordsDir, keyPem, passphrase, outDir, print, days = null, now = Date.now() }) {
  const opened = openRecords({ recordsDir, keyPem, passphrase });
  mkdirSync(outDir, { recursive: true });
  let consent = null;
  for (const f of [join(recordsDir, 'consent.json'), join(opened.folder, '..', 'consent.json')]) {
    try { consent = JSON.parse(readFileSync(f, 'utf8')); break; } catch { /* not copied */ }
  }
  const rulesDir = existsSync(join(opened.folder, '..', 'rules')) ? join(opened.folder, '..') : null;
  const rules = loadRules(rulesDir);
  const made = [];
  for (const d of opened.days) {
    if (days && !days.includes(d.day)) continue;
    const summary = summarizeDay(d.records, { rules, day: d.day, countingFrom: consent?.acceptedAt ?? null });
    const meta = { day: d.day, madeAt: new Date(now).toISOString(), complete: d.day < localDay(now), version: VERSION,
      integrity: { missing: d.missing, damaged: d.damaged, otherKey: d.otherKey } };
    const pdf = await print(reportHtml(summary, meta), { footerTemplate: footerHtml(summary), tmpDir: join(outDir, '.tmp') });
    const name = `NOTIQ-Report-${d.day}-${safe(summary.device?.computer)}.pdf`;
    writeFileSync(join(outDir, name), pdf);
    made.push({ day: d.day, pdf: join(outDir, name), records: d.records.length, missing: d.missing, damaged: d.damaged, otherKey: d.otherKey,
      computer: summary.device?.computer ?? null, activeSec: summary.totals.activeSec, sites: summary.totals.sites });
  }
  return { keyId: opened.keyId, folder: opened.folder, reports: made, name: basename(outDir) };
}
