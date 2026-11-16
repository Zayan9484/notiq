// NOTIQ's recording setup ("New session"): what kind of notes, which window or screen, the microphone and speakers,
// and (under Advanced) the batch length and video-only screenshots. Starting hands the choice to the notes window.
const $ = (id) => document.getElementById(id);
let chosen = null;
const mode = () => document.querySelector('input[name="mode"]:checked').value;

function renderConsent() {
  const meeting = mode() === 'meeting';
  $('consent-mic').hidden = !$('mic').checked;
  $('consent-frames').hidden = meeting;
  $('consent-cues').hidden = !meeting || !$('speakers').checked;
  for (const el of document.querySelectorAll('.meeting-only')) el.hidden = !meeting;
  for (const el of document.querySelectorAll('.screen-only')) el.hidden = meeting;
  // Learn more: the full explanation, for what is chosen.
  $('more-mic').hidden = !$('mic').checked;
  $('more-frames').hidden = meeting;
  $('more-cues').hidden = !meeting || !$('speakers').checked;
  $('help-visible').hidden = meeting && !$('speakers').checked;
  renderAdvanced();
}
function renderAdvanced() {
  const batch = $('batch').selectedOptions[0]?.textContent ?? '';
  const parts = [`Notes every ${batch}`];
  if (mode() !== 'meeting') parts.push($('video-only').checked ? 'just the video' : 'whole window');
  $('advanced-summary').textContent = parts.join(' · ');
}
function renderStart(ready) {
  $('start').disabled = !chosen || !ready;
  $('start-hint').textContent = !ready ? 'Add a Gemini key to start.' : chosen ? `Recording ${chosen.kind === 'screen' ? 'the whole screen' : 'one window'}.` : 'Choose a window to start.';
}
$('batch').addEventListener('change', renderAdvanced);
$('video-only').addEventListener('change', renderAdvanced);
$('consent-toggle').addEventListener('click', () => {
  const open = $('consent-more').hidden;
  $('consent-more').hidden = !open;
  $('consent-toggle').setAttribute('aria-expanded', String(open));
  $('consent-toggle').textContent = open ? 'Show less' : 'Learn more';
});
for (const r of document.querySelectorAll('input[name="mode"]')) {
  r.addEventListener('change', () => { $('mic').checked = mode() === 'meeting'; renderConsent(); });
}
$('mic').addEventListener('change', renderConsent);
$('speakers').addEventListener('change', renderConsent);

async function checkKey() {
  const status = await fetch('/api/ai/status').then((r) => r.json()).catch(() => ({ ready: false }));
  $('key-box').hidden = !!status.ready;
  renderStart(!!status.ready);
  return status.ready;
}
$('key-save').addEventListener('click', async () => {
  try {
    await window.cuenote.saveSettings({ key: $('key').value });
    $('key-msg').textContent = 'Saved.';
    $('key').value = '';
    await checkKey();
  } catch (err) {
    $('key-msg').textContent = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
});

async function loadSources() {
  const sources = await window.cuenote.sources();
  const box = $('sources');
  box.replaceChildren();
  if (!sources.length) box.innerHTML = '<p class="small">No windows found. Open the meeting or video first, then Refresh.</p>';
  // Windows first (the usual choice), then whole screens.
  for (const s of [...sources.filter((x) => x.kind === 'window'), ...sources.filter((x) => x.kind === 'screen')]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `src ${s.kind}`;
    b.setAttribute('role', 'option');
    b.setAttribute('aria-pressed', 'false');
    b.dataset.id = s.id;
    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (s.thumbnail) thumb.style.backgroundImage = `url("${s.thumbnail}")`;
    else thumb.textContent = s.kind === 'screen' ? 'Whole screen' : 'Window';
    const name = document.createElement('div');
    name.className = 'name';
    if (s.icon) { const i = document.createElement('img'); i.src = s.icon; i.alt = ''; name.append(i); }
    const label = document.createElement('span');
    label.textContent = s.kind === 'screen' ? `Whole screen: ${s.name}` : s.name;
    name.append(label);
    b.title = label.textContent;
    const badge = Object.assign(document.createElement('span'), { className: 'badge', innerHTML: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' });
    b.append(thumb, name, badge);
    b.addEventListener('click', () => {
      chosen = s;
      for (const x of box.querySelectorAll('.src')) x.setAttribute('aria-pressed', String(x === b));
      checkKey();
    });
    box.append(b);
  }
}

$('start').addEventListener('click', async () => {
  if (!chosen || $('start').disabled) return;
  $('start').disabled = true;
  $('start-label').textContent = 'Starting…';
  const batchSec = Number($('batch').value);
  const meeting = mode() === 'meeting';
  await window.cuenote.saveSettings({ batchSec, ...(meeting ? { yourName: $('you').value.trim(), speakerView: $('speakers').checked } : { videoOnly: $('video-only').checked }) });
  await window.cuenote.start({ sourceId: chosen.id, sourceName: chosen.name, sourceKind: chosen.kind, mode: mode(), mic: $('mic').checked, batchSec,
    ...(meeting ? { speakerView: $('speakers').checked, you: $('you').value.trim() } : { videoOnly: $('video-only').checked }) });
});
$('cancel').addEventListener('click', () => window.close());
$('refresh').addEventListener('click', () => { chosen = null; loadSources().then(checkKey); });

(async () => {
  const settings = await window.cuenote.settings();
  $('batch').value = String([30, 60, 120, 180, 300].includes(settings.batchSec) ? settings.batchSec : 60);
  $('mic').checked = mode() === 'meeting';
  $('speakers').checked = settings.speakerView !== false;
  $('video-only').checked = settings.videoOnly !== false;
  $('you').value = settings.yourName ?? '';
  renderConsent();
  await loadSources();
  await checkKey();
  document.body.dataset.ready = 'true';
})().catch((err) => { $('error').textContent = err.message; });
