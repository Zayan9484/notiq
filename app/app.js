import { createNotesApi, downloadBlob } from '/shared/notes-api.js';
import { bindManualNotesUI, createManualNotes, videoElementPlayer } from '/shared/manual-notes.js';
import { createNotesDocView } from '/shared/notes-doc.js';
import { createPlaybackBar, videoElementControls } from '/shared/playback-bar.js';
import { renderMermaid } from '/shared/diagram.js';
import { fmt } from '/shared/format.js';
import { loadMode, localNotesStore, saveMode } from './learner-notes.js';

const LESSON_ID = 'demo-loaner-laptop';
// ?notes=saved-gemini replays the notes saved from the approved live Gemini run (local file, no AI request).
const NOTES_PROVIDER = new URLSearchParams(location.search).get('notes') === 'saved-gemini' ? 'saved-gemini' : undefined;
const MODE_NAMES = { manual: 'Write my own notes', ai: 'AI notes' };
const $ = (id) => document.getElementById(id);
const video = $('video');
const api = createNotesApi();

const state = {
  lesson: null,
  mode: null,
  filter: 'all',
  doc: null,              // AI study notes (demo or saved replay), loaded when AI mode is chosen
  revealedUntil: 0,
  diagramRendered: false,
};

// ---- Playback bar ---------------------------------------------------------------
const controls = videoElementControls(video);
const bar = createPlaybackBar($('playback-bar'), controls);
for (const ev of ['play', 'pause', 'ratechange', 'volumechange', 'loadedmetadata']) video.addEventListener(ev, () => bar.update(controls.state()));

// ---- Frames for sections that came without a screenshot -------------------------
// Captured locally from a hidden copy of the same video; nothing is sent anywhere.
let frameVideo = null;
let frameQueue = Promise.resolve();
function frameFor(section) {
  const pointTimes = section.points.map((p) => p.t).filter(Number.isFinite);
  const at = pointTimes.length ? Math.max(...pointTimes) + 1.5 : section.t + 2;
  frameQueue = frameQueue.then(() => new Promise((resolve) => {
    if (!frameVideo) {
      frameVideo = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', src: video.currentSrc || video.src });
    }
    const grab = () => {
      frameVideo.addEventListener('seeked', () => {
        const c = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
        c.getContext('2d').drawImage(frameVideo, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.72));
      }, { once: true });
      frameVideo.currentTime = Math.min(at, (frameVideo.duration || at) - 0.1);
    };
    if (frameVideo.readyState >= 1) grab();
    else frameVideo.addEventListener('loadedmetadata', grab, { once: true });
    setTimeout(() => resolve(null), 5000);
  }));
  return frameQueue;
}

// ---- Notes document ----------------------------------------------------------------
const docView = createNotesDocView($('notes-doc'), { onSeek: (t) => manual.seek(t), frameFor });

const manual = createManualNotes({
  player: videoElementPlayer(video),
  store: localNotesStore(LESSON_ID),
  onChange: () => manualUI.render(),
});
const manualUI = bindManualNotesUI(manual, { onRender: () => { renderDoc(); updateExportSummary(); } });

function aiSections() {
  if (state.mode !== 'ai' || !state.doc) return [];
  return state.doc.sections.filter((s) => s.t <= state.revealedUntil + 0.05);
}

function renderDoc() {
  if (!state.mode) return;
  const now = video.currentTime;
  state.revealedUntil = Math.max(state.revealedUntil, now);
  const status = [];
  if (state.mode === 'ai' && state.doc) {
    const next = state.doc.sections.find((s) => s.t > state.revealedUntil + 0.05);
    status.push(next
      ? { kind: 'watching', text: `Watching with you · next notes at ${fmt(next.t)}`, countdown: Math.max(0, Math.ceil(next.t - now)) }
      : { kind: 'idle', text: 'All notes for this lesson are written.' });
  }
  docView.render({
    sections: aiSections(),
    learnerNotes: manual.state.notes,
    filter: state.mode === 'manual' ? 'mine' : state.filter,
    status,
    activeT: now,
    follow: !video.paused,
    empty: state.mode === 'manual' ? 'No notes yet. Write one below at any moment; the video pauses while you type.' : '',
  });
  if (state.mode === 'ai' && state.doc?.diagram && state.revealedUntil + 0.05 >= state.doc.diagram.revealAt) showDiagram();
}

async function showDiagram() {
  if (state.diagramRendered) return;
  state.diagramRendered = true;
  const { diagram } = state.doc;
  $('diagram-card').hidden = false;
  $('diagram-title').textContent = diagram.title;
  $('diagram-source').textContent = diagram.source;
  try {
    await renderMermaid($('diagram'), diagram.source);
  } catch (err) {
    $('diagram').textContent = `Diagram could not be rendered: ${err.message}`;
  }
}

// ---- Modes and exports -------------------------------------------------------

async function setMode(mode) {
  if (manual.state.draft) await manual.cancel();
  state.mode = mode;
  saveMode(LESSON_ID, mode);
  $('mode-picker').hidden = true;
  $('take-notes').setAttribute('aria-expanded', 'false');
  $('notes-panel').hidden = false;
  $('mode-name').textContent = MODE_NAMES[mode];
  $('doc-filter').hidden = mode !== 'ai';
  $('notes-label').hidden = mode !== 'ai';
  $('diagram-card').hidden = mode !== 'ai' || !state.diagramRendered;
  if (mode === 'ai' && !state.doc) {
    $('notes-label').textContent = 'Loading notes…';
    try {
      state.doc = await api.fetchNotes(LESSON_ID, NOTES_PROVIDER);
      $('notes-label').textContent = state.doc.generatedBy.label;
    } catch (err) {
      $('notes-label').textContent = err.message;
    }
  }
  renderDoc();
  updateExportSummary();
}

function setFilter(filter) {
  state.filter = filter;
  document.querySelectorAll('#doc-filter [data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  renderDoc();
}

function buildExportDoc() {
  const ai = state.mode === 'ai' ? state.doc : null;
  return {
    lessonId: state.lesson.id,
    title: state.lesson.title,
    generatedBy: ai?.generatedBy ?? null,
    // Exports carry the full lesson notes, with any frames captured locally for the screen.
    sections: (ai?.sections ?? []).map((s) => {
      const src = s.frame?.src ?? docView.frameFor(s.id);
      return src ? { ...s, frame: { t: s.frame?.t ?? s.t, src } } : s;
    }),
    diagram: ai?.diagram ?? null,
    learnerNotes: manual.state.notes,
  };
}

function updateExportSummary() {
  const n = manual.state.notes.length;
  const parts = [];
  if (n) parts.push(`${n} note${n === 1 ? '' : 's'} by you`);
  if (state.mode === 'ai' && state.doc) {
    const { generatedBy, diagram } = state.doc;
    const kind = generatedBy.replay ? 'saved Gemini notes' : generatedBy.simulated ? 'demo AI notes' : 'AI notes';
    parts.push(diagram ? `${kind} + diagram` : kind);
  }
  $('export-summary').textContent = parts.length ? `Export ${parts.join(' and ')}:` : 'Add a note to export.';
  document.querySelectorAll('[data-export]').forEach((b) => { b.disabled = !parts.length; });
}

async function onExport(format, button) {
  const status = $('export-status');
  button.disabled = true;
  status.textContent = `Preparing ${button.textContent} export…`;
  try {
    const { blob, filename } = await api.exportNotes(buildExportDoc(), format);
    downloadBlob(blob, filename);
    status.textContent = `Downloaded ${filename}`;
  } catch (err) {
    status.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

async function init() {
  const [lesson, aiInfo] = await Promise.all([api.fetchLesson(LESSON_ID), api.fetchAiProviderInfo(NOTES_PROVIDER)]);
  state.lesson = lesson;
  $('lesson-title').textContent = lesson.title;
  $('lesson-subtitle').textContent = lesson.subtitle;
  video.src = lesson.video;
  video.poster = lesson.video.replace(/[^/]+$/, 'poster.png');
  $('captions').src = lesson.captions;
  // The AI option is labeled while its notes are a demo or a saved replay rather than live generation.
  $('ai-choice-label').textContent = aiInfo.replay ? 'Saved Gemini notes — replay of the 2026-11-03 run, no new AI request' : aiInfo.label ?? '';
  $('ai-choice-label').hidden = !(aiInfo.simulated || aiInfo.replay);
  if (aiInfo.replay) {
    document.querySelector('[data-filter="ai"]').textContent = 'Saved Gemini notes';
    document.querySelector('.badge-demo').textContent = 'Replay · saved Gemini notes';
  }

  const startAt = Number(new URLSearchParams(location.search).get('t'));
  if (startAt > 0) video.addEventListener('loadedmetadata', () => { video.currentTime = startAt; }, { once: true });

  $('take-notes').addEventListener('click', () => {
    const open = $('mode-picker').hidden;
    $('mode-picker').hidden = !open;
    $('take-notes').setAttribute('aria-expanded', String(open));
  });
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  document.querySelectorAll('#doc-filter [data-filter]').forEach((b) => b.addEventListener('click', () => setFilter(b.dataset.filter)));
  document.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', () => onExport(b.dataset.export, b)));
  video.addEventListener('timeupdate', renderDoc);
  video.addEventListener('seeked', renderDoc);
  // "N" starts a note from anywhere on the page (except while typing).
  document.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() !== 'n' || e.ctrlKey || e.metaKey || e.altKey || $('notes-panel').hidden) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    e.preventDefault();
    $('add-note').click();
  });

  await manual.load();
  const savedMode = loadMode(LESSON_ID) ?? (manual.state.notes.length ? 'manual' : null);
  if (savedMode) await setMode(savedMode);
  bar.update(controls.state());
  document.body.dataset.ready = 'true';
}

init().catch((err) => { $('lesson-subtitle').textContent = `Failed to load lesson: ${err.message}`; });
