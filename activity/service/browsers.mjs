// Websites visited in Chrome and Edge, read from the browsers' own history (the "History" SQLite file in each
// profile), with Node's built-in SQLite. Only the site's domain, the time, the browser and profile, and how the visit
// started (typed, link, ...) are kept. Full addresses, page titles and search terms are never stored.
//
// How: the History file (and its journal) is copied to the data folder's tmp\ and the copy is read, so the browser
// is never disturbed; the copy is deleted straight away. Only visits after the last one read (and never before the
// person turned recording on) are taken. A profile whose files have not changed is skipped.
// Left out: pages inside other pages (adverts, embedded players), visits synced from other devices, visits added by
// extensions or imported, and anything that is not http or https (settings pages, local files).
// Private (InPrivate/Incognito) windows are not recorded by the browsers, so they are not seen here either.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const EPOCH_1601_MS = 11644473600000;   // Chrome counts microseconds from 1601-01-01 UTC
const LIMIT = 50000;
const SIDE_FILES = ['-journal', '-wal'];
// The core page transition (the low byte). 3 and 4 are pages inside other pages.
const HOW = { 0: 'link', 1: 'typed', 2: 'bookmark', 5: 'suggestion', 6: 'start page', 7: 'form', 8: 'reload', 9: 'search', 10: 'search' };
const SUBFRAME = new Set([3, 4]);
const REDIRECT = 0xC0000000;            // client or server redirect

/** Every browser profile with a History file. */
export function findProfiles(roots) {
  const out = [];
  for (const { browser, dir } of roots) {
    let names;
    try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { continue; }
    for (const profile of names) {
      if (profile === 'System Profile') continue;
      const file = join(dir, profile, 'History');
      if (existsSync(file)) out.push({ browser, profile, file, key: `${browser}|${profile}` });
    }
  }
  return out;
}

/** The host name of an http(s) address, or null. */
export function domainOf(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.hostname.toLowerCase().replace(/\.$/, '') || null;
}

/** Reads visits newer than lastId and sinceMs from a History file (a copy). */
export function readVisits(dbFile, { lastId = 0, sinceMs = 0 } = {}) {
  const db = new DatabaseSync(dbFile);
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(visits)').all().map((c) => c.name));
    const hasSource = !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'visit_source'").get();
    const hasOrigin = cols.has('originator_cache_guid');
    const maxId = Number(db.prepare('SELECT MAX(id) AS m FROM visits').get()?.m ?? 0);
    // The history was cleared or recreated: ids start again, so only the time limit applies.
    const reset = maxId < lastId;
    const fromId = reset ? 0 : lastId;
    // Times are read in milliseconds: microseconds since 1601 are beyond JavaScript's exact integers.
    const rows = db.prepare(`
      SELECT v.id AS id, CAST(v.visit_time / 1000 AS INTEGER) AS ms1601, v.transition AS tr, u.url AS url,
             ${hasSource ? 'vs.source' : 'NULL'} AS src, ${hasOrigin ? 'v.originator_cache_guid' : "''"} AS origin
        FROM visits v JOIN urls u ON u.id = v.url
        ${hasSource ? 'LEFT JOIN visit_source vs ON vs.id = v.id' : ''}
       WHERE v.id > ? AND v.visit_time > ?
       ORDER BY v.id LIMIT ${LIMIT}`).all(fromId, BigInt(Math.floor(sinceMs) + EPOCH_1601_MS) * 1000n);
    return { rows, maxId, reset, complete: rows.length < LIMIT };
  } finally {
    db.close();
  }
}

/** One history row as a visit record, or null when it is left out. */
export function toVisit(row) {
  if (row.origin) return null;                                   // synced from another device
  if (row.src !== null && row.src !== undefined && Number(row.src) !== 1) return null;   // synced, extension, imported
  const tr = Number(row.tr) >>> 0;
  const core = tr & 0xff;
  if (SUBFRAME.has(core)) return null;
  const domain = domainOf(row.url);
  if (!domain) return null;
  const v = { t: new Date(Number(row.ms1601) - EPOCH_1601_MS).toISOString(), domain, how: HOW[core] ?? 'other' };
  if ((tr & REDIRECT) !== 0) v.redirect = true;
  return v;
}

/**
 * state.history[key] = { lastId, lastMs, mtime } per browser profile; the caller saves `state`.
 * sinceMs: nothing from before this time is read (when the person turned recording on).
 */
export function createBrowserReader({ roots, state, tmpDir, sinceMs, emit, log = () => {} }) {
  state.history ??= {};

  function readProfile(p) {
    const st = (state.history[p.key] ??= { lastId: 0, lastMs: sinceMs });
    const files = [p.file, ...SIDE_FILES.map((s) => p.file + s)];
    const mtime = Math.max(...files.map((f) => { try { return statSync(f).mtimeMs; } catch { return 0; } }));
    if (st.mtime === mtime) return 0;
    mkdirSync(tmpDir, { recursive: true });
    const copy = join(tmpDir, `history-${process.pid}-${Date.now()}`);
    try {
      copyFileSync(p.file, copy);
      for (const s of SIDE_FILES) if (existsSync(p.file + s)) copyFileSync(p.file + s, copy + s);
      const { rows, complete } = readVisits(copy, { lastId: st.lastId, sinceMs: st.lastMs });
      let n = 0;
      for (const row of rows) {
        const v = toVisit(row);
        if (v) {
          emit({ k: 'web', t: v.t, domain: v.domain, browser: p.browser, profile: p.profile, how: v.how, ...(v.redirect ? { redirect: true } : {}) });
          n++;
        }
        st.lastId = Number(row.id);
        st.lastMs = Math.max(st.lastMs, Number(row.ms1601) - EPOCH_1601_MS);
      }
      if (complete) st.mtime = mtime;   // more to read: look again next time even if nothing changes
      return n;
    } catch (err) {
      log('history', `${p.key}: could not be read (${err.code ?? err.message})`);
      return 0;
    } finally {
      for (const s of ['', ...SIDE_FILES]) rmSync(copy + s, { force: true });
    }
  }

  return {
    /** Reads every profile; returns the number of visits recorded. */
    readAll() {
      let n = 0;
      for (const p of findProfiles(roots)) n += readProfile(p);
      return n;
    },
  };
}
