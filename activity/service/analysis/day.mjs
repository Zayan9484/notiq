// One day's records → the day's figures, for NOTIQ's daily report, the Activity view and `scripts/analyze-day.mjs`:
// active and idle time (also hour by hour), programs used in front, websites visited (with times), and when the PC
// was recording, locked or asleep. Figures only: nothing here judges a person's work or intentions.
// (Activity Recorder's security findings, device security status and rule notes were removed in NOTIQ 0.13.0.)
import { categoryOf, siteOf } from './domains.mjs';

const ms = (iso) => Date.parse(iso);
const lower = (s) => String(s ?? '').toLowerCase();

// ---- Programs ----------------------------------------------------------------------------------------
/** Parts of Windows that come to the front without being "used" as a program: the Start menu, search, the lock and
 *  sign-in screens, notifications, permission prompts, the touch keyboard. Their time is shown as one row, "Windows
 *  itself", so the totals still add up but the list shows the programs a person chose. */
export const WINDOWS_PARTS = new Set([
  'lockapp.exe', 'logonui.exe', 'searchhost.exe', 'searchapp.exe', 'searchui.exe', 'startmenuexperiencehost.exe', 'shellexperiencehost.exe',
  'shellhost.exe', 'textinputhost.exe', 'consent.exe', 'credentialuibroker.exe', 'pickerhost.exe', 'openwith.exe', 'dwm.exe', 'csrss.exe',
  'winlogon.exe', 'sihost.exe', 'ctfmon.exe', 'rundll32.exe', 'dllhost.exe', 'smartscreen.exe', 'systemsettingsbroker.exe',
  'securityhealthsystray.exe', 'applicationframehost.exe', 'useroobebroker.exe', 'wwahost.exe', 'backgroundtaskhost.exe',
]);
export const isWindowsPart = (exe) => WINDOWS_PARTS.has(lower(exe));

/** Plain names for Windows' own programs (their files only say "Microsoft® Windows® Operating System"). */
const FRIENDLY = {
  'explorer.exe': 'File Explorer', 'notepad.exe': 'Notepad', 'mspaint.exe': 'Paint', 'snippingtool.exe': 'Snipping Tool',
  'systemsettings.exe': 'Settings', 'taskmgr.exe': 'Task Manager', 'calculatorapp.exe': 'Calculator', 'control.exe': 'Control Panel',
  'mmc.exe': 'Management Console', 'cmd.exe': 'Command Prompt', 'windowsterminal.exe': 'Windows Terminal', 'powershell.exe': 'Windows PowerShell',
  'mstsc.exe': 'Remote Desktop Connection', 'regedit.exe': 'Registry Editor', 'msedge.exe': 'Microsoft Edge', 'chrome.exe': 'Google Chrome',
  'whatsapp.root.exe': 'WhatsApp',   // the Store app's file says "WhatsApp.Root" (seen on a real PC)
};
const GENERIC = /operating system|^microsoft windows$/i;
/** The name a person knows a program by. */
export function programName(r) {
  const exe = lower(r.exe);
  if (FRIENDLY[exe]) return FRIENDLY[exe];
  const product = String(r.product ?? '').replace(/[®™]/g, '').trim();
  if (product && !GENERIC.test(product)) return product;
  return String(r.exe ?? 'Unknown program').replace(/\.exe$/i, '');
}

// ---- Websites ----------------------------------------------------------------------------------------
const USE_GAP_MS = 15 * 60000;       // visits to a site more than 15 minutes apart start a new period of use
const REDIRECT_MS = 10000;           // a redirect within 10 s on the same site is part of the same visit
const PERIOD_MERGE_MS = 120000;      // recording periods less than 2 minutes apart are one period
const SILENT_MS = 10 * 60000;        // no record for over 10 minutes (and not locked): recording had stopped

/** Pages opened again rather than visited: a reload, or a tab the browser restores when it starts ("start page"). */
const REOPENED = new Set(['reload', 'start page']);

/**
 * Website visits as counted: a redirect to the same site within 10 s in the same browser profile is not another
 * visit, and an exact repeat (same time, profile and host) is ignored. A page opened again (a reload, or a tab restored
 * when the browser starts) counts as one visit only for a site that has no other visit that day; otherwise it adds
 * nothing. (Before 0.13.0 a reload never counted, so a site whose only entry was a restored tab showed "0 visits", and
 * restored tabs added visits to sites already visited: both seen on a real PC.)
 */
export function countVisits(visits) {
  const sorted = [...visits].sort((a, b) => ms(a.t) - ms(b.t));
  const last = new Map();      // browser|profile → previous entry
  const seen = new Set();
  const out = sorted.map((v) => {
    const key = `${v.browser}|${v.profile}|${v.domain}|${v.t}`;
    const prev = last.get(`${v.browser}|${v.profile}`);
    last.set(`${v.browser}|${v.profile}`, v);
    if (seen.has(key)) return { ...v, counted: false, duplicate: true };
    seen.add(key);
    if (REOPENED.has(v.how)) return { ...v, counted: false, reopened: true };
    const sameSiteRedirect = v.redirect && prev && siteOf(prev.domain) === siteOf(v.domain) && ms(v.t) - ms(prev.t) <= REDIRECT_MS;
    return { ...v, counted: !sameSiteRedirect };
  });
  const visited = new Set(out.filter((v) => v.counted).map((v) => siteOf(v.domain)));
  for (const v of out) {
    if (v.reopened && !visited.has(siteOf(v.domain))) { v.counted = true; visited.add(siteOf(v.domain)); }
  }
  return out;
}

/** Times as periods: a new period starts after a gap longer than gapMs. */
function periodsOf(times, gapMs) {
  const out = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const p = out.at(-1);
    if (p && t - p.to <= gapMs) p.to = t;
    else out.push({ from: t, to: t });
  }
  return out.map((p) => ({ from: new Date(p.from).toISOString(), to: new Date(p.to).toISOString() }));
}

// ---- The day -----------------------------------------------------------------------------------------
/** countingFrom: when recording was turned on (consent); websites before it are never read. */
export function summarizeDay(records, { rules, day, countingFrom = null }) {
  const device = records.filter((r) => r.k === 'device').at(-1) ?? null;
  const dayStartMs = ms(`${day}T00:00:00`);

  // Recording periods: from each service start to its stop (or its last record). A gap of over 10 minutes without any
  // record ends a period (the PC asleep or off without a stop record; a real PC showed "00:00–09:42" across a night),
  // except while the PC is locked: recording goes on then, there is just nothing to record.
  // Website visits are left out here: they carry the time of the visit, and visits made while NOTIQ was closed (with
  // insights on) are read back from the browsers' history at the next start, so they say nothing about when NOTIQ ran
  // (0.13.1 on a real PC showed "16:49–16:52" as recorded from such visits).
  const periods = [];
  let open = null;
  let locked = false;
  const sorted = [...records].filter((r) => r.k !== 'web' && Number.isFinite(ms(r.t ?? r.from))).sort((a, b) => ms(a.t ?? a.from) - ms(b.t ?? b.from));
  for (const r of sorted) {
    const t = ms(r.t ?? r.from);
    const end = ms(r.to ?? r.t);
    if (r.k === 'service' && r.event === 'start') { if (open) periods.push(open); open = { from: t, to: t }; locked = false; continue; }
    if (open && t - open.to > SILENT_MS && !locked) { periods.push(open); open = null; }
    if (r.k === 'session') {
      if (r.event === 'lock' || r.event === 'disconnect') locked = true;
      else if (r.event === 'unlock' || r.event === 'connect') locked = false;
    }
    if (!open) open = { from: t, to: t };
    open.to = Math.max(open.to, end);
    if (r.k === 'service' && r.event === 'stop') { periods.push(open); open = null; }
  }
  if (open) periods.push(open);
  // Periods a moment apart are one (the app's start-up record comes just before the service's own start).
  const recording = [];
  for (const p of periods.sort((a, b) => a.from - b.from)) {
    const prev = recording.at(-1);
    if (prev && p.from - prev.to < PERIOD_MERGE_MS) prev.to = Math.max(prev.to, p.to);
    else recording.push({ ...p });
  }

  // Programs in front. The same program is one row even if its file moved (an update to a new folder); the parts of
  // Windows (WINDOWS_PARTS) are one row, "Windows itself".
  const apps = new Map();
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, activeSec: 0, idleSec: 0 }));
  let activeSec = 0;
  let idleSec = 0;
  let firstActive = null;
  let lastActive = null;
  for (const r of records.filter((x) => x.k === 'app')) {
    const windows = isWindowsPart(r.exe);
    const name = windows ? 'Windows itself' : programName(r);
    const key = windows ? 'windows' : `${lower(r.exe)}|${lower(name)}`;
    const a = apps.get(key) ?? (windows
      ? { name, exe: null, windows: true, parts: [], category: 'Windows', activeSec: 0, idleSec: 0, first: r.from, last: r.to }
      : { name, exe: r.exe, path: r.path, product: r.product, company: r.company, category: rules.appCats.get(lower(r.exe)) ?? 'Uncategorized', activeSec: 0, idleSec: 0, first: r.from, last: r.to });
    if (windows && !a.parts.includes(lower(r.exe))) a.parts.push(lower(r.exe));
    const act = r.activeSec ?? 0;
    const idl = r.idleSec ?? 0;
    a.activeSec += act;
    a.idleSec += idl;
    if (r.from < a.first) a.first = r.from;
    if (r.to > a.last) a.last = r.to;
    apps.set(key, a);
    activeSec += act;
    idleSec += idl;
    if (act > 0) {
      if (!firstActive || r.from < firstActive) firstActive = r.from;
      if (!lastActive || r.to > lastActive) lastActive = r.to;
    }
    // Hour by hour: the interval's active and idle time spread evenly over the time it covers.
    const from = ms(r.from);
    const to = ms(r.to);
    const span = to - from;
    if (span > 0 && from >= dayStartMs && from < dayStartMs + 86400000) {
      for (let t = from; t < to;) {
        const h = Math.min(23, Math.floor((t - dayStartMs) / 3600000));
        const next = Math.min(to, dayStartMs + (h + 1) * 3600000);
        const share = (next - t) / span;
        hours[h].activeSec += act * share;
        hours[h].idleSec += idl * share;
        if (next <= t) break;
        t = next;
      }
    }
  }
  const appList = [...apps.values()].map((a) => ({ ...a, activeSec: Math.round(a.activeSec), idleSec: Math.round(a.idleSec) }))
    .sort((a, b) => b.activeSec - a.activeSec || b.idleSec - a.idleSec);
  const named = appList.filter((a) => !a.windows);

  // Programs running (in front or not), for the records kept beside the report; not listed in it.
  const running = new Set();
  for (const r of records) if ((r.k === 'proc' && r.event !== 'end') || r.k === 'app') running.add(lower(r.path) || lower(r.exe));

  // Websites, grouped by site. visits: counted visits (no reloads or same-site redirects); pageLoads: every entry.
  const sites = new Map();
  const counted = countVisits(records.filter((r) => r.k === 'web' && r.domain)).filter((v) => !v.duplicate);
  for (const v of counted) {
    const site = siteOf(v.domain);
    const s = sites.get(site) ?? { site, category: categoryOf(v.domain, rules.domainCats), visits: 0, pageLoads: 0, typed: 0, first: v.t, last: v.t, hosts: new Map(), browsers: new Set(), times: [] };
    s.pageLoads++;
    if (v.counted) s.visits++;
    if (v.counted && v.how === 'typed') s.typed++;
    if (v.t < s.first) s.first = v.t;
    if (v.t > s.last) s.last = v.t;
    if (v.counted) s.hosts.set(v.domain, (s.hosts.get(v.domain) ?? 0) + 1);
    else if (!s.hosts.has(v.domain)) s.hosts.set(v.domain, 0);
    s.browsers.add(v.browser);
    s.times.push(ms(v.t));
    sites.set(site, s);
  }
  const siteList = [...sites.values()].map(({ times, ...s }) => ({
    ...s, periods: periodsOf(times, USE_GAP_MS),
    hosts: [...s.hosts].sort((a, b) => b[1] - a[1]).map(([host, n]) => ({ host, visits: n })), browsers: [...s.browsers].sort(),
  })).sort((a, b) => b.visits - a.visits || b.pageLoads - a.pageLoads || a.site.localeCompare(b.site));
  const countedVisits = counted.filter((v) => v.counted);
  const from = countingFrom && ms(countingFrom) > dayStartMs && ms(countingFrom) < dayStartMs + 86400000 ? new Date(ms(countingFrom)).toISOString() : null;
  // Visits made while NOTIQ was closed (outside every recording period, a minute's grace), read back from history.
  const inRecording = (t) => recording.some((p) => t >= p.from - 60000 && t <= p.to + 60000);
  const visitsWhileClosed = countedVisits.filter((v) => !inRecording(ms(v.t))).length;

  const byCategory = (list, value) => {
    const m = new Map();
    for (const x of list) m.set(x.category, (m.get(x.category) ?? 0) + value(x));
    return [...m].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  };
  const sessions = records.filter((r) => r.k === 'session').map((r) => ({ t: r.t, event: r.event }));

  return {
    day,
    device: device ? { computer: device.computer, user: device.user, os: device.os, version: device.version } : null,
    coverage: {
      periods: recording.map((p) => ({ from: new Date(p.from).toISOString(), to: new Date(p.to).toISOString() })),
      recordedSec: Math.round(recording.reduce((n, p) => n + (p.to - p.from), 0) / 1000),
      locks: sessions.filter((s) => s.event === 'lock').length,
      sleeps: sessions.filter((s) => s.event === 'suspend').length,
      websitesFrom: from,
      visitsWhileClosed,
    },
    totals: {
      activeSec: Math.round(activeSec), idleSec: Math.round(idleSec), firstActive, lastActive,
      programsInFront: named.length, programsRunning: running.size,
      sites: siteList.length, visits: countedVisits.length, pageLoads: counted.length, typedVisits: countedVisits.filter((v) => v.how === 'typed').length,
    },
    hours: hours.map((h) => ({ hour: h.hour, activeSec: Math.round(h.activeSec), idleSec: Math.round(h.idleSec) })),
    apps: appList,
    appCategories: byCategory(appList, (a) => a.activeSec),
    websites: siteList,
    webCategories: byCategory(siteList, (s) => s.visits),
    sessions,
    rules: { version: rules.version, custom: rules.custom, problems: rules.problems },
  };
}
