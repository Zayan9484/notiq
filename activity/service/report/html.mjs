// NOTIQ's daily activity report as one self-contained HTML page (A4, printed to PDF by Electron, or by print.mjs when
// run on its own). Everything is inline: no fonts, scripts, images or styles are fetched. Every value from the records
// is escaped.
//   reportHtml(summary, meta) — summary from analysis/day.mjs; meta: { madeAt, complete, version }
//   footerHtml(summary) — the print footer (page numbers)
// Sections (NOTIQ 0.13.0): the day's figures, a daily summary with an hour-by-hour chart, applications, websites.
// Activity Recorder's security findings, device security status and "About this report" were removed (NOTIQ decision 3).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { domainToUnicode } from 'node:url';
import { ROOT } from '../config.mjs';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
const dur = (sec) => {
  const m = Math.round((sec ?? 0) / 60);
  if (m < 1) return sec > 0 ? 'under 1 min' : '0 min';
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
const longDate = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
};
const list = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
/** Periods of use, e.g. "09:43–10:18, 15:44–16:49" (a single moment as one time; at most 3, then "+N more"). */
const periodsText = (periods) => {
  // Each period stays on one line (a line may break only between periods).
  const one = (p) => `<span class="nw">${esc(time(p.from) === time(p.to) ? time(p.from) : `${time(p.from)}–${time(p.to)}`)}</span>`;
  const shown = periods.slice(0, 3).map(one).join(', ');
  return periods.length > 3 ? `${shown}, <span class="nw">+${periods.length - 3} more</span>` : shown;
};
/** A site written with non-Latin letters (punycode) is also shown as it reads. */
const siteLabel = (host) => {
  if (!host.split('.').some((l) => l.startsWith('xn--'))) return esc(host);
  return `${esc(host)} <small>(${esc(domainToUnicode(host))})</small>`;
};
const browsersText = (bs) => bs.map((b) => (b === 'edge' ? 'Edge' : 'Chrome')).join(', ');
const SITE_ROWS = 25;
const ACCENT = '#1B78D0';

// ---- NOTIQ's logo and wordmark (the app's own drawings, inlined) ----
function inlineSvg(file, attrs) {
  try {
    if (!existsSync(file)) return null;
    return readFileSync(file, 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s+xmlns(:xlink)?="[^"]*"/g, '')
      .replace(/\s+xlink:href="[^"]*"/g, '')
      .replace(/<svg\b/, `<svg ${attrs}`)
      .replace(/\s*\n\s*/g, ' ')
      .trim();
  } catch { return null; }
}
const ICONS = join(ROOT, '..', 'desktop', 'ui', 'icons');
const LOGO = inlineSvg(join(ICONS, 'notiq-app.svg'), 'width="30" height="30"');
const WORDMARK = inlineSvg(join(ICONS, 'notiq-wordmark.svg'), 'height="13" style="color:#0E1726"');
const BRAND = `${LOGO ?? ''}${WORDMARK ?? '<b>NOTIQ</b>'}`;

const CSS = `
@page { size: A4; margin: 14mm 14mm 17mm 14mm; }
:root { --ink: #16202e; --muted: #5a6472; --faint: #8a93a1; --line: #e2e6ec; --soft: #f4f7fb; --accent: ${ACCENT}; --accent-soft: #e7f1fc; --idle: #b7d6f5; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { font: 9.6pt/1.45 "Segoe UI", "Segoe UI Variable Text", Arial, sans-serif; color: var(--ink); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
h1 { font-size: 19pt; line-height: 1.2; margin: 0; font-weight: 650; letter-spacing: -.01em; }
h2 { font-size: 12.5pt; margin: 20px 0 8px; padding-bottom: 5px; border-bottom: 2px solid var(--accent); color: var(--ink); font-weight: 650; break-after: avoid; }
h3 { font-size: 9pt; margin: 2px 0 6px; font-weight: 650; color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
p { margin: 0 0 6px; }
.brand { display: flex; align-items: center; gap: 10px; }
.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding-bottom: 12px; border-bottom: 1px solid var(--line); }
.date { font-size: 11.5pt; color: var(--muted); margin-top: 3px; }
.who { font-size: 9pt; color: var(--muted); margin-top: 2px; }
.made { text-align: right; font-size: 8.4pt; color: var(--muted); line-height: 1.5; padding-top: 4px; }
.banner { margin: 10px 0 0; padding: 7px 10px; border-radius: 6px; background: var(--soft); color: var(--muted); font-size: 8.8pt; }
.banner.partial { background: #fff2e0; color: #8a4a06; }
.tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 14px 0 6px; }
.tile { border: 1px solid var(--line); border-radius: 8px; padding: 9px 11px; background: #fff; }
.tile .k { color: var(--muted); font-size: 7.8pt; text-transform: uppercase; letter-spacing: .05em; }
.tile .v { font-size: 15pt; font-weight: 650; margin-top: 2px; line-height: 1.2; }
.tile .s { color: var(--muted); font-size: 8.2pt; margin-top: 2px; }
.summary p { font-size: 10pt; }
.chart { margin: 8px 0 2px; break-inside: avoid; }
.chart svg { width: 100%; height: auto; display: block; }
.legend { display: flex; gap: 14px; font-size: 7.8pt; color: var(--muted); margin-top: 3px; }
.legend i { display: inline-block; width: 10px; height: 8px; border-radius: 2px; margin-right: 4px; vertical-align: 0; }
table { width: 100%; border-collapse: collapse; font-size: 8.8pt; }
th { text-align: left; font-weight: 600; color: var(--muted); font-size: 7.8pt; text-transform: uppercase; letter-spacing: .04em; padding: 5px 6px; border-bottom: 1px solid var(--line); background: var(--soft); }
td { padding: 4px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr { break-inside: avoid; }
td.n, th.n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
td small, .small { color: var(--faint); font-size: 7.8pt; }
.bars { margin: 2px 0 12px; }
.bar { display: grid; grid-template-columns: 200px 1fr 80px; gap: 8px; align-items: center; font-size: 8.8pt; padding: 2px 0; break-inside: avoid; }
.bar .track { height: 9px; background: var(--soft); border-radius: 5px; overflow: hidden; }
.bar .fill { height: 100%; background: var(--accent); border-radius: 5px; }
.bar .amt { text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
.nw { white-space: nowrap; }
.sites td:nth-child(1) { width: 32%; word-break: break-word; } .sites td:nth-child(2) { width: 26%; } .sites td:nth-child(4) { width: 24%; }
.sitelist { column-count: 2; column-gap: 18px; font-size: 8.4pt; }
.sitelist > div { break-inside: avoid; padding: 2px 0; border-bottom: 1px dotted var(--line); word-break: break-word; }
`;

function bars(items, fmt, max = 8) {
  const shown = items.filter((i) => i.amount > 0).slice(0, max);
  if (!shown.length) return '<p class="small">Nothing recorded.</p>';
  const top = Math.max(...shown.map((i) => i.amount));
  return `<div class="bars">${shown.map((i) => `<div class="bar"><div>${esc(i.category)}</div><div class="track"><div class="fill" style="width:${Math.max(2, (i.amount / top) * 100).toFixed(1)}%"></div></div><div class="amt">${esc(fmt(i.amount))}</div></div>`).join('')}</div>`;
}

/** Hour by hour: minutes active (and idle) in each hour, on a scale where a full bar is the whole hour. */
function hourChart(summary) {
  const used = summary.hours.filter((h) => h.activeSec + h.idleSec > 0).map((h) => h.hour);
  const from = used.length ? Math.max(0, Math.min(used[0], 8)) : 8;
  const to = used.length ? Math.min(24, Math.max(used.at(-1) + 1, 18)) : 18;
  const n = to - from;
  const W = 1000;
  const H = 120;
  const slot = W / n;
  const y = (sec) => (sec / 3600) * H;
  const cols = summary.hours.slice(from, to).map((h, i) => {
    const x = i * slot + slot * 0.14;
    const w = slot * 0.72;
    const a = y(h.activeSec);
    const idle = y(h.idleSec);
    return `<rect x="${x.toFixed(1)}" y="${(H - a).toFixed(1)}" width="${w.toFixed(1)}" height="${a.toFixed(1)}" rx="2" fill="${ACCENT}"/>`
      + `<rect x="${x.toFixed(1)}" y="${(H - a - idle).toFixed(1)}" width="${w.toFixed(1)}" height="${idle.toFixed(1)}" rx="2" fill="#b7d6f5"/>`
      + `<text x="${(i * slot + slot / 2).toFixed(1)}" y="${H + 18}" font-size="15" text-anchor="middle" fill="#5a6472" font-family="Segoe UI, Arial">${String(h.hour).padStart(2, '0')}</text>`;
  }).join('');
  const grid = [0.5, 1].map((f) => `<line x1="0" x2="${W}" y1="${(H - f * H).toFixed(1)}" y2="${(H - f * H).toFixed(1)}" stroke="#e2e6ec" stroke-width="1"/>`).join('');
  return `<div class="chart"><svg viewBox="0 0 ${W} ${H + 24}" role="img" aria-label="Active and idle time hour by hour">${grid}<line x1="0" x2="${W}" y1="${H}" y2="${H}" stroke="#c9d0da" stroke-width="1"/>${cols}</svg>
    <div class="legend"><span><i style="background:${ACCENT}"></i>Active</span><span><i style="background:#b7d6f5"></i>Idle (no keyboard or mouse use for 2 minutes)</span><span>A full bar is the whole hour; the hour is shown below it.</span></div></div>`;
}

/** When NOTIQ was recording that day, e.g. "Recorded on this PC 09:01–12:30 and 13:15–17:40.", and, if any, how many website
 *  visits were made while NOTIQ was closed (insights on) and read back from the browsers' history at the next start. */
export function recordedText(periods, visitsWhileClosed = 0) {
  const one = (p) => (time(p.from) === time(p.to) ? time(p.from) : `${time(p.from)}–${time(p.to)}`);
  const closed = visitsWhileClosed
    ? ` Websites also include ${plural(visitsWhileClosed, 'visit')} made while NOTIQ was closed, read from Chrome and Edge history when it started again.`
    : '';
  return `Recorded on this PC ${list(periods.map(one))}.${closed}`;
}

/** The daily summary: plain sentences from the figures. */
export function summarySentences(summary) {
  const t = summary.totals;
  const c = summary.coverage;
  const out = [];
  if (t.activeSec > 0) out.push(`Active for ${dur(t.activeSec)} between ${time(t.firstActive)} and ${time(t.lastActive)}, with ${dur(t.idleSec)} idle.`);
  else if (c.periods.length) out.push('No program use was recorded.');
  const top = summary.apps.filter((a) => !a.windows && a.activeSec >= 60).slice(0, 3);
  if (top.length) out.push(`Most time went to ${list(top.map((a) => `${a.name} (${dur(a.activeSec)})`))}.`);
  const cats = summary.appCategories.filter((x) => x.amount >= 60 && x.category !== 'Uncategorized').slice(0, 3);
  if (cats.length && t.activeSec > 0) out.push(`By kind of program: ${list(cats.map((x) => `${x.category} ${Math.round((x.amount / t.activeSec) * 100)} %`))}.`);
  if (t.sites) {
    const sites = summary.websites.slice(0, 3).map((s) => s.site);
    out.push(`${plural(t.sites, 'website')} visited (${plural(t.visits, 'visit')}); the most visited ${sites.length === 1 ? 'was' : 'were'} ${list(sites)}.`);
  } else if (c.periods.length) out.push('No websites were visited in Chrome or Edge.');
  const away = [];
  if (c.locks) away.push(`locked ${times(c.locks)}`);
  if (c.sleeps) away.push(`asleep ${times(c.sleeps)}`);
  if (away.length) out.push(`The PC was ${list(away)}.`);
  return out;
}

/** Company reports (0.15.0): records of the day that could not be read from the sealed file, or null. */
export function integrityText(i) {
  if (!i || !(i.missing || i.damaged || i.otherKey)) return null;
  const parts = [];
  if (i.missing) parts.push(`${plural(i.missing, 'record')} missing`);
  if (i.damaged) parts.push(`${plural(i.damaged, 'record')} damaged or changed`);
  if (i.otherKey) parts.push(`${plural(i.otherKey, 'record')} sealed to another key`);
  return `Not every record of this day could be read: ${list(parts)}. The figures below leave them out.`;
}

export function footerHtml(summary) {
  const who = summary.device?.computer ?? '';
  return `<div style="font: 7.5pt 'Segoe UI', Arial, sans-serif; color: #6b7280; width: 100%; padding: 0 14mm; display: flex; justify-content: space-between;">
    <span>NOTIQ daily activity report · ${who ? `${esc(who)} · ` : ''}${esc(summary.day)}</span>
    <span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

export function reportHtml(summary, meta) {
  const d = summary.device;
  const t = summary.totals;
  const c = summary.coverage;
  const empty = c.periods.length === 0 && !summary.apps.length && !summary.websites.length;
  const apps = summary.apps.filter((a) => a.activeSec + a.idleSec > 0);
  const listed = apps.filter((a) => a.activeSec >= 60 || a.windows);
  const brief = apps.filter((a) => a.activeSec < 60 && !a.windows);

  const head = `
  <header class="top">
    <div>
      <div class="brand">${BRAND}</div>
      <h1 style="margin-top:12px">Daily activity report</h1>
      <div class="date">${esc(longDate(summary.day))}</div>
      ${d ? `<div class="who">${esc(d.computer)}${d.user ? ` · ${esc(d.user)}` : ''}</div>` : ''}
    </div>
    <div class="made">Made ${esc(new Date(meta.madeAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }))}<br>NOTIQ ${esc(meta.version)}</div>
  </header>
  ${meta.complete ? '' : `<p class="banner partial">Day so far: up to ${esc(time(meta.madeAt))}. The complete report for this day is made after midnight.</p>`}
  ${integrityText(meta.integrity) ? `<p class="banner partial">${esc(integrityText(meta.integrity))}</p>` : ''}
  ${empty ? '<p class="banner">Nothing was recorded on this day.</p>' : ''}
  ${c.periods.length ? `<p class="banner">${esc(recordedText(c.periods, c.visitsWhileClosed))}</p>` : ''}`;

  const tiles = `
  <div class="tiles">
    <div class="tile"><div class="k">Active time</div><div class="v">${esc(dur(t.activeSec))}</div><div class="s">${t.firstActive ? `${esc(time(t.firstActive))}–${esc(time(t.lastActive))}` : 'No activity'}</div></div>
    <div class="tile"><div class="k">Idle time</div><div class="v">${esc(dur(t.idleSec))}</div><div class="s">Locked ${esc(plural(c.locks, 'time'))}${c.sleeps ? ` · asleep ${esc(plural(c.sleeps, 'time'))}` : ''}</div></div>
    <div class="tile"><div class="k">Programs used</div><div class="v">${t.programsInFront}</div><div class="s">in front</div></div>
    <div class="tile"><div class="k">Websites</div><div class="v">${t.sites}</div><div class="s">${esc(plural(t.visits, 'visit'))}</div></div>
  </div>`;

  const sentences = summarySentences(summary);
  const daily = empty ? '' : `
  <h2>Daily summary</h2>
  <div class="summary">${sentences.map((s) => `<p>${esc(s)}</p>`).join('')}</div>
  ${t.activeSec + t.idleSec > 0 ? hourChart(summary) : ''}`;

  const programs = `
  <h2>Applications</h2>
  ${apps.length ? `<h3>Active time by kind of program</h3>${bars(summary.appCategories, dur)}
  <table><thead><tr><th>Program</th><th>Kind</th><th class="n">Active</th><th class="n">Idle</th><th>In use</th></tr></thead><tbody>
    ${listed.map((a) => `<tr><td>${esc(a.name)}${a.windows ? '<br><small>Start menu, search, lock screen and other parts of Windows</small>' : ''}</td><td>${esc(a.category)}</td><td class="n">${esc(dur(a.activeSec))}</td><td class="n">${esc(dur(a.idleSec))}</td><td>${esc(time(a.first))}–${esc(time(a.last))}</td></tr>`).join('')}
    ${brief.length ? `<tr><td colspan="5" class="small">Also used for under a minute each: ${esc(list(brief.map((a) => a.name)))}.</td></tr>` : ''}
  </tbody></table>` : '<p class="small">No programs recorded.</p>'}`;

  const sites = `
  <h2>Websites</h2>
  ${summary.websites.length ? `<h3>Visits by kind of site</h3>${bars(summary.webCategories, (n) => plural(n, 'visit'))}
  <table class="sites"><thead><tr><th>Site</th><th>Kind</th><th class="n">Visits</th><th>Times</th><th>Browser</th></tr></thead><tbody>
    ${summary.websites.slice(0, SITE_ROWS).map((s) => `<tr><td>${siteLabel(s.site)}</td><td>${esc(s.category)}</td><td class="n">${s.visits}</td><td>${periodsText(s.periods)}</td><td>${esc(browsersText(s.browsers))}</td></tr>`).join('')}
  </tbody></table>
  ${summary.websites.length > SITE_ROWS ? `<h3 style="margin-top:12px">Other sites (${summary.websites.length - SITE_ROWS})</h3>
  <div class="sitelist">${summary.websites.slice(SITE_ROWS).map((s) => `<div>${siteLabel(s.site)} <span class="small">· ${plural(s.visits, 'visit')} · ${periodsText(s.periods)}</span></div>`).join('')}</div>` : ''}` : '<p class="small">No websites visited in Chrome or Edge.</p>'}`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>NOTIQ · ${esc(summary.day)}${d?.computer ? ` · ${esc(d.computer)}` : ''}</title><style>${CSS}</style></head>
<body>${head}${tiles}${daily}${programs}${sites}</body></html>`;
}
