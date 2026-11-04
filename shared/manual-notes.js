// Learner-written notes, shared by the web player (app/) and the Chrome extension side panel.
// Behaviour (from commit 0218fad): "Add note" captures the current time, then pauses and opens the editor.
// Save rejects empty text, adds the note at the captured time and resumes only if the video was playing.
// Cancel restores the same prior playback state. While a draft is open, seeking never starts playback.
import { fmt } from './format.js';

export const MAX_NOTE_LENGTH = 5000;

const newNoteId = () => crypto.randomUUID?.() ?? `n-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * @param {object} deps
 * @param {{ captureAndPause(): Promise<{t:number, wasPlaying:boolean}>, resume(): Promise<void>, seek(t:number, opts:{play:boolean}): Promise<void> }} deps.player
 * @param {{ load(): Promise<object[]>, save(notes: object[]): Promise<boolean> }} deps.store
 */
export function createManualNotes({ player, store, onChange = () => {} }) {
  const state = { notes: [], draft: null, storageOk: true };
  const emit = () => onChange(state);
  let opening = false;

  return {
    state,
    async load() {
      const loaded = await store.load();
      // A note is text, a screenshot, or both.
      state.notes = Array.isArray(loaded) ? loaded.filter((n) => Number.isFinite(n?.t) && typeof n.text === 'string' && (n.text.trim() || n.shot)) : [];
      emit();
    },
    async openDraft() {
      if (state.draft || opening) return state.draft;
      opening = true;
      try {
        const { t, wasPlaying } = await player.captureAndPause();
        state.draft = { t, wasPlaying };
      } finally {
        opening = false;
      }
      emit();
      return state.draft;
    },
    async save(text) {
      if (!state.draft) return { ok: false, reason: 'no-draft' };
      const clean = String(text ?? '').trim();
      if (!clean) return { ok: false, reason: 'empty' };
      if (clean.length > MAX_NOTE_LENGTH) return { ok: false, reason: 'too-long' };
      const note = { id: newNoteId(), t: Math.round(state.draft.t * 100) / 100, text: clean, createdAt: new Date().toISOString() };
      state.notes = [...state.notes, note];
      state.storageOk = await store.save(state.notes);
      const { wasPlaying } = state.draft;
      state.draft = null;
      emit();
      if (wasPlaying) await player.resume();
      return { ok: true, note };
    },
    /** Adds a ready-made entry (a screenshot) without opening the editor or touching playback. */
    async addEntry(entry) {
      state.notes = [...state.notes, { id: newNoteId(), text: '', createdAt: new Date().toISOString(), ...entry }];
      state.storageOk = await store.save(state.notes);
      emit();
      return state.storageOk;
    },
    async cancel() {
      if (!state.draft) return;
      const { wasPlaying } = state.draft;
      state.draft = null;
      emit();
      if (wasPlaying) await player.resume();
    },
    seek(t) {
      return player.seek(t, { play: !state.draft });
    },
    sorted: () => [...state.notes].sort((a, b) => a.t - b.t),
  };
}

/**
 * Wires the shared editor markup to a controller. Both UIs use these element ids:
 * add-note, note-editor (form), draft-ts, note-text, note-error, cancel-note, storage-warning, and optionally
 * learner-list + learner-empty (when learner notes are not shown inside the shared notes document).
 */
export function bindManualNotesUI(notes, { root = document, onRender = () => {} } = {}) {
  const $ = (id) => root.getElementById(id);

  function render() {
    const { draft } = notes.state;
    $('note-editor').hidden = !draft;
    $('add-note').disabled = !!draft;
    if (draft) $('draft-ts').textContent = fmt(draft.t);
    $('storage-warning').hidden = notes.state.storageOk;
    // UIs that show learner notes inside the shared notes document render them in onRender instead.
    if (!$('learner-list')) return onRender(notes.state);
    $('learner-list').replaceChildren(...notes.sorted().map((n) => {
      const li = document.createElement('li');
      li.className = 'note note-learner';
      li.dataset.learnerNoteId = n.id;
      const ts = document.createElement('button');
      ts.type = 'button';
      ts.className = 'timestamp learner';
      ts.textContent = fmt(n.t);
      ts.title = `Jump to ${fmt(n.t)}`;
      ts.addEventListener('click', () => notes.seek(n.t));
      const text = document.createElement('p');
      text.className = 'learner-text';
      text.textContent = n.text;
      li.append(ts, text);
      return li;
    }));
    $('learner-empty').hidden = notes.state.notes.length > 0;
    onRender(notes.state);
  }

  async function open() {
    $('note-text').value = '';
    $('note-error').hidden = true;
    try {
      await notes.openDraft();
    } catch (err) {
      $('note-error').textContent = `Could not read the video: ${err.message}`;
      $('note-error').hidden = false;
      return;
    }
    $('note-text').focus();
  }

  async function save(event) {
    event?.preventDefault();
    const result = await notes.save($('note-text').value);
    if (result.ok) return;
    if (result.reason === 'empty' || result.reason === 'too-long') {
      $('note-error').textContent = result.reason === 'empty'
        ? 'Write something before saving, or press Cancel.'
        : `Notes can be up to ${MAX_NOTE_LENGTH} characters.`;
      $('note-error').hidden = false;
      $('note-text').focus();
    }
  }

  $('add-note').addEventListener('click', open);
  $('note-editor').addEventListener('submit', save);
  $('cancel-note').addEventListener('click', () => notes.cancel());
  $('note-text').addEventListener('input', () => { $('note-error').hidden = true; });
  $('note-text').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); notes.cancel(); }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
  });
  return { render };
}

/** Player adapter for a page-local <video> element. */
export function videoElementPlayer(video) {
  return {
    async captureAndPause() {
      const snapshot = { t: video.currentTime, wasPlaying: !video.paused && !video.ended };
      video.pause();
      return snapshot;
    },
    async resume() { await video.play().catch(() => {}); },
    async seek(t, { play }) {
      video.currentTime = t;
      if (play) await video.play().catch(() => {});
    },
  };
}
