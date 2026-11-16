// Website helpers: the site a host belongs to, and its category.
// (Threat lists and lookalike checks were part of Activity Recorder's security findings; NOTIQ removed them in 0.13.0.)

// Two-part endings, so that bbc.co.uk and dawn.com.pk are sites of their own. A short built-in list, not the full
// Public Suffix List (that would be a download); unknown endings fall back to the last two labels.
const TWO_PART = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.pk', 'org.pk', 'net.pk', 'edu.pk', 'gov.pk', 'com.au', 'net.au',
  'org.au', 'co.in', 'co.jp', 'com.br', 'co.za', 'com.sa', 'com.tr', 'com.cn', 'com.sg', 'com.my', 'co.nz', 'com.ae', 'co.id', 'com.mx', 'com.ar']);

export const isIp = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[') || host.includes(':');

/** The site (registrable domain) of a host: mail.google.com → google.com, news.bbc.co.uk → bbc.co.uk. */
export function siteOf(host) {
  if (isIp(host)) return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  return TWO_PART.has(parts.slice(-2).join('.')) ? parts.slice(-3).join('.') : parts.slice(-2).join('.');
}

const under = (host, domain) => host === domain || host.endsWith(`.${domain}`);

/** The category of a host (longest matching entry), or 'Uncategorized'. */
export function categoryOf(host, domainCats) {
  for (const [d, cat] of domainCats) if (under(host, d)) return cat;
  return 'Uncategorized';
}
