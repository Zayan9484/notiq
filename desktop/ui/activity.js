// NOTIQ's Activity view: today's programs and websites, the reports, and turning activity insights on or off.
// All data comes from the app (window.cuenote.activity*), which in a company deployment refuses the records and
// reports: this view then only shows that recording is on and what is recorded.
const $ = (id) => document.getElementById(id);
const api = window.cuenote;
let status = { mode: 'personal', on: false, running: false, acknowledged: false };
let refreshTimer = null;

const dur = (sec) => {
  const m = Math.round((sec ?? 0) / 60);
  if (m < 1) return sec > 0 ? '< 1 min' : '0 min';
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
};
const time = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const periods = (ps) => (ps ?? []).slice(0, 4).map((p) => (time(p.from) === time(p.to) ? time(p.from) : `${time(p.from)}–${time(p.to)}`)).join(', ') + ((ps?.length ?? 0) > 4 ? ` +${ps.length - 4}` : '');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

// ---- Showing the view (notes.js keeps Home and Session hidden while body[data-view="activity"]) ----
function isOpen() { return document.body.dataset.view === 'activity'; }
function open() {
  document.body.dataset.view = 'activity';
  $('home').hidden = true;
  $('session').hidden = true;
  $('activity').hidden = false;
  $('nav-home').setAttribute('aria-current', 'false');
  $('nav-session').setAttribute('aria-current', 'false');
  $('nav-activity').setAttribute('aria-current', 'page');
  $('scroll').scrollTop = 0;
  render();
  refresh();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { if (isOpen() && status.running && status.mode === 'personal') refresh(); }, 60000);
}
function close() {
  if (!isOpen()) return;
  delete document.body.dataset.view;
  $('activity').hidden = true;
  $('nav-activity').setAttribute('aria-current', 'false');
  clearInterval(refreshTimer);
}
$('nav-activity').addEventListener('click', open);
$('activity-chip').addEventListener('click', open);
// Home, Session, a saved session or starting a capture leave the Activity view (notes.js then shows its own view).
for (const id of ['nav-home', 'nav-session', 'start', 'hero-start']) $(id).addEventListener('click', close, true);
$('history').addEventListener('click', close, true);
api.onControl((data) => { if (data?.action === 'activity') open(); else if (data?.action === 'start') close(); });

// ---- Status: the indicator, the settings switch and which part of the view shows ----
function render() {
  const personal = status.mode === 'personal';
  $('activity-chip').hidden = !status.running;
  $('activity-chip-text').textContent = personal ? 'Activity on' : 'Activity recorded';
  $('activity-chip').title = personal ? 'Activity insights are on: click to see today' : 'This device records activity for your organisation';
  $('act-toggle').checked = status.on;
  $('act-toggle').disabled = !personal;
  $('act-folder').hidden = !personal;
  $('act-setting-state').textContent = !personal
    ? (status.waiting ? 'Managed by your organisation: waiting for its key; nothing is recorded yet.' : 'Managed by your organisation: recording follows its device policy.')
    : status.running ? 'On: programs, websites (addresses and times) and idle time are recorded on this PC.' : 'Off: nothing is recorded.';
  const showNotice = personal ? !status.on : !status.acknowledged;
  $('act-notice').hidden = !showNotice;
  $('act-notice-title').textContent = personal ? 'Turn on activity insights?' : 'This device records activity';
  $('act-notice-lead').textContent = personal
    ? 'NOTIQ can keep a private record of how you use this PC, so you can see where your time goes. It runs only on this PC; nothing is sent anywhere.'
    : 'This device is managed by your organisation, and NOTIQ records the activity below for it, as described in its device policy. The records stay on this PC for authorised staff.';
  $('act-notice-where').hidden = !personal;
  $('act-enable').textContent = personal ? 'Turn on activity insights' : 'OK';
  $('act-managed').hidden = personal || showNotice;
  $('act-managed-title').textContent = status.waiting ? 'Activity recording is waiting' : 'Activity recording is on';
  $('act-managed-waiting').hidden = !status.waiting;
  $('act-today').hidden = !personal || !status.on;
  $('act-actions').hidden = !personal || !status.running;
  $('act-sub').textContent = personal ? (status.on ? `Today, ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}` : 'Where your time on this PC goes.') : 'Managed by your organisation.';
  $('act-problem').hidden = !status.problem;
  $('act-problem').textContent = status.problem ?? '';
}
function setStatus(s) {
  const wasOn = status.running;
  status = { ...status, ...s };
  render();
  if (isOpen() && status.running && !wasOn) refresh();
}

// ---- Today's figures and the reports ----
function row(name, meta, { sub, share } = {}) {
  const r = el('div', 'act-row');
  r.append(el('span', 'name', name), el('span', 'meta', meta));
  if (share !== undefined) { const b = el('span', 'bar'); const i = el('i'); i.style.width = `${Math.max(2, Math.round(share * 100))}%`; b.append(i); r.append(b); }
  if (sub) r.append(el('span', 'sub', sub));
  return r;
}
async function refresh() {
  if (status.mode !== 'personal' || !status.running) return;
  try {
    const s = await api.activitySummary(today());
    const t = s.totals;
    $('act-active').textContent = dur(t.activeSec);
    $('act-idle').textContent = dur(t.idleSec);
    $('act-programs').textContent = String(t.programsInFront);
    $('act-sites').textContent = String(t.sites);
    $('act-from').hidden = !s.coverage.periods?.length;
    // When NOTIQ was recording today: programs and websites are only counted then.
    $('act-from').textContent = s.coverage.periods?.length ? `Recorded on this PC ${s.coverage.periods.map((p) => (time(p.from) === time(p.to) ? time(p.from) : `${time(p.from)}–${time(p.to)}`)).join(', ')}.${s.coverage.visitsWhileClosed ? ` Websites also include ${s.coverage.visitsWhileClosed} visit${s.coverage.visitsWhileClosed === 1 ? '' : 's'} made while NOTIQ was closed, read from the browsers' history.` : ''}` : '';
    const apps = s.apps.filter((a) => a.activeSec + a.idleSec > 0).slice(0, 10);
    const top = Math.max(1, ...apps.map((a) => a.activeSec));
    $('act-app-list').replaceChildren(...(apps.length ? apps.map((a) => row(a.name ?? a.product ?? a.exe, dur(a.activeSec), { share: a.activeSec / top, sub: a.windows ? 'Start menu, search, lock screen and other parts of Windows' : a.category })) : [el('p', 'act-empty', 'No programs recorded yet today.')]));
    const sites = s.websites.slice(0, 12);
    $('act-site-list').replaceChildren(...(sites.length ? sites.map((w) => row(w.site, `${w.visits} visit${w.visits === 1 ? '' : 's'}`, { sub: `${periods(w.periods)} · ${w.category}` })) : [el('p', 'act-empty', 'No websites recorded yet today.')]));
    showReports(await api.activityReports());
    $('act-problem').hidden = true;
  } catch (err) {
    $('act-problem').hidden = false;
    $('act-problem').textContent = `Activity insights could not be shown: ${String(err.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`;
  }
}
function showReports(list) {
  const rows = (list ?? []).slice(0, 14).map((r) => {
    const d = new Date(`${r.day}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    const item = row(d, r.complete ? 'Complete day' : `Day so far (${time(r.madeAt)})`);
    item.style.cursor = 'pointer';
    item.title = 'Open this report';
    item.addEventListener('click', () => api.activityOpen(r.pdf).catch(() => {}));
    return item;
  });
  $('act-reports').replaceChildren(...(rows.length ? rows : [el('p', 'act-empty', 'No reports yet.')]));
}

$('act-refresh').addEventListener('click', refresh);
$('act-report').addEventListener('click', async () => {
  const b = $('act-report');
  b.disabled = true;
  b.textContent = 'Making the report…';
  try {
    const r = await api.activityReport(false);
    if (!r.ok) throw new Error(r.message ?? 'The report could not be made.');
    await api.activityOpen(r.path);
    showReports(await api.activityReports());
  } catch (err) {
    $('act-problem').hidden = false;
    $('act-problem').textContent = String(err.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  } finally {
    b.disabled = false;
    b.textContent = 'Create today\'s report';
  }
});
$('act-enable').addEventListener('click', async () => { setStatus(await api.activityEnable()); if (isOpen()) refresh(); });
$('act-toggle').addEventListener('change', async () => {
  try {
    setStatus($('act-toggle').checked ? await api.activityEnable() : await api.activityDisable());
  } catch { setStatus(await api.activityStatus()); }
});
$('act-what').addEventListener('click', () => { document.getElementById('settings-close').click(); open(); if (status.on) $('act-notice').hidden = false; });
$('act-folder').addEventListener('click', () => api.activityOpenFolder().catch(() => {}));

api.onActivityStatus(setStatus);
api.activityStatus().then(setStatus).catch(() => {});
