// A made-up but realistic working day of activity records, for tests and for the demonstration (so a presentation
// never shows anyone's real activity). Every name, program and site is invented or generic.
//   sampleDay('2026-11-12') → records (local times on that day)
import { domainToASCII } from 'node:url';

const W = (exe, product, company, path, extra = {}) => ({ exe, product, company, signer: company, signed: 'valid', path, ...extra });
const APPS = {
  outlook: W('OUTLOOK.EXE', 'Microsoft Outlook', 'Microsoft Corporation', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE'),
  teams: W('ms-teams.exe', 'Microsoft Teams', 'Microsoft Corporation', 'C:\\Program Files\\WindowsApps\\MSTeams_8wekyb3d8bbwe\\ms-teams.exe'),
  word: W('WINWORD.EXE', 'Microsoft Word', 'Microsoft Corporation', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE'),
  excel: W('EXCEL.EXE', 'Microsoft Excel', 'Microsoft Corporation', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\EXCEL.EXE'),
  edge: W('msedge.exe', 'Microsoft Edge', 'Microsoft Corporation', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'),
  chrome: W('chrome.exe', 'Google Chrome', 'Google LLC', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'),
  code: W('Code.exe', 'Visual Studio Code', 'Microsoft Corporation', '%USERPROFILE%\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'),
  explorer: { exe: 'explorer.exe', product: 'Microsoft Windows', company: 'Microsoft Corporation', signed: 'none', path: 'C:\\Windows\\explorer.exe' },
  anydesk: W('AnyDesk.exe', 'AnyDesk', 'philandro Software GmbH', '%USERPROFILE%\\Downloads\\AnyDesk.exe'),
  viewer: { exe: 'invoice_viewer.exe', path: '%USERPROFILE%\\Downloads\\invoice_viewer.exe', signed: 'none' },
  search: { exe: 'SearchHost.exe', product: 'Microsoft® Windows® Operating System', company: 'Microsoft Corporation', signed: 'none', path: 'C:\\Windows\\SystemApps\\MicrosoftWindows.Client.CBS_cw5n1h2txyewy\\SearchHost.exe' },
  lock: { exe: 'LockApp.exe', product: 'Microsoft® Windows® Operating System', company: 'Microsoft Corporation', signed: 'none', path: 'C:\\Windows\\SystemApps\\Microsoft.LockApp_cw5n1h2txyewy\\LockApp.exe' },
  // Teams after an update: a new folder, the same program (one row in the report).
  teams2: W('ms-teams.exe', 'Microsoft Teams', 'Microsoft Corporation', 'C:\\Program Files\\WindowsApps\\MSTeams_25290_x64__8wekyb3d8bbwe\\ms-teams.exe'),
};

// [start, end, app, idle seconds] in local time
const BLOCKS = [
  ['08:57', '09:25', 'outlook', 0], ['09:25', '09:58', 'teams', 120], ['09:58', '10:40', 'word', 0], ['10:40', '11:05', 'edge', 0],
  ['11:05', '11:12', 'anydesk', 0], ['11:12', '11:50', 'excel', 240], ['11:50', '12:30', 'chrome', 0], ['12:30', '12:58', 'outlook', 600],
  ['12:58', '13:00', 'lock', 120], ['13:42', '14:30', 'code', 0], ['14:30', '15:15', 'teams2', 0], ['15:15', '15:19', 'explorer', 0], ['15:19', '15:20', 'search', 0], ['15:20', '16:10', 'word', 300],
  ['16:10', '16:45', 'edge', 0], ['16:45', '17:20', 'outlook', 0], ['17:20', '17:35', 'excel', 0],
];

// [time, domain, how, extra]
const VISITS = [
  ['09:01', 'outlook.office.com', 'typed'], ['09:03', 'login.microsoftonline.com', 'link'], ['09:20', 'teams.microsoft.com', 'link'],
  ['10:02', 'contoso.sharepoint.com', 'link'], ['10:41', 'lms.example.test', 'typed'], ['10:43', 'lms.example.test', 'link'],
  ['10:47', 'www.youtube.com', 'link'], ['10:52', 'learn.microsoft.com', 'link'], ['10:58', 'www.google.com', 'typed'],
  ['11:51', 'www.google.com', 'typed'], ['11:52', 'stackoverflow.com', 'link'], ['11:58', 'github.com', 'link'],
  ['12:04', 'news.example-daily.test', 'link'], ['12:06', 'www.example-shop.test', 'link', { redirect: true }],
  ['12:08', 'www.bbc.co.uk', 'typed'], ['12:15', 'www.dawn.com', 'link'], ['12:22', 'www.linkedin.com', 'link'],
  ['13:44', 'chatgpt.com', 'typed'], ['13:50', 'chatgpt.com', 'link'], ['14:05', 'docs.python.org', 'link'],
  ['14:40', 'outlook.office.com', 'link'], ['16:11', domainToASCII('münchen-reisen.test'), 'link'], ['16:13', 'www.paypal.com', 'typed'],
  ['16:20', 'drive.google.com', 'link'], ['16:25', 'www.wetransfer.com', 'link'], ['16:31', 'mail.google.com', 'link'],
  ['16:40', 'www.daraz.pk', 'link'], ['17:22', 'outlook.office.com', 'link'],
];

export function sampleDay(day, { computer = 'DEMO-LT-0042', user = 'demo.user' } = {}) {
  const [y, m, d] = day.split('-').map(Number);
  const at = (hm, s = 0) => { const [h, mi] = hm.split(':').map(Number); return new Date(y, m - 1, d, h, mi, s).getTime(); };
  const iso = (ms) => new Date(ms).toISOString();
  const recs = [];
  recs.push({ k: 'service', t: iso(at('08:55')), event: 'start', version: '0.3.0' });
  recs.push({ k: 'device', t: iso(at('08:55')), computer, user, os: 'Windows 11 Pro (build 26200, 25H2)', version: '0.3.0' });
  for (const p of ['explorer', 'outlook', 'teams', 'edge']) recs.push({ k: 'proc', t: iso(at('08:56')), event: 'running', ...APPS[p] });
  for (const [from, to, app, idle] of BLOCKS) {
    // Written in parts of up to 5 minutes, as the service does.
    for (let t = at(from); t < at(to); t += 300000) {
      const end = Math.min(at(to), t + 300000);
      const len = (end - t) / 1000;
      const share = len / ((at(to) - at(from)) / 1000);
      recs.push({ k: 'app', from: iso(t), to: iso(end), ...APPS[app], activeSec: Math.round((len - idle * share) * 10) / 10, idleSec: Math.round(idle * share * 10) / 10 });
    }
  }
  recs.push({ k: 'proc', t: iso(at('11:06')), event: 'start', ...APPS.anydesk });
  recs.push({ k: 'proc', t: iso(at('11:13')), event: 'end', exe: APPS.anydesk.exe, path: APPS.anydesk.path });
  recs.push({ k: 'proc', t: iso(at('16:27')), event: 'start', ...APPS.viewer });
  recs.push({ k: 'proc', t: iso(at('16:29')), event: 'end', exe: APPS.viewer.exe, path: APPS.viewer.path });
  recs.push({ k: 'session', t: iso(at('12:58')), event: 'lock' });
  recs.push({ k: 'session', t: iso(at('13:42')), event: 'unlock' });
  for (const [t, domain, how, extra] of VISITS) recs.push({ k: 'web', t: iso(at(t, 7)), domain, browser: /^(outlook|teams|contoso|login)/.test(domain) ? 'edge' : 'chrome', profile: 'Default', how, ...(extra ?? {}) });
  recs.push({ k: 'service', t: iso(at('17:40')), event: 'stop' });
  return recs.sort((a, b) => Date.parse(a.t ?? a.from) - Date.parse(b.t ?? b.from));
}
