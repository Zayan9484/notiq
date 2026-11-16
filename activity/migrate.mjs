// Brings the standalone Activity Recorder (0.1.0-0.4.2) into NOTIQ, once:
//   1. its own uninstaller (ActivityRecorder.exe --uninstall --keep-data) quits the running copy and removes its
//      shortcuts, start-with-Windows entry, Settings › Apps entry and program folder (its records stay);
//   2. NOTIQ waits for the uninstaller to finish: it hands over to a second copy of itself, which removes the program
//      folder and writes a last line to its log in the data folder (0.13.0 found this on a real PC: without waiting,
//      that line made a new "Activity Recorder\logs" folder after the data had moved);
//   3. its data folder (%LOCALAPPDATA%\Activity Recorder: records, reports, browser-history position, consent) is moved to
//      NOTIQ's activity folder with one rename on the same disk: nothing is copied or deleted.
// If NOTIQ already has activity records, the old folder is left where it is (nothing is merged or overwritten), except
// a folder that holds only the uninstaller's log: its lines are kept in NOTIQ's activity logs and the folder removed.
// Tests point it elsewhere: CUENOTE_RECORDER_INSTALL_DIR and CUENOTE_RECORDER_DATA (and the old app's own RECORDER_* settings).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export function activityRecorderPaths(local, env = process.env) {
  const install = env.CUENOTE_RECORDER_INSTALL_DIR ?? join(local, 'Programs', 'Activity Recorder');
  return { install, exe: join(install, 'ActivityRecorder.exe'), data: env.CUENOTE_RECORDER_DATA ?? join(local, 'Activity Recorder') };
}

/** Every file under a folder, as paths relative to it. */
function filesIn(dir) {
  const out = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else out.push(relative(dir, p)); } };
  try { walk(dir); } catch { /* gone meanwhile */ }
  return out;
}
/** A data folder holding nothing but the uninstaller's log (logs\app.log). */
const onlyUninstallLog = (dir) => { const f = filesIn(dir); return f.length <= 1 && f.every((p) => /^logs[\\/]app\.log$/i.test(p)); };

/** Whether there is a standalone Activity Recorder install or data folder to bring in (cheap: file checks only). */
export function activityRecorderWaiting(local, env = process.env) {
  const p = activityRecorderPaths(local, env);
  return existsSync(p.exe) || existsSync(p.data);
}

/** Waits (at most limitMs) until the uninstaller's second copy has finished: the program folder gone and no
 *  ActivityRecorder.exe running. */
function waitForUninstaller(p, limitMs) {
  const end = Date.now() + limitMs;
  const running = () => /ActivityRecorder\.exe/i.test(spawnSync('tasklist', ['/FI', 'IMAGENAME eq ActivityRecorder.exe', '/NH'], { encoding: 'utf8', windowsHide: true }).stdout ?? '');
  while (Date.now() < end) {
    if (!existsSync(p.exe) && !running()) return true;
    spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { windowsHide: true });   // a short pause without busy waiting
  }
  return false;
}

export function migrateActivityRecorder({ local, activityDir, env = process.env, log = () => {}, waitMs = 30000 }) {
  const p = activityRecorderPaths(local, env);
  if (!existsSync(p.exe) && !existsSync(p.data)) return null;
  const result = { uninstalled: null, moved: null };
  if (existsSync(p.exe)) {
    const r = spawnSync(p.exe, ['--uninstall', '--keep-data'], { windowsHide: true, timeout: 60000, env });
    result.uninstalled = r.status === 0;
    result.finished = waitForUninstaller(p, waitMs);
  }
  if (existsSync(p.data)) {
    const hasData = existsSync(join(activityDir, 'data')) && readdirSync(join(activityDir, 'data')).length > 0;
    if (hasData || existsSync(join(activityDir, 'consent.json'))) {
      if (onlyUninstallLog(p.data)) {
        // Left by an earlier move (the uninstaller's last line came after it): keep the line, remove the folder.
        try {
          const file = join(p.data, 'logs', 'app.log');
          const lines = existsSync(file) ? readFileSync(file, 'utf8') : '';
          mkdirSync(join(activityDir, 'logs'), { recursive: true });
          if (lines) appendFileSync(join(activityDir, 'logs', 'activity-recorder-uninstall.log'), lines.endsWith('\n') ? lines : `${lines}\n`);
          rmSync(p.data, { recursive: true, force: true });
          result.moved = 'tidied: the uninstaller\'s leftover log folder';
        } catch (err) {
          result.moved = `leftover log folder not tidied (${err.code ?? err.message})`;
        }
      } else {
        result.moved = 'kept: NOTIQ already has activity records';
      }
    } else {
      try {
        mkdirSync(dirname(activityDir), { recursive: true });
        rmSync(activityDir, { recursive: true, force: true });
        renameSync(p.data, activityDir);
        result.moved = true;
      } catch (err) {
        result.moved = `not moved (${err.code ?? err.message}); tried again at the next start`;
      }
    }
  }
  log('activity', `Activity Recorder brought into NOTIQ: uninstalled ${result.uninstalled}${result.finished === false ? ' (uninstaller still busy after 30 s)' : ''}, data ${result.moved}`);
  return result;
}
