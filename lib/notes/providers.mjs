// Note generation is kept behind this provider interface so the player never knows where notes
// come from. A provider receives the lesson and returns a NotesDocument of study-note sections
// (headings, tagged bullet points, an optional frame screenshot) rather than a transcript:
//
//   { lessonId, title, generatedBy: { provider, simulated, replay?, label },
//     sections: [{ id, t, heading, frame?: { t, src }, diagram?: mermaid source, points: [{ text, tag?, onScreen?, t?, children?: [text] }] }],
//     diagram: { type: 'mermaid', title, revealAt, source } | null }
//
// Export requests may also carry learner-written notes, kept apart from generated ones:
//   learnerNotes: [{ id, t, text, createdAt }]
// and may omit generated notes entirely (generatedBy: null, sections: []) when the learner only wrote notes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const POINT_TAGS = ['Definition', 'Importance', 'Rule', 'Step', 'Example', 'Tip', 'Warning', 'Decision', 'Action', 'Question'];

/** Prewritten demo notes for local testing. Clearly labeled as simulated. */
export function demoProvider(root) {
  return {
    name: 'demo-prewritten',
    simulated: true,
    label: 'Demo — prewritten notes, not real AI generation yet',
    async generateNotes({ lesson }) {
      const doc = JSON.parse(readFileSync(join(root, 'content', 'demo-lesson', 'demo-notes.json'), 'utf8'));
      if (doc.lessonId !== lesson.id) throw new Error(`No demo notes for lesson ${lesson.id}`);
      return { ...doc, title: lesson.title };
    },
  };
}

/**
 * Replays the notes saved by the approved live Gemini run (tmp/verify/live/live-ai-notes.json).
 * Reads a local file only; it never contacts Gemini. That run used the earlier one-line-per-point
 * format, so each saved note becomes one section.
 */
export function savedGeminiProvider(root) {
  const file = join(root, 'tmp', 'verify', 'live', 'live-ai-notes.json');
  const label = 'Saved Gemini notes — replay of the live run on 2026-11-03 (gemini-3.5-flash-lite). No new AI request is made.';
  return {
    name: 'saved-gemini',
    simulated: false,
    replay: true,
    label,
    async generateNotes({ lesson }) {
      let saved;
      try {
        saved = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        const err = new Error('No saved Gemini run found (expected tmp/verify/live/live-ai-notes.json).');
        err.status = 404;
        throw err;
      }
      const toSec = (ts) => ts.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
      return {
        lessonId: lesson.id,
        title: lesson.title,
        generatedBy: { provider: 'saved-gemini', model: 'gemini-3.5-flash-lite', simulated: false, replay: true, label },
        // Runs saved after the study-notes change carry sections; the first run only has flat notes.
        sections: saved.sections?.length ? saved.sections.map((s, i) => ({ ...s, id: `g${i + 1}` })) : saved.notes.map((n, i) => ({
          id: `g${i + 1}`,
          t: toSec(n.ts),
          heading: n.title,
          points: [{ text: n.text, ...(n.onScreen ? { onScreen: true } : {}) }],
        })),
        diagram: null,
      };
    },
  };
}

/**
 * Placeholder for a company-approved model. Not implemented in this milestone.
 * Planned inputs: the narration transcript (WebVTT) and selected video frames (PNG), so the model can
 * capture details that are only shown on screen. Endpoint and credentials must come from environment
 * configuration that is never committed.
 */
export function approvedModelProvider() {
  return {
    name: 'approved-model',
    simulated: false,
    label: null,
    async generateNotes(/* { lesson, transcriptVtt, frames } */) {
      const err = new Error('The approved AI model provider is not configured in this prototype.');
      err.status = 501;
      throw err;
    },
  };
}

export function getProvider(name, root) {
  if (name === 'demo-prewritten') return demoProvider(root);
  if (name === 'saved-gemini') return savedGeminiProvider(root);
  if (name === 'approved-model') return approvedModelProvider();
  const err = new Error(`Unknown notes provider: ${name}`);
  err.status = 400;
  throw err;
}

/** The provider the player offers as "AI notes" until an approved model is connected. */
export const AI_NOTES_PROVIDER = 'demo-prewritten';

export const MAX_LEARNER_NOTES = 500;
export const MAX_LEARNER_NOTE_LENGTH = 5000;
const MAX_SECTIONS = 300;
// Screenshots are kept at the video's own resolution (a 1080p frame is about 0.3–1 MB as base64; 4K more).
const MAX_FRAME_SRC = 8_000_000;
const isImageSrc = (src) => typeof src === 'string' && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(src) && src.length <= MAX_FRAME_SRC;

const isText = (s, max = 2000) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const isPoint = (p) => p && isText(p.text)
  && (p.tag === undefined || p.tag === null || POINT_TAGS.includes(p.tag))
  && (p.onScreen === undefined || typeof p.onScreen === 'boolean')
  && (p.t === undefined || Number.isFinite(p.t))
  && (p.children === undefined || (Array.isArray(p.children) && p.children.length <= 20 && p.children.every((c) => isText(c, 1000))));
const isSection = (s) => s && Number.isFinite(s.t) && s.t >= 0 && isText(s.heading, 300)
  // A section may be only a screenshot or only a diagram (no points).
  && Array.isArray(s.points) && s.points.length <= 30 && s.points.every(isPoint)
  && (s.points.length > 0 || !!s.frame || !!s.diagram)
  && (s.diagram === undefined || (typeof s.diagram === 'string' && /^(flowchart|graph)\s/.test(s.diagram) && s.diagram.length <= 2000))
  && (!s.frame || (Number.isFinite(s.frame.t) && isImageSrc(s.frame.src) && (s.frame.caption === undefined || isText(s.frame.caption, 300))));

export function validateNotesDocument(doc) {
  const learner = doc?.learnerNotes ?? [];
  const sections = doc?.sections ?? [];
  const hasGenerated = sections.length > 0 || !!doc?.diagram;
  const ok = doc && typeof doc.title === 'string' && typeof doc.lessonId === 'string'
    && Array.isArray(sections) && sections.length <= MAX_SECTIONS && sections.every(isSection)
    && (!hasGenerated || (doc.generatedBy && typeof doc.generatedBy.label === 'string'))
    && (!doc.diagram || (doc.diagram.type === 'mermaid' && typeof doc.diagram.source === 'string'))
    // "recording": the desktop app's notes from a window or screen (no video to link back to).
    && (doc.kind === undefined || doc.kind === 'video' || doc.kind === 'meeting' || doc.kind === 'recording')
    && (doc.recordedFrom === undefined || (typeof doc.recordedFrom === 'string' && doc.recordedFrom.length <= 300))
    && (!doc.summary || (typeof doc.summary === 'object' && typeof (doc.summary.overview ?? '') === 'string'
      && ['decisions', 'openQuestions', 'actionItems'].every((k) => doc.summary[k] === undefined || (Array.isArray(doc.summary[k]) && doc.summary[k].length <= 50))
      && JSON.stringify(doc.summary).length <= 50_000))
    && (!doc.source || (typeof doc.source.url === 'string' && /^https?:\/\/[^\s"<>]+$/.test(doc.source.url) && doc.source.url.length <= 500))
    && Array.isArray(learner) && learner.length <= MAX_LEARNER_NOTES
    // A learner note is text, a screenshot, or both.
    && learner.every((n) => Number.isFinite(n.t) && n.t >= 0 && typeof n.text === 'string' && n.text.length <= MAX_LEARNER_NOTE_LENGTH
      && (!n.shot || isImageSrc(n.shot.src)) && (n.text.trim().length > 0 || !!n.shot));
  if (!ok) {
    const err = new Error('Invalid notes document');
    err.status = 400;
    throw err;
  }
  return { ...doc, sections };
}
