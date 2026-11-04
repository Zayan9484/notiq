// localStorage adapters for the web player: learner notes and the chosen mode, per video.
const notesKey = (lessonId) => `tna.learnerNotes.v1:${lessonId}`;
const modeKey = (lessonId) => `tna.notesMode.v1:${lessonId}`;

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Store for createManualNotes(); save() resolves false when the browser refuses storage. */
export const localNotesStore = (lessonId) => ({
  load: async () => read(notesKey(lessonId), []),
  save: async (notes) => write(notesKey(lessonId), notes),
});

export const loadMode = (lessonId) => {
  const mode = read(modeKey(lessonId), null);
  return mode === 'manual' || mode === 'ai' ? mode : null;
};
export const saveMode = (lessonId, mode) => write(modeKey(lessonId), mode);
