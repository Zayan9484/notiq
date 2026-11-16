// Settings and locations for NOTIQ's activity service (activity/, built as Activity Recorder until 0.4.2). The module keeps
// its own code, rules and data folder; it reads only NOTIQ's version from the app's package.json.
//   NOTIQ_ACTIVITY_DATA           data folder (default %LOCALAPPDATA%\NOTIQ\activity)
//   NOTIQ_ACTIVITY_CONFIG         JSON that overrides config/defaults.json (tests use short intervals)
//   NOTIQ_ACTIVITY_BROWSER_ROOTS  JSON list of { browser, dir } "User Data" folders (tests point it at sample data,
//                               so a test never reads the real browser history)
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');   // activity/
export const VERSION = JSON.parse(readFileSync(join(ROOT, '..', 'package.json'), 'utf8')).version;   // NOTIQ's version
export const DEFAULTS = Object.freeze(JSON.parse(readFileSync(join(ROOT, 'config', 'defaults.json'), 'utf8')));

const localAppData = (env) => env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');

export function loadConfig(env = process.env) {
  const extra = env.NOTIQ_ACTIVITY_CONFIG ? JSON.parse(env.NOTIQ_ACTIVITY_CONFIG) : {};
  const cfg = { ...DEFAULTS };
  for (const [k, v] of Object.entries(extra)) {
    if (!(k in DEFAULTS)) continue;
    if (typeof DEFAULTS[k] === 'number' && typeof v === 'number' && v >= 0) cfg[k] = v;
    if (k === 'reportAt' && typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)) cfg[k] = v;
  }
  return cfg;
}

export function dataDir(env = process.env) {
  return env.NOTIQ_ACTIVITY_DATA || join(localAppData(env), 'NOTIQ', 'activity');
}

/** The browsers whose history is read: Chrome and Edge, every profile. */
export function browserRoots(env = process.env) {
  if (env.NOTIQ_ACTIVITY_BROWSER_ROOTS) {
    const list = JSON.parse(env.NOTIQ_ACTIVITY_BROWSER_ROOTS);
    return list.filter((r) => r && typeof r.browser === 'string' && typeof r.dir === 'string');
  }
  const local = localAppData(env);
  return [
    { browser: 'chrome', dir: join(local, 'Google', 'Chrome', 'User Data') },
    { browser: 'edge', dir: join(local, 'Microsoft', 'Edge', 'User Data') },
  ];
}
