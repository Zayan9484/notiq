// Turns the Windows part's readings into records:
//   - app intervals: { k: 'app', from, to, exe, path, product, company, signer, signed, activeSec, idleSec }
//     The time between two readings goes to the app that was in front at the earlier reading, so durations are
//     accurate to about one reading (2 s). A gap longer than gapSec (asleep, locked, service restarted) is not
//     counted. Time without any input counts as idle once it passes idleAfterSec. An interval is written at least
//     every maxIntervalSec, so a crash loses at most that much, and is split at local midnight.
//   - session events: { k: 'session', t, event: lock|unlock|suspend|resume|logoff|disconnect|connect }
//   - running programs: { k: 'proc', t, event: running|start|end, exe, path, ... }. "running" lists what runs at the
//     first reading of the service and of each new day; "start" and "end" are seen within one listing (about 60 s).
import { localDay, nextMidnight } from './store.mjs';

const iso = (ms) => new Date(ms).toISOString();
const round = (n) => Math.round(n * 10) / 10;
const APP_FIELDS = ['exe', 'path', 'product', 'company', 'signer', 'signed'];

export function appOf(s) {
  const app = {};
  for (const k of APP_FIELDS) if (s[k] !== undefined && s[k] !== null && s[k] !== '') app[k] = s[k];
  return app;
}

export function createSampler({ gapSec = 10, idleAfterSec = 120, maxIntervalSec = 300, emit }) {
  let cur = null;          // { app, from, to, active, idle } (ms; seconds)
  let procs = null;        // Map of lower-case path → program, from the last listing
  let procDay = null;

  function write(c) {
    if (!c || !(c.to > c.from)) return;   // a single reading (under 2 s) is not an interval
    const total = c.to - c.from;
    for (let from = c.from; from < c.to;) {
      const end = Math.min(c.to, nextMidnight(from));
      const share = (end - from) / total;
      emit({ k: 'app', from: iso(from), to: iso(end), ...c.app, activeSec: round(c.active * share), idleSec: round(c.idle * share) });
      from = end;
    }
  }
  const close = () => { write(cur); cur = null; };
  const sameApp = (a, s) => a.path === s.path && a.exe === s.exe;

  return {
    /** One reading: { t, idle, none?, exe, path, product, company, signer, signed }. */
    sample(s) {
      const t = s.t;
      if (!Number.isFinite(t)) return;
      if (cur) {
        if (t < cur.to) return;             // out of order
        const dt = (t - cur.to) / 1000;
        if (dt > gapSec) close();
        else if (dt > 0) {
          const idle = Math.min(dt, Math.max(0, (Number(s.idle) || 0) - idleAfterSec));
          cur.idle += idle;
          cur.active += dt - idle;
          cur.to = t;
        }
      }
      if (s.none || !s.exe) { close(); return; }
      if (cur && sameApp(cur.app, s)) {
        if ((cur.to - cur.from) / 1000 >= maxIntervalSec) {
          const app = cur.app;
          close();
          cur = { app, from: t, to: t, active: 0, idle: 0 };
        }
        return;
      }
      close();
      cur = { app: appOf(s), from: t, to: t, active: 0, idle: 0 };
    },
    session(t, event) {
      close();
      if (Number.isFinite(t) && event) emit({ k: 'session', t: iso(t), event });
    },
    /** A listing of running programs: [{ exe, path, product, company, signer, signed, count }]. */
    procs(t, list) {
      if (!Number.isFinite(t)) return;
      const day = localDay(t);
      const next = new Map();
      for (const p of list) if (p?.path && p?.exe) next.set(String(p.path).toLowerCase(), p);
      const rec = (event, p) => ({ k: 'proc', t: iso(t), event, ...appOf(p), ...(event !== 'end' && p.count > 1 ? { count: p.count } : {}) });
      if (!procs || procDay !== day) {
        for (const p of next.values()) emit(rec('running', p));
      } else {
        for (const [key, p] of next) if (!procs.has(key)) emit(rec('start', p));
        for (const [key, p] of procs) if (!next.has(key)) emit({ k: 'proc', t: iso(t), event: 'end', exe: p.exe, path: p.path });
      }
      procs = next;
      procDay = day;
    },
    end() { close(); },
  };
}
