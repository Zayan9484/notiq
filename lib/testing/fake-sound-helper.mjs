// Stand-in for NotiqAudio.exe in automated tests (CUENOTE_AUDIO_HELPER): the same output format, but a steady
// 440 Hz tone instead of the PC's real sound, so tests never record anything on the PC.
//   Output: "CUENOTE-AUDIO 48000\n", then mono 32-bit float samples at 48 kHz in real time; stops when stdin closes.
const RATE = 48000;
process.stdout.write(`CUENOTE-AUDIO ${RATE}\n`);
const t0 = Date.now();
let written = 0;
const timer = setInterval(() => {
  const due = Math.floor(((Date.now() - t0) / 1000) * RATE);
  if (due <= written) return;
  const n = due - written;
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = 0.3 * Math.sin((2 * Math.PI * 440 * (written + i)) / RATE);
  written = due;
  process.stdout.write(Buffer.from(f.buffer));
}, 20);
process.stdin.on('data', () => {});
process.stdin.on('end', () => { clearInterval(timer); process.exit(0); });
