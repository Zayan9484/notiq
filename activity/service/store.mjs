// The day files: data\YYYY-MM-DD.jsonl, one JSON record per line, appended as things happen. A record goes into the
// file of its own local calendar day (records carry UTC times). Old day files are deleted after the retention period.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const pad = (n) => String(n).padStart(2, '0');

/** The local calendar day of a time, as YYYY-MM-DD. */
export function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The next local midnight after a time. */
export function nextMidnight(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

export const recordTime = (rec) => Date.parse(rec.t ?? rec.from);

/**
 * Company mode (0.15.0): the same day files, sealed to the organisation's public key (activity/crypto.mjs):
 * data\YYYY-MM-DD.jsonl.enc. Records can be added and old days deleted, but not read back on this PC.
 */
export function createSealedStore(dir, sealer) {
  mkdirSync(dir, { recursive: true });
  const file = (day) => join(dir, `${day}.jsonl.enc`);
  const started = new Set();   // day files this run has written its segment header to
  const DAY = /^(\d{4}-\d{2}-\d{2})\.jsonl\.enc$/;
  return {
    dir,
    file,
    sealed: true,
    append(rec) {
      const ms = recordTime(rec);
      const day = localDay(Number.isFinite(ms) ? ms : Date.now());
      const lines = started.has(day) ? '' : `${sealer.header()}\n`;
      started.add(day);
      appendFileSync(file(day), `${lines}${sealer.seal(rec)}\n`);
    },
    read() { throw new Error('On this device, activity records are sealed for your organisation.'); },
    days: () => readdirSync(dir).map((f) => DAY.exec(f)?.[1]).filter(Boolean).sort(),
    prune(days, now = Date.now()) {
      const cutoff = localDay(now - days * 86400000);
      const removed = [];
      for (const f of readdirSync(dir)) {
        const day = DAY.exec(f)?.[1];
        if (day && day < cutoff) { rmSync(join(dir, f), { force: true }); removed.push(day); }
      }
      return removed;
    },
  };
}

export function createStore(dir) {
  mkdirSync(dir, { recursive: true });
  const file = (day) => join(dir, `${day}.jsonl`);
  return {
    dir,
    file,
    append(rec) {
      const ms = recordTime(rec);
      appendFileSync(file(localDay(Number.isFinite(ms) ? ms : Date.now())), `${JSON.stringify(rec)}\n`);
    },
    /** The records of one day; a damaged line (for example cut off by a power loss) is skipped. */
    read(day) {
      if (!existsSync(file(day))) return [];
      const out = [];
      for (const line of readFileSync(file(day), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* damaged line */ }
      }
      return out;
    },
    days: () => readdirSync(dir).map((f) => /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1]).filter(Boolean).sort(),
    /** Deletes day files older than `days` days. Returns the days removed. */
    prune(days, now = Date.now()) {
      const cutoff = localDay(now - days * 86400000);
      const removed = [];
      for (const f of readdirSync(dir)) {
        const day = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1];
        if (day && day < cutoff) { rmSync(join(dir, f), { force: true }); removed.push(day); }
      }
      return removed;
    },
  };
}
