// Small files in the data folder: consent.json (written by ActivityRecorder.exe when the person turns recording on),
// state.json (where the history reading got to) and the service log (problems only, never activity).
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The consent record, or null: without it nothing is collected. */
export function readConsent(dataDir) {
  try {
    const c = JSON.parse(readFileSync(join(dataDir, 'consent.json'), 'utf8').replace(/^﻿/, ''));
    return Number.isFinite(Date.parse(c.acceptedAt)) ? c : null;
  } catch {
    return null;
  }
}

export function loadState(file) {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}

/** Written to a new file and renamed, so a power loss never leaves half a file. */
export function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.new`, JSON.stringify(state, null, 2));
  renameSync(`${file}.new`, file);
}

/** The service log: problems and counts only. It never contains app names, domains or other activity. */
export function createLog(file) {
  mkdirSync(dirname(file), { recursive: true });
  return (kind, message) => {
    try {
      if (existsSync(file) && statSync(file).size > 1_000_000) {
        rmSync(`${file}.1`, { force: true });
        renameSync(file, `${file}.1`);
      }
      appendFileSync(file, `${new Date().toISOString()} [${kind}] ${String(message).replace(/\s+/g, ' ').trim().slice(0, 500)}\n`);
    } catch { /* logging never stops the service */ }
  };
}
