// Checks the day's figures (NOTIQ activity insights): sites and categories, active and idle time (also hour by hour),
// programs (the same program after an update is one row; parts of Windows are one row), website visits without
// duplicates, the daily summary's sentences, own category files and the analysis tool. Made-up days only; it reads
// nothing real. Output: activity/tmp/verify-analysis/.
// (Until NOTIQ 0.12.0 this also checked Activity Recorder's security findings, removed in 0.13.0.)
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { categoryOf, siteOf } from '../service/analysis/domains.mjs';
import { isWindowsPart, programName, summarizeDay } from '../service/analysis/day.mjs';
import { loadRules } from '../service/analysis/rules.mjs';
import { recordedText, summarySentences } from '../service/report/html.mjs';
import { createStore } from '../service/store.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(root, 'tmp', 'verify-analysis');
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ` — ${detail}` : ''}`);
};
const rules = loadRules(null);

// ---- Sites and categories ----
check('sites: subdomains belong to their site; two-part endings kept', siteOf('mail.google.com') === 'google.com' && siteOf('news.bbc.co.uk') === 'bbc.co.uk' && siteOf('www.dawn.com.pk') === 'dawn.com.pk' && siteOf('8.8.8.8') === '8.8.8.8');
check('categories: the most specific entry wins (mail.google.com is email, google.com is search)',
  categoryOf('mail.google.com', rules.domainCats) === 'Email and communication' && categoryOf('www.google.com', rules.domainCats) === 'Search'
  && categoryOf('outlook.office.com', rules.domainCats) === 'Microsoft 365 and work tools' && categoryOf('lms.example.test', rules.domainCats) === 'Company');
check('categories: unknown sites are "Uncategorized", never guessed', categoryOf('some-unknown-site.example', rules.domainCats) === 'Uncategorized');
check('the review lists are gone: only categories are loaded', !('threats' in rules) && !('brands' in rules) && !('blocked' in rules) && rules.domainCats.length > 50 && rules.appCats.size > 30);

// ---- Program names and parts of Windows ----
const OS = 'Microsoft® Windows® Operating System';
check('program names: Windows\' own programs get their plain names; others their product name; else the file name',
  programName({ exe: 'explorer.exe', product: OS }) === 'File Explorer' && programName({ exe: 'notepad.exe', product: OS }) === 'Notepad'
  && programName({ exe: 'WINWORD.EXE', product: 'Microsoft Word' }) === 'Microsoft Word' && programName({ exe: 'tool.exe' }) === 'tool' && programName({ exe: 'odd.exe', product: 'Microsoft Windows' }) === 'odd');
check('parts of Windows (Start menu, search, lock screen, prompts) are recognised; programs a person opens are not',
  ['SearchHost.exe', 'LockApp.exe', 'StartMenuExperienceHost.exe', 'ShellExperienceHost.exe', 'consent.exe', 'TextInputHost.exe'].every(isWindowsPart)
  && !['explorer.exe', 'notepad.exe', 'SystemSettings.exe', 'Taskmgr.exe', 'chrome.exe'].some(isWindowsPart));

// ---- A made-up day, figures worked out by hand ----
const day = '2026-11-12';
const at = (h, m, s = 0) => new Date(2026, 10, 12, h, m, s).toISOString();
const app = (exe, path, from, to, active, extra = {}) => ({ k: 'app', from, to, exe, path, signed: 'valid', activeSec: active, idleSec: 0, ...extra });
const web = (domain, t, how = 'link', extra = {}) => ({ k: 'web', t, domain, browser: 'chrome', profile: 'Default', how, ...extra });
const records = [
  { k: 'service', t: at(9, 0), event: 'start', version: '0.12.0' },
  { k: 'device', t: at(9, 0), computer: 'TEST-PC', user: 'tester', os: 'Windows 11 Pro (build 26200)', version: '0.12.0' },
  // A security record as Activity Recorder 0.2-0.4 wrote them: kept in old data, ignored now.
  { k: 'security', t: at(9, 1), defender: { realTime: false }, firewall: [{ profile: 'Public', enabled: false }] },
  { k: 'proc', t: at(9, 0), event: 'running', exe: 'MsMpEng.exe', path: 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\MsMpEng.exe', signed: 'valid' },
  app('WINWORD.EXE', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE', at(9, 2), at(10, 2), 3300, { product: 'Microsoft Word', idleSec: 300 }),
  app('chrome.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', at(10, 2), at(11, 0), 3480, { product: 'Google Chrome' }),
  app('AnyDesk.exe', '%USERPROFILE%\\Downloads\\AnyDesk.exe', at(11, 0), at(11, 5), 300, { product: 'AnyDesk' }),
  app('SearchHost.exe', 'C:\\Windows\\SystemApps\\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\\SearchHost.exe', at(11, 5), at(11, 6), 30, { product: OS, idleSec: 30 }),
  app('ms-teams.exe', 'C:\\Program Files\\WindowsApps\\MSTeams_24000_x64__8wekyb3d8bbwe\\ms-teams.exe', at(11, 6), at(11, 16), 600, { product: 'Microsoft Teams' }),
  { k: 'session', t: at(12, 0), event: 'lock' },
  app('LockApp.exe', 'C:\\Windows\\SystemApps\\Microsoft.LockApp_cw5n1h2txyewy\\LockApp.exe', at(12, 0), at(12, 1), 0, { product: OS, idleSec: 60 }),
  { k: 'session', t: at(12, 45), event: 'unlock' },
  { k: 'session', t: at(12, 50), event: 'suspend' },
  { k: 'session', t: at(12, 55), event: 'resume' },
  // Teams after an update: another folder, the same program.
  app('ms-teams.exe', 'C:\\Program Files\\WindowsApps\\MSTeams_25290_x64__8wekyb3d8bbwe\\ms-teams.exe', at(13, 0), at(13, 10), 600, { product: 'Microsoft Teams' }),
  app('explorer.exe', 'C:\\Windows\\explorer.exe', at(13, 10), at(13, 12), 120, { product: OS, signed: 'none' }),
  app('notepad.exe', 'C:\\Windows\\System32\\notepad.exe', at(13, 12), at(13, 12, 40), 40, { product: OS, signed: 'none' }),
  web('outlook.office.com', at(9, 5), 'typed'),
  web('outlook.office.com', at(9, 30)),
  web('mail.google.com', at(9, 40)),
  web('www.youtube.com', at(10, 10), 'typed'),
  web('www.bbc.co.uk', at(10, 20)),
  web('news.bbc.co.uk', at(10, 21)),
  web('some-unknown-site.example', at(10, 50)),
  { k: 'service', t: at(17, 0), event: 'stop' },
];
const s = summarizeDay(records, { rules, day });
const by = (name) => s.apps.find((a) => a.name === name);
check('totals: active 8470 s and idle 390 s (Word 3300 + 300 idle, Chrome 3480, AnyDesk 300, search 30 + 30, Teams 600 + 600, lock screen 60 idle, File Explorer 120, Notepad 40)',
  s.totals.activeSec === 8470 && s.totals.idleSec === 390, JSON.stringify(s.totals));
check('totals: first and last activity (09:02 and 13:12:40; the lock screen, all idle, does not count)', s.totals.firstActive === at(9, 2) && s.totals.lastActive === at(13, 12, 40), `${s.totals.firstActive} ${s.totals.lastActive}`);
// This day has no records 11:16–12:00 and 13:12:40–17:00 (and is not locked then): recording had stopped.
check('recording periods end at a silence of over 10 minutes (09:00–11:16, 12:00–13:12:40, the stop at 17:00); locks and sleeps',
  s.coverage.periods.map((p) => `${p.from}/${p.to}`).join(' ') === `${at(9, 0)}/${at(11, 16)} ${at(12, 0)}/${at(13, 12, 40)} ${at(17, 0)}/${at(17, 0)}`
  && s.coverage.recordedSec === 8160 + 4360 && s.coverage.locks === 1 && s.coverage.sleeps === 1, JSON.stringify(s.coverage.periods));
check('programs: sorted by active time, with names and categories', s.apps.map((a) => a.name).join('|') === 'Google Chrome|Microsoft Word|Microsoft Teams|AnyDesk|File Explorer|Notepad|Windows itself'
  && by('Google Chrome').category === 'Browsers' && by('Microsoft Word').category === 'Microsoft 365 and work tools' && by('AnyDesk').category === 'Remote access' && by('File Explorer').category === 'Windows', s.apps.map((a) => a.name).join('|'));
check('programs: Teams before and after an update is one row (1200 s, 11:06 to 13:10)', by('Microsoft Teams')?.activeSec === 1200 && by('Microsoft Teams').first === at(11, 6) && by('Microsoft Teams').last === at(13, 10) && s.apps.filter((a) => /Teams/.test(a.name)).length === 1);
check('programs: search and the lock screen are one row, "Windows itself" (30 s active, 90 s idle), not counted as programs used',
  by('Windows itself')?.windows === true && by('Windows itself').activeSec === 30 && by('Windows itself').idleSec === 90 && by('Windows itself').parts.join() === 'searchhost.exe,lockapp.exe' && s.totals.programsInFront === 6);
check('hour by hour: 09:00 has 3190 s active (58 of Word\'s 60 min), 10:00 has 3590 s (Word 110 + Chrome 3480), 12:00 only idle; the hours add up to the day',
  s.hours[9].activeSec === 3190 && s.hours[9].idleSec === 290 && s.hours[10].activeSec === 3590 && s.hours[12].activeSec === 0 && s.hours[12].idleSec === 60
  && Math.abs(s.hours.reduce((n, h) => n + h.activeSec, 0) - s.totals.activeSec) <= 2 && Math.abs(s.hours.reduce((n, h) => n + h.idleSec, 0) - s.totals.idleSec) <= 2,
  JSON.stringify(s.hours.filter((h) => h.activeSec + h.idleSec)));
check('websites grouped by site with their hosts (bbc.co.uk has 2 hosts); totals', s.websites.find((w) => w.site === 'bbc.co.uk')?.visits === 2 && s.websites.find((w) => w.site === 'bbc.co.uk')?.hosts.length === 2 && s.totals.sites === 5 && s.totals.visits === 7 && s.totals.typedVisits === 2);
check('websites by category', s.webCategories.find((c) => c.category === 'Microsoft 365 and work tools')?.amount === 2 && s.webCategories.some((c) => c.category === 'Uncategorized'));
check('no findings, security status or rule notes in the figures (old security records are ignored)', !['findings', 'security', 'notChecked', 'counts'].some((k) => k in s) && JSON.stringify(s).indexOf('firewall') === -1);
const said = summarySentences(s);
check('daily summary: active time and span, the top programs, kinds of program, websites, lock and sleep',
  said[0] === 'Active for 2 h 21 min between 09:02 and 13:12, with 7 min idle.' && said[1] === 'Most time went to Google Chrome (58 min), Microsoft Word (55 min) and Microsoft Teams (20 min).'
  && /^By kind of program: Browsers 41 %, Microsoft 365 and work tools 39 % and Communication 14 %\.$/.test(said[2])
  && said[3] === '5 websites visited (7 visits); the most visited were bbc.co.uk, office.com and google.com.' && said[4] === 'The PC was locked once and asleep once.', said.join(' / '));
check('daily summary makes no claims about intent or productivity', !/(distract|unproductive|productiv|wast|lazy|misconduct|slacking|guilty|violat|caught|suspicious|risk)/i.test(said.join(' ')));
const quiet = summarizeDay([{ k: 'service', t: at(9, 0), event: 'start' }, { k: 'service', t: at(9, 30), event: 'stop' }], { rules, day });
check('a day with recording but no use: said plainly, no made-up figures', summarySentences(quiet).join(' ') === 'No program use was recorded. No websites were visited in Chrome or Edge.' && quiet.totals.firstActive === null);

// ---- Counting visits: no duplicates, meaningful information kept (0.4.2) ----
{
  const v = (t, domain, how = 'link', extra = {}) => ({ k: 'web', t: at(...t), domain, browser: 'chrome', profile: 'Profile 10', how, ...extra });
  const recs = [
    { k: 'device', t: at(9, 0, 0), computer: 'TEST-PC' },                      // the app's start-up record, just before the service's start
    { k: 'service', t: at(9, 0, 1), event: 'start' },
    { k: 'app', from: at(9, 0, 1), to: at(9, 45, 0), exe: 'chrome.exe', product: 'Google Chrome', activeSec: 2699, idleSec: 0 },   // in use throughout
    v([9, 1, 0], 'support.portal-internal.example', 'typed'),
    v([9, 1, 1], 'support.portal-internal.example', 'link', { redirect: true }),   // a redirect on the same site: same visit
    v([9, 1, 30], 'support.portal-internal.example', 'reload'),                   // a reload: not another visit
    v([9, 1, 30], 'support.portal-internal.example', 'reload'),                   // an exact repeat: ignored
    v([9, 2, 0], 'support.portal-internal.example', 'form'),
    v([9, 40, 0], 'support.portal-internal.example', 'link'),                     // 38 min later: a new period of use
    v([9, 5, 0], 'short.link.example', 'link'),
    v([9, 5, 1], 'www.w3schools.com', 'link', { redirect: true }),                // a redirect to another site: counted
    { k: 'web', t: at(9, 6, 0), domain: 'www.ilovepdf.com', browser: 'edge', profile: 'Default', how: 'link' },
    { k: 'web', t: at(9, 6, 0), domain: 'www.ilovepdf.com', browser: 'chrome', profile: 'Profile 1', how: 'link' },   // same time, another browser: counted
    { k: 'web', t: at(9, 7, 0), domain: 'intranet', browser: 'edge', profile: 'Default', how: 'typed' },              // a one-word internal host
    { k: 'service', t: at(9, 45, 0), event: 'stop' },
  ];
  const s5 = summarizeDay(recs, { rules, day, countingFrom: at(9, 0, 0) });
  const portal = s5.websites.find((w) => w.site === 'portal-internal.example');
  check('visits: a reload, a same-site redirect and an exact repeat are not counted again (portal: 6 entries, 5 page loads → 3 visits)', portal?.visits === 3 && portal?.pageLoads === 5 && portal?.typed === 1, JSON.stringify(portal));
  check('visits: periods of use per site (portal 09:01–09:02 and 09:40)', portal?.periods.length === 2 && portal.periods[0].from === at(9, 1, 0) && portal.periods[0].to === at(9, 2, 0) && portal.periods[1].from === at(9, 40, 0), JSON.stringify(portal?.periods));
  check('visits: a redirect to another site counts for that site; the same time in two browsers counts twice',
    s5.websites.find((w) => w.site === 'w3schools.com')?.visits === 1 && s5.websites.find((w) => w.site === 'ilovepdf.com')?.visits === 2 && s5.websites.find((w) => w.site === 'ilovepdf.com')?.browsers.join() === 'chrome,edge');
  check('visits: totals count visits, with page loads kept apart', s5.totals.visits === 8 && s5.totals.pageLoads === 10, `${s5.totals.visits} visits, ${s5.totals.pageLoads} loads`);
  check('unfamiliar and internal sites are kept, as "Uncategorized"', ['portal-internal.example', 'intranet', 'link.example'].every((x) => s5.websites.find((w) => w.site === x)?.category === 'Uncategorized'));
  check('recording: the app\'s start-up record just before the service start is not a separate period', s5.coverage.periods.length === 1 && s5.coverage.periods[0].from === at(9, 0, 0), JSON.stringify(s5.coverage.periods));
  check('the time website counting starts is kept when recording was turned on that day', s5.coverage.websitesFrom === at(9, 0, 0)
    && summarizeDay(recs, { rules, day, countingFrom: '2026-11-01T08:00:00.000Z' }).coverage.websitesFrom === null);
}

// ---- What a real PC showed in Stage 5 (2026-11-12), rebuilt with made-up names ----
{
  const v = (t, domain, how, browser = 'chrome', profile = 'Default') => ({ k: 'web', t: at(...t), domain, browser, profile, how });
  const a = (from, to, exe, product, active) => ({ k: 'app', from: at(...from), to: at(...to), exe, product, path: `C:\\Program Files\\WindowsApps\\X\\${exe}`, activeSec: active, idleSec: 0 });
  const recs = [
    // Carried over from Activity Recorder: in use after midnight, locked 00:06–00:40, then no records until a start at 09:41
    // (the PC asleep without a stop record).
    a([0, 0, 0], [0, 6, 0], 'chrome.exe', 'Google Chrome', 360),
    v([0, 1, 27], 'hr.example-people.test', 'reload'),                 // a tab reloaded: the site's only entry that day
    { k: 'session', t: at(0, 6, 0), event: 'lock' },
    { k: 'session', t: at(0, 40, 36), event: 'unlock' },
    a([0, 40, 36], [0, 40, 50], 'WhatsApp.Root.exe', 'WhatsApp.Root', 14),
    { k: 'service', t: at(9, 41, 44), event: 'start' },
    { k: 'service', t: at(9, 42, 50), event: 'stop' },
    // NOTIQ: turned on at 16:32:59; Chrome opened a second profile at 16:37:58 and restored its tabs.
    { k: 'service', t: at(16, 32, 59), event: 'start' },
    a([16, 33, 0], [16, 42, 0], 'chrome.exe', 'Google Chrome', 540),
    v([16, 33, 17], 'www.searchsite.test', 'typed'), v([16, 34, 0], 'docs.searchsite.test', 'link'),
    v([16, 37, 58], 'mail.searchsite.test', 'start page', 'chrome', 'Profile 10'), v([16, 37, 58], 'drive.searchsite.test', 'start page', 'chrome', 'Profile 10'),
    v([16, 37, 58], 'chat.ai-tool.test', 'start page', 'chrome', 'Profile 10'), v([16, 37, 58], 'admin.cloud-portal.test', 'start page', 'chrome', 'Profile 10'),
    a([16, 39, 7], [16, 39, 11], 'LinkedIn.exe', 'LinkedIn', 4),
    a([16, 41, 55], [16, 41, 59], 'claude.exe', 'Claude', 4),
    { k: 'service', t: at(16, 42, 2), event: 'stop' },
  ];
  const r = summarizeDay(recs, { rules, day, countingFrom: at(16, 32, 59) });
  check('real PC: recording periods are 00:00–00:40:50 (the locked half hour included), 09:41:44–09:42:50 and 16:32:59–16:42:02, not one period across the night',
    r.coverage.periods.map((p) => `${p.from}/${p.to}`).join(' ') === `${at(0, 0)}/${at(0, 40, 50)} ${at(9, 41, 44)}/${at(9, 42, 50)} ${at(16, 32, 59)}/${at(16, 42, 2)}`, JSON.stringify(r.coverage.periods));
  const site = (x) => r.websites.find((w) => w.site === x);
  check('real PC: a site whose only entry is a reloaded tab counts as 1 visit (it showed "0 visits")', site('example-people.test')?.visits === 1, JSON.stringify(site('example-people.test')));
  check('real PC: tabs restored when Chrome opened add nothing to a site already visited (2 visits, not 4), and count once for a site not otherwise visited',
    site('searchsite.test')?.visits === 2 && site('searchsite.test')?.pageLoads === 4 && site('ai-tool.test')?.visits === 1 && site('cloud-portal.test')?.visits === 1, JSON.stringify(r.websites.map((w) => [w.site, w.visits, w.pageLoads])));
  check('real PC: WhatsApp\'s Store app is "WhatsApp" (Communication); LinkedIn is Social media; Claude is an AI tool',
    r.apps.find((x) => x.exe === 'WhatsApp.Root.exe')?.name === 'WhatsApp' && r.apps.find((x) => x.name === 'WhatsApp').category === 'Communication'
    && r.apps.find((x) => x.name === 'LinkedIn')?.category === 'Social media' && r.apps.find((x) => x.name === 'Claude')?.category === 'AI tools');
  check('real PC: the report says when it was recording', recordedText(r.coverage.periods, r.coverage.visitsWhileClosed) === 'Recorded on this PC 00:00–00:40, 09:41–09:42 and 16:32–16:42.', recordedText(r.coverage.periods, r.coverage.visitsWhileClosed));

  // 0.13.1 on the same PC: NOTIQ quit at 16:42 (insights still on), browsing went on, NOTIQ started again at 16:54 and
  // read those visits back from the history. They are websites of the day, but not time NOTIQ was recording.
  const later = [...recs,
    v([16, 49, 25], 'www.searchsite.test', 'reload'), v([16, 49, 29], 'www.university.test', 'link'), v([16, 51, 4], 'www.university.test', 'reload'),
    { k: 'service', t: at(16, 54, 58), event: 'start' },
    a([16, 55, 0], [16, 56, 30], 'chrome.exe', 'Google Chrome', 90),
    v([16, 55, 10], 'www.searchsite.test', 'link'),
    { k: 'service', t: at(16, 56, 39), event: 'stop' },
  ];
  const r2 = summarizeDay(later, { rules, day, countingFrom: at(16, 32, 59) });
  check('real PC: visits made while NOTIQ was closed are kept as websites but do not make a recording period (it showed "16:49–16:52")',
    r2.coverage.periods.length === 4 && r2.coverage.periods[3].from === at(16, 54, 58) && r2.websites.find((w) => w.site === 'university.test')?.visits === 1 && r2.coverage.visitsWhileClosed === 1,
    JSON.stringify({ periods: r2.coverage.periods, closed: r2.coverage.visitsWhileClosed }));
  check('real PC: the report says those visits were read from the history while NOTIQ was closed',
    recordedText(r2.coverage.periods, r2.coverage.visitsWhileClosed) === 'Recorded on this PC 00:00–00:40, 09:41–09:42, 16:32–16:42 and 16:54–16:56. Websites also include 1 visit made while NOTIQ was closed, read from Chrome and Edge history when it started again.',
    recordedText(r2.coverage.periods, r2.coverage.visitsWhileClosed));
}

// ---- An organisation's own category file in the data folder ----
{
  const good = join(tmp, 'own-rules');
  mkdirSync(join(good, 'rules'), { recursive: true });
  writeFileSync(join(good, 'rules', 'categories.json'), JSON.stringify({ version: 'own-1', domains: { 'Our portal': ['portal-internal.example'] }, apps: { 'Our tools': ['anydesk.exe'] } }));
  const own = loadRules(good);
  check('own category file: used instead of the bundled one', own.custom === true && own.version === 'own-1' && categoryOf('support.portal-internal.example', own.domainCats) === 'Our portal' && own.appCats.get('anydesk.exe') === 'Our tools');
  const broken = join(tmp, 'broken-rules');
  mkdirSync(join(broken, 'rules'), { recursive: true });
  writeFileSync(join(broken, 'rules', 'categories.json'), '{ broken json');
  const b = loadRules(broken);
  check('own category file: a broken one is reported and the bundled one used', b.problems.some((p) => /categories\.json/.test(p)) && b.domainCats.length > 50 && b.custom === false);
}

// ---- The analysis tool, on a made-up data folder ----
{
  const data = join(tmp, 'tool');
  const store = createStore(join(data, 'data'));
  for (const r of records) store.append(r);
  const text = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'analyze-day.mjs'), '--data', data, '--day', day], { encoding: 'utf8' });
  check('analyze-day prints the day\'s figures (no findings or security)', /Device: TEST-PC/.test(text) && /Active 2 h 21 min \(09:02–13:12\)/.test(text) && /Microsoft Teams/.test(text) && /Windows itself/.test(text) && !/Findings|security|Not checked/i.test(text), text.slice(0, 400));
  const json = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'analyze-day.mjs'), '--data', data, '--day', day, '--json'], { encoding: 'utf8' }));
  check('analyze-day --json gives the same figures', json.totals.activeSec === s.totals.activeSec && json.apps.length === s.apps.length);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} analysis checks passed (made-up days only).`);
process.exit(failed ? 1 : 0);
