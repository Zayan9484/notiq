// Builds the original demo lesson video locally, with no downloads:
//  1. Windows speech synthesis (System.Speech) narrates each scene to WAV.
//  2. Headless Chrome draws the scenes on a canvas and records canvas + narration with MediaRecorder.
//  3. The WebM gets a Duration header so browsers can show a seek bar, and narration.vtt is written.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { setWebmDuration } from '../lib/webm.mjs';
import { formatVttTime } from '../lib/time.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lesson = JSON.parse(readFileSync(join(root, 'content', 'demo-lesson', 'lesson.json'), 'utf8'));
const outDir = join(root, 'generated', 'demo-lesson');
mkdirSync(outDir, { recursive: true });
const NARRATION_LEAD = 0.5; // seconds of silence at the start of each scene

// 1. Narration
// `speech` optionally overrides pronunciation (e.g. "I T"); captions always use `narration`.
const jobs = lesson.scenes.map((s) => ({ text: s.speech ?? s.narration, path: join(outDir, `narration-${s.id}.wav`) }));
writeFileSync(join(outDir, 'narration-jobs.json'), JSON.stringify(jobs));
const ps = `
Add-Type -AssemblyName System.Speech
$jobs = Get-Content -Raw -LiteralPath '${join(outDir, 'narration-jobs.json')}' | ConvertFrom-Json
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $s.SelectVoice('Microsoft Zira Desktop') } catch {}
$s.Rate = 1
foreach ($j in $jobs) { $s.SetOutputToWaveFile($j.path); $s.Speak($j.text) }
$s.Dispose()`;
execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });

const wavDuration = (buf) => {
  const byteRate = buf.readUInt32LE(28);
  let off = 12;
  while (off < buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') return size / byteRate;
    off += 8 + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
};

const audio = [];
const cues = [];
for (const [i, s] of lesson.scenes.entries()) {
  const wav = readFileSync(jobs[i].path);
  const dur = wavDuration(wav);
  const slot = s.end - s.start - NARRATION_LEAD;
  if (dur > slot) throw new Error(`Narration for ${s.id} is ${dur.toFixed(1)}s but the scene allows ${slot.toFixed(1)}s`);
  audio.push(wav.toString('base64'));
  cues.push({ start: s.start + NARRATION_LEAD, end: s.start + NARRATION_LEAD + dur, text: s.narration });
  console.log(`narration ${s.id}: ${dur.toFixed(2)}s`);
}
writeFileSync(join(outDir, 'narration.vtt'),
  'WEBVTT\n\n' + cues.map((c, i) => `${i + 1}\n${formatVttTime(c.start)} --> ${formatVttTime(c.end)}\n${c.text}\n`).join('\n'));

// 2. Record
const chrome = await launchChrome();
try {
  const page = await chrome.newPage({ width: 1280, height: 720 });
  await page.goto('data:text/html,' + encodeURIComponent('<body style="margin:0;background:#000"><canvas id="c" width="1280" height="720"></canvas></body>'));
  await page.eval(readFileSync(join(root, 'scripts', 'demo-scenes.js'), 'utf8'));
  console.log(`recording ${lesson.durationSec}s in real time...`);
  const result = await page.eval(`recordLesson(${JSON.stringify(lesson)}, ${JSON.stringify(audio)}, ${NARRATION_LEAD})`);
  if (!result?.base64) throw new Error('Recording failed: ' + JSON.stringify(result) + '\n' + page.consoleLines.join('\n'));
  const webm = setWebmDuration(Buffer.from(result.base64, 'base64'), lesson.durationSec * 1000);
  writeFileSync(join(outDir, 'lesson.webm'), webm);
  console.log(`wrote generated/demo-lesson/lesson.webm (${(webm.length / 1e6).toFixed(2)} MB, ${result.mimeType})`);

  // Poster frame for the player and for future frame-based note generation.
  writeFileSync(join(outDir, 'poster.png'), Buffer.from(await page.eval(`posterFrame(${JSON.stringify(lesson)})`), 'base64'));
} finally {
  await chrome.close();
}
