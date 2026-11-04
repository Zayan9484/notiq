// Gemini provider: turns one short segment (WAV audio + selected JPEG frames) into study-note sections,
// and turns finished notes into a Mermaid process diagram. Text-only prompts carry no prewritten notes.
import { formatTimestamp } from '../time.mjs';

export class ProviderError extends Error {
  constructor(code, message, { status = 502, retryAfterSec = null } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

// Study notes, not a transcript: topic sections with a heading and tagged, nested points.
export const NOTE_TAGS = ['Definition', 'Importance', 'Rule', 'Step', 'Example', 'Tip', 'Warning'];
export const NOTE_LANGUAGES = ['English', 'Urdu', 'Arabic', 'Hindi', 'Spanish', 'French', 'German', 'Chinese'];
export const NOTE_DETAIL = ['concise', 'detailed'];

const NOTES_SCHEMA = {
  type: 'object',
  // Notices come first so they are written before the sections; a "concise" summary then cannot drop them.
  properties: {
    onScreenNotices: {
      type: 'array',
      description: 'Every notice, rule, limit, warning, deadline or approval requirement shown as text in the frames, copied exactly',
      items: {
        type: 'object',
        properties: {
          t: { type: 'number', description: 'Video time in seconds of the first frame that shows it' },
          text: { type: 'string', description: 'The notice text exactly as shown on screen' },
        },
        required: ['t', 'text'],
      },
    },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          t: { type: 'number', description: 'Video time in seconds where this topic starts' },
          heading: { type: 'string', description: 'Short topic heading, like a heading in a study guide' },
          points: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                tag: { type: 'string', enum: ['None', ...NOTE_TAGS] },
                onScreen: { type: 'boolean', description: 'True if this point is only shown on screen, not said' },
                t: { type: 'number', description: 'Video time in seconds for this point' },
                children: { type: 'array', items: { type: 'string' } },
              },
              required: ['text', 'tag', 'onScreen', 't', 'children'],
            },
          },
          diagram: {
            type: 'string',
            description: 'Mermaid flowchart source when this section explains a process, steps, a decision, a cycle or a structure that is clearer as a picture; otherwise an empty string',
          },
        },
        required: ['t', 'heading', 'points', 'diagram'],
      },
    },
  },
  required: ['onScreenNotices', 'sections'],
};

const DIAGRAM_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' }, mermaid: { type: 'string' } },
  required: ['title', 'mermaid'],
};

async function generate(config, parts, schema) {
  let res;
  try {
    res = await fetch(`${config.apiBase}/v1beta/models/${encodeURIComponent(config.model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    throw new ProviderError('unreachable', `Could not reach Gemini: ${err.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 429 || body.error?.status === 'RESOURCE_EXHAUSTED') {
    const delay = body.error?.details?.find((d) => d['@type']?.endsWith('RetryInfo'))?.retryDelay;
    const retryAfterSec = delay ? Math.ceil(parseFloat(delay)) : null;
    throw new ProviderError('quota_exhausted',
      `Gemini free-tier quota for ${config.model} is used up${retryAfterSec ? ` (try again in about ${retryAfterSec}s)` : ''}.`,
      { status: 429, retryAfterSec });
  }
  if ((res.status === 400 && /API key/i.test(body.error?.message ?? '')) || res.status === 401 || res.status === 403) {
    throw new ProviderError('auth', `Gemini rejected the backend's API key (${res.status}).`, { status: 502 });
  }
  if (!res.ok) throw new ProviderError('provider_error', `Gemini error ${res.status}: ${body.error?.message ?? 'unknown'}`);
  const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('bad_response', 'Gemini returned a response that was not valid JSON.');
  }
}

export function buildSegmentParts(segment, { previousHeadings = [], language = 'English', detail = 'concise' } = {}) {
  const parts = [{
    text: [
      'You are taking study notes for a learner who is watching a training video with you.',
      `This request covers video time ${segment.start.toFixed(1)}s to ${segment.end.toFixed(1)}s.`,
      segment.audio ? 'The attached WAV is the audio for exactly that span (its 0s = the span start).' : 'No audio is attached for this span.',
      'Frames from the video follow, each labelled with its video time.',
      'First, read every frame and fill onScreenNotices: copy exactly each notice, rule, limit, warning, deadline or approval requirement',
      'that appears as text on screen (for example a highlighted box or callout), with the time of the first frame that shows it.',
      'Do not list titles, captions, single keywords, menu labels or form field names there. Use [] if there are none.',
      'Then write notes the way a good student would in a study guide, not a transcript:',
      '- Group what is taught into topic sections, each with a short heading. Start a new section when the topic changes;',
      '  continue an earlier section only if this span is still about the same topic.',
      '- Under each heading, write bullet points that state the idea in your own words. Do not quote the speaker or say "the speaker says".',
      '- Use nested children for lists such as steps, fields or options.',
      '- Tags (otherwise "None"): Definition for a term being defined; Rule only for a real requirement, limit, deadline or',
      '  approval condition; Warning for a risk or something to avoid; Step for a step in a procedure; Example; Tip for advice;',
      '  Importance for why something matters. Do not tag ordinary advice as Rule or Warning.',
      '- Every rule, limit, number, deadline or approval requirement (said or shown) must be its own point.',
      '  Never merge one into another point and never leave one out, even when being concise.',
      '- An on-screen notice from onScreenNotices that adds information becomes a point with onScreen set to true.',
      '  If on-screen text only repeats a point you already wrote (a keyword or slide title), do not add it again.',
      '- If a section explains a process, a sequence of steps, a decision, a cycle or a structure, add a small Mermaid',
      '  diagram for it: "flowchart TD", 3 to 8 nodes, every label in double quotes, decisions as {"..."} nodes.',
      '  Leave diagram as an empty string when a picture would not help.',
      '- Set t to the video time in seconds where each section or point is first said or shown.',
      detail === 'detailed'
        ? '- Be thorough: include examples and reasons where they are given.'
        : '- Be concise: keep only what a learner needs to remember, but keep every rule, limit and requirement.',
      `- Write the notes in ${language}.`,
      'Do not invent anything that is not in the audio or frames. Return {"sections": []} if there is nothing new.',
      previousHeadings.length ? `Sections already written (continue one only if the topic is the same): ${previousHeadings.slice(-20).join('; ')}` : '',
    ].filter(Boolean).join('\n'),
  }];
  if (segment.audio) parts.push({ inlineData: { mimeType: segment.audio.mime, data: segment.audio.data } });
  for (const f of segment.frames) {
    parts.push({ text: `Frame at video time ${f.t.toFixed(1)}s (${formatTimestamp(f.t)}):` });
    parts.push({ inlineData: { mimeType: f.mime, data: f.data } });
  }
  return parts;
}

const clampT = (t, segment) => Math.min(Math.max(t, segment.start - 1), segment.end + 1);

// Content words with a light stem ("loans" = "loan", "needs" = "need"), ignoring filler words.
const FILLER = new Set(['a', 'an', 'the', 'than', 'of', 'to', 'for', 'from', 'your', 'you', 'and', 'or', 'is', 'are', 'be', 'in', 'on', 'at', 'by', 'with', 'that', 'this', 'it', 'all', 'any']);
const stem = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const words = (s) => new Set((String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter((w) => !FILLER.has(w) && (w.length > 1 || /\d/.test(w)))
  .map(stem));
// Same word with a different ending ("organized" ~ "organize", "rambling" ~ "ramble"): shared stem of 5+ letters.
const commonPrefix = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };
const hasWord = (have, w) => have.has(w) || (w.length >= 5 && /^\p{L}+$/u.test(w)
  && [...have].some((h) => h.length >= 5 && commonPrefix(h, w) >= Math.max(5, Math.min(h.length, w.length) - 3)));
const numbers = (s) => String(s).match(/\d+(?:[.,]\d+)?/g) ?? [];

/** True when some point (with its sub-points) already states the notice: most of its words and all of its numbers. */
function isCovered(notice, sections) {
  const want = words(notice);
  const nums = numbers(notice);
  if (!want.size) return true;
  return sections.some((s) => s.points.some((p) => {
    const text = [p.text, ...(p.children ?? [])].join(' ');
    const have = words(text);
    const overlap = [...want].filter((w) => hasWord(have, w)).length / want.size;
    return overlap >= 0.6 && nums.every((n) => numbers(text).includes(n));
  }));
}

/**
 * Safeguard: any on-screen notice the model listed but left out of its notes is added back as an
 * on-screen Rule point in the section it belongs to. Returns how many were restored.
 */
export function restoreNotices(sections, notices, segment) {
  let restored = 0;
  for (const n of notices) {
    if (typeof n?.text !== 'string' || !n.text.trim() || isCovered(n.text, sections)) continue;
    const t = clampT(Number.isFinite(n.t) ? n.t : segment.start, segment);
    let target = [...sections].reverse().find((s) => s.t <= t + 0.05) ?? sections[0];
    if (!target) {
      target = { t, heading: 'On-screen notice', points: [] };
      sections.push(target);
    }
    target.points.push({ text: n.text.trim().slice(0, 1000), tag: 'Rule', onScreen: true, t });
    restored++;
  }
  return restored;
}

export async function notesForSegment(config, segment, options = {}) {
  const out = await generate(config, buildSegmentParts(segment, options), NOTES_SCHEMA);
  const sections = cleanSections(out?.sections, segment);
  const notices = Array.isArray(out?.onScreenNotices) ? out.onScreenNotices.slice(0, 20) : [];
  const restored = restoreNotices(sections, notices, segment);
  return { sections, notices: notices.length, restored };
}

/** A small flowchart from the model, or '' if it is not one (no click handlers, init blocks or links). */
export function sanitizeMermaid(src) {
  const text = String(src ?? '').trim().replace(/^```(?:mermaid)?\s*|\s*```$/g, '').trim();
  if (!/^(flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/.test(text) || text.length > 2000) return '';
  if (/(^|\n)\s*(click|style|classDef|linkStyle)\b|%%\{|<script|javascript:|href/i.test(text)) return '';
  return text;
}

/** Drops short points (keywords, slide titles) whose words and numbers another point in the section already states. */
export function dropRedundantPoints(points) {
  return points.filter((p, i) => {
    const want = words(p.text);
    if (!want.size || want.size > 6) return true;
    return !points.some((q, j) => {
      if (i === j || words(q.text).size <= want.size) return false;
      const text = [q.text, ...(q.children ?? [])].join(' ');
      const have = words(text);
      return [...want].filter((w) => hasWord(have, w)).length / want.size >= 0.8 && numbers(p.text).every((n) => numbers(text).includes(n));
    });
  });
}

function cleanSections(raw, segment) {
  const sections = Array.isArray(raw) ? raw : [];
  return sections
    .filter((s) => Number.isFinite(s?.t) && typeof s.heading === 'string' && s.heading.trim() && Array.isArray(s.points))
    .map((s) => ({
      t: clampT(s.t, segment),
      heading: s.heading.trim().slice(0, 200),
      ...(sanitizeMermaid(s.diagram) ? { diagram: sanitizeMermaid(s.diagram) } : {}),
      points: s.points
        .filter((p) => typeof p?.text === 'string' && p.text.trim())
        .slice(0, 20)
        .map((p) => ({
          text: p.text.trim().slice(0, 1000),
          ...(NOTE_TAGS.includes(p.tag) ? { tag: p.tag } : {}),
          ...(p.onScreen === true ? { onScreen: true } : {}),
          ...(Number.isFinite(p.t) ? { t: clampT(p.t, segment) } : {}),
          ...(Array.isArray(p.children) && p.children.length
            ? { children: p.children.filter((c) => typeof c === 'string' && c.trim()).slice(0, 12).map((c) => c.trim().slice(0, 500)) }
            : {}),
        })),
    }))
    .map((s) => ({ ...s, points: dropRedundantPoints(s.points) }))
    .filter((s) => s.points.length);
}

export async function diagramForNotes(config, title, sections) {
  const out = await generate(config, [{
    text: [
      `Turn these study notes from the training video "${title}" into one Mermaid flowchart of the process.`,
      'Use "flowchart TD". Quote every node label, keep labels short, and include decisions or conditions as diamond nodes.',
      'Return only JSON with "title" and "mermaid".',
      ...sections.flatMap((s) => [
        `## [${formatTimestamp(s.t)}] ${s.heading}`,
        ...s.points.map((p) => `- ${p.tag ? `[${p.tag}] ` : ''}${p.text}${p.children?.length ? `: ${p.children.join(', ')}` : ''}`),
      ]),
    ].join('\n'),
  }], DIAGRAM_SCHEMA);
  const source = String(out?.mermaid ?? '').trim().replace(/^```(?:mermaid)?\s*|\s*```$/g, '');
  if (!/^(flowchart|graph)\s/.test(source)) throw new ProviderError('bad_response', 'Gemini did not return a Mermaid flowchart.');
  return { type: 'mermaid', title: String(out.title || 'Process diagram').slice(0, 120), source };
}
