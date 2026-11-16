// The floating NOTIQ button: click to start (opens the picker) or, while taking notes, show them; drag to move.
// While taking notes it shows the time and Pause/Resume, Stop and Notes.
const $ = (id) => document.getElementById(id);
const fmt = (sec) => { const s = Math.max(0, Math.floor(sec)); const h = Math.floor(s / 3600); const mm = String(Math.floor(s / 60) % 60).padStart(2, '0'); const ss = String(s % 60).padStart(2, '0'); return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`; };
let status = { recording: false, paused: false, elapsed: 0, finishing: false };

function render() {
  const w = $('wrap');
  w.className = 'wrap';
  if (status.recording) w.classList.add('recording');
  if (status.paused) w.classList.add('paused');
  if (status.finishing && !status.recording) w.classList.add('finishing');
  $('time').textContent = status.finishing && !status.recording ? 'Saving…' : status.paused ? 'Paused' : fmt(status.elapsed);
  $('pause-icon').setAttribute('d', status.paused ? 'M3 2l7 4-7 4z' : 'M3 2h2v8H3zM7 2h2v8H7z');
  $('pause').title = status.paused ? 'Resume notes' : 'Pause notes';
  $('pause').setAttribute('aria-label', $('pause').title);
  $('main').title = status.recording ? 'NOTIQ is taking notes: click to show them (drag to move)' : 'NOTIQ: click to start capturing a window or meeting (drag to move)';
}
window.cuenote.onStatus((s) => { status = s; render(); });

// Drag the button around the screen; a press without moving is a click. While the button is held, the app keeps the
// button under the pointer (it follows the pointer itself, so a quick drag cannot slip off the small button).
let pressed = false;
$('main').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  pressed = true;
  try { $('main').setPointerCapture(e.pointerId); } catch { /* the app follows the pointer anyway */ }
  window.cuenote.dragBubble('start');
});
const release = async () => {
  if (!pressed) return;
  pressed = false;
  const moved = await window.cuenote.dragBubble('end');
  if (!moved) window.cuenote.control(status.recording ? 'notes' : 'picker');
};
$('main').addEventListener('pointerup', release);
$('main').addEventListener('lostpointercapture', () => { if (pressed) release(); });
$('pause').addEventListener('click', () => window.cuenote.control(status.paused ? 'resume' : 'pause'));
$('stop').addEventListener('click', () => window.cuenote.control('stop'));
$('show').addEventListener('click', () => window.cuenote.control('notes'));
render();
