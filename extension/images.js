// Screenshots kept in this browser (chrome.storage.local, one entry per image) at the video's own resolution.
// Notes refer to an image by id ({ img, w, h }); exports read it back. If storage is full, saving falls back to
// the lighter frame and then gives up, without touching anything already saved.
const KEY = (id) => `img:${id}`;
const urls = new Map();

/**
 * Saves the first candidate that fits ({ mime, data: base64, w, h }; null entries are skipped).
 * @returns {Promise<{ img: string, w: number, h: number, downgraded: boolean } | null>}
 */
export async function saveImage(candidates) {
  const usable = candidates.filter((c) => c?.data);
  for (const [i, c] of usable.entries()) {
    const id = crypto.randomUUID();
    try {
      await chrome.storage.local.set({ [KEY(id)]: { mime: c.mime, data: c.data, w: c.w, h: c.h } });
      urls.set(id, `data:${c.mime};base64,${c.data}`);
      return { img: id, w: c.w, h: c.h, downgraded: i > 0 };
    } catch {
      // Most likely out of space: try the next, smaller candidate.
    }
  }
  return null;
}

/** Data URL of a saved image, or null if it is gone. */
export async function imageUrl(id) {
  if (!urls.has(id)) {
    const saved = (await chrome.storage.local.get(KEY(id)))[KEY(id)];
    urls.set(id, saved ? `data:${saved.mime};base64,${saved.data}` : null);
  }
  return urls.get(id);
}

/** Deletes saved images (the frames of AI notes that were replaced). */
export async function forgetImages(ids) {
  if (!ids.length) return;
  ids.forEach((id) => urls.delete(id));
  await chrome.storage.local.remove(ids.map(KEY)).catch(() => {});
}
