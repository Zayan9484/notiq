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
// Decision, Action and Question are used for meeting notes.
export const NOTE_TAGS = ['Definition', 'Importance', 'Rule', 'Step', 'Example', 'Tip', 'Warning', 'Decision', 'Action', 'Question'];
export const NOTE_LANGUAGES = ['English', 'Urdu', 'Roman Urdu', 'Hindi', 'Arabic', 'Spanish', 'French', 'German', 'Chinese'];

/** "Roman Urdu" is Urdu typed in Latin letters, the way it is commonly written in chats in Pakistan. */
const writeIn = (language) => (language === 'Roman Urdu'
  ? 'Write the notes in Roman Urdu: Urdu written in Latin letters, the way it is commonly typed in Pakistan (keep English technical terms as they are).'
  : `Write the notes in ${language}.`);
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
          frame: {
            type: 'number',
            description: 'Video time in seconds, exactly as labelled, of the one frame that best shows what this section teaches; -1 if no frame does',
          },
          frameCaption: {
            type: 'string',
            description: 'One short line saying what that frame shows, in relation to this section; empty when frame is -1',
          },
        },
        required: ['t', 'heading', 'points', 'diagram', 'frame', 'frameCaption'],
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

// Gemini answers 503 ("This model is currently experiencing high demand") and sometimes 500/502/504 when it is
// busy; these pass within seconds, so the same request is sent again after these waits before giving up.
export const BUSY_RETRY_WAITS_MS = [2000, 5000, 10000];
const isBusy = (res, body) => [500, 502, 503, 504].includes(res.status) || ['UNAVAILABLE', 'INTERNAL'].includes(body.error?.status);

async function generate(config, parts, schema) {
  const request = JSON.stringify({
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
  });
  let res;
  let body;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${config.apiBase}/v1beta/models/${encodeURIComponent(config.model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
        body: request,
        signal: AbortSignal.timeout(180_000),
      });
    } catch (err) {
      throw new ProviderError('unreachable', `Could not reach Gemini: ${err.message}`);
    }
    body = await res.json().catch(() => ({}));
    if (!isBusy(res, body)) break;
    const wait = (config.busyRetryWaitsMs ?? BUSY_RETRY_WAITS_MS)[attempt];
    if (wait === undefined) {
      throw new ProviderError('busy', `Gemini is busy right now (${res.status}): ${body.error?.message ?? 'try again shortly'}`, { status: 503 });
    }
    console.log(`Gemini is busy (${res.status}); trying again in ${wait / 1000}s.`);
    await new Promise((r) => setTimeout(r, wait));
  }
  if (res.status === 429 || body.error?.status === 'RESOURCE_EXHAUSTED') {
    const delay = body.error?.details?.find((d) => d['@type']?.endsWith('RetryInfo'))?.retryDelay;
    const retryAfterSec = delay ? Math.ceil(parseFloat(delay)) : null;
    throw new ProviderError('quota_exhausted',
      `Gemini free-tier quota for ${config.model} is used up${retryAfterSec ? ` (try again in about ${retryAfterSec}s)` : ''}.`,
      { status: 429, retryAfterSec });
  }
  if ((res.status === 400 && /API key/i.test(body.error?.message ?? '')) || res.status === 401 || res.status === 403) {
    // Google's own reason helps (wrong key type, key disabled, API not enabled); it never contains the key.
    const reason = String(body.error?.message ?? '').replace(/(AIza|AQ\.)[\w.-]+/g, '[key]').slice(0, 200);
    throw new ProviderError('auth', `Gemini rejected the backend's API key (${res.status})${reason ? `: ${reason}` : '.'}`, { status: 502 });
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
      '- Choose the picture for each section: set frame to the time of the one frame that best shows what the section',
      '  teaches, such as a slide, a screen, a form, a chart, a diagram, a product or a step being done, where a learner',
      '  can see the point of the section. Set frame to -1 when no frame does: a face or talking head, an audience,',
      '  scenery, a meme or reaction image, a transition, a blurry or dark frame, or a picture about something else.',
      '  Never pick a frame only because it is close in time. In frameCaption say in one short line what the picture',
      '  shows for this section (for example "The leave form, with the Manager field filled in"); "" when frame is -1.',
      '- Set t to the video time in seconds where each section or point is first said or shown.',
      detail === 'detailed'
        ? '- Be thorough: include examples and reasons where they are given.'
        : '- Be concise: keep only what a learner needs to remember, but keep every rule, limit and requirement.',
      `- ${writeIn(language)}`,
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

/** Meeting notes from audio only (Google Meet): what was discussed, decided, assigned and left open. */
const spans = (list) => list.map(([a, b]) => `${a.toFixed(1)}-${b.toFixed(1)}s`).join(', ');

/**
 * Meeting notes from audio, with who said what. Who is speaking comes from, in order of trust:
 *  - segment.youSpoke: when the note-taker (options.you) spoke, measured from their own microphone on this PC;
 *  - segment.cues: small pictures of the meeting window (Google Meet or Teams) every few seconds: names on the
 *    participants' tiles, and the highlighted tile of whoever is speaking;
 *  - names said aloud; options.participants: people already identified earlier in this meeting.
 * Without these (the extension's Google Meet notes: audio only), voices and names said aloud are used.
 */
export function buildMeetingParts(segment, { previousHeadings = [], language = 'English', detail = 'concise', you = '', participants = [] } = {}) {
  const cues = segment.cues ?? [];
  const youSpoke = segment.youSpoke ?? null;
  const parts = [{
    text: [
      'You are taking notes in a work meeting so that someone who missed it does not need to replay the recording.',
      `This request covers meeting time ${segment.start.toFixed(1)}s to ${segment.end.toFixed(1)}s (seconds since note-taking started).`,
      'The attached WAV is the meeting audio for exactly that span (its 0s = the span start): the other participants and the note-taker, mixed.',
      'People mostly speak Urdu (the way it is written in Roman Urdu) mixed with English, sometimes Hindi or English only, often switching',
      'in one sentence. Understand all of it.',
      'Leave onScreenNotices as [].',
      'Write meeting notes, not a transcript:',
      '- Group the discussion into topic sections with short headings. Start a new section when the topic changes;',
      '  continue an earlier section only if this span is still about the same topic.',
      '- Under each heading, write bullet points that state what was said in your own words. Do not quote people word for word.',
      '- Tags (otherwise "None"): Decision for something agreed or decided; Action for a task someone will do',
      '  (say who and by when, if that was said); Question for an open question or something to follow up;',
      '  Rule for a requirement, limit or deadline; Warning for a risk or concern raised.',
      '- Every number, amount, date, deadline and name of a product or client mentioned must be kept as its own point.',
      'Who said what. Work in two steps.',
      'Step 1, turns: listen to the whole audio from start to end and list every speaking turn in order (a turn ends when someone',
      'else starts). For each turn give from and to (meeting time in seconds), the speaker, how you know who it is, and in "said"',
      'one line in English of what they said. Decide each speaker like this, in this order:',
      you ? `- The note-taker is ${you}; call them "${you}".` : '- The note-taker may also speak.',
      youSpoke ? (youSpoke.length
        ? `- ${you || 'The note-taker'} was speaking at about: ${spans(youSpoke)} (measured from their own microphone). Turns at those times are`
          + ` ${you || 'the note-taker'}'s (how "microphone"). Speech at any other time is NOT ${you || 'the note-taker'}, even if the voice sounds alike.`
        : `- ${you || 'The note-taker'} did not speak in this span (measured from their own microphone): every turn here is someone else.`) : '',
      cues.length ? [
        `- ${cues.length} pictures of the meeting window (Google Meet or Microsoft Teams) follow the audio, each labelled with its meeting time.`,
        '  Participants\' names are written on their video tiles. The person speaking has their tile highlighted: in Google Meet a',
        '  coloured outline around the tile or moving sound bars by the name; in Teams a coloured border around the tile or a ring',
        '  around their picture. For each turn, look at the pictures whose times fall inside it (or the nearest one): the',
        '  highlighted tile names the speaker (how "screen"). The note-taker\'s own tile may be labelled "You".',
        '  If no tile is highlighted (screen sharing, nobody talking), go by voice and names.',
      ].join('\n') : '',
      '- Names said aloud ("Thanks, Taha", "Zainab, aap batayein") and introductions (how "said"). Note that a name said aloud',
      '  usually names the person being spoken to, not the speaker.',
      participants.length ? `- People already identified earlier in this meeting: ${participants.join('; ')}. Use exactly these names for them.` : '',
      '- Otherwise by voice (how "voice"): keep the same name for the same voice. If you cannot tell who someone is, call them',
      '  "Speaker 1", "Speaker 2" and so on (continue the numbering of any already listed); "" only if you cannot tell at all.',
      'Step 2, notes: write the notes from the turns. Every turn with substance gives at least one point; do not drop a turn.',
      'Set each point\'s t to a time inside the turn it comes from, and its speaker to that turn\'s speaker.',
      '- In participants, list everyone who spoke in this span with the name you used and how you know it.',
      '- Use nested children for lists. Leave diagram as an empty string unless a process is walked through step by step.',
      '- Set frame to -1 and frameCaption to "".',
      '- Set t to the meeting time in seconds where each section or point is first said.',
      detail === 'detailed' ? '- Be thorough: include reasons and examples that were given.' : '- Be concise, but keep every decision, action, number and deadline.',
      `- ${writeIn(language)}`,
      'Do not invent anything that was not said. Return {"sections": []} if nothing of substance was said (silence, small talk).',
      previousHeadings.length ? `Sections already written (continue one only if the topic is the same): ${previousHeadings.slice(-20).join('; ')}` : '',
    ].filter(Boolean).join('\n'),
  }];
  if (segment.audio) parts.push({ inlineData: { mimeType: segment.audio.mime, data: segment.audio.data } });
  for (const c of cues) {
    parts.push({ text: `Meeting window at meeting time ${c.t.toFixed(1)}s (${formatTimestamp(c.t)}):` });
    parts.push({ inlineData: { mimeType: c.mime, data: c.data } });
  }
  return parts;
}

// Meeting notes: first the speaking turns (who spoke when, and how that is known), then the notes from them; every
// point names its speaker, and the people who spoke are listed. Turns come first so they are worked out first.
const MEETING_NOTES_SCHEMA = (() => {
  const base = JSON.parse(JSON.stringify(NOTES_SCHEMA));
  const s = { ...base, properties: {
    turns: {
      type: 'array',
      description: 'Every speaking turn in order, from start to end',
      items: {
        type: 'object',
        properties: {
          from: { type: 'number' }, to: { type: 'number' },
          speaker: { type: 'string' },
          how: { type: 'string', enum: ['microphone', 'screen', 'said', 'voice'] },
          said: { type: 'string', description: 'One line in English: what they said' },
        },
        required: ['from', 'to', 'speaker', 'how', 'said'],
      },
    },
    ...base.properties,
  } };
  const point = s.properties.sections.items.properties.points.items;
  point.properties.speaker = { type: 'string', description: 'Who said this: a participant\'s name, the note-taker\'s name, "Speaker N", or "" if unknown' };
  point.required = [...point.required, 'speaker'];
  s.required = ['turns', ...base.required];
  s.properties.participants = {
    type: 'array',
    description: 'Everyone who spoke in this span',
    items: {
      type: 'object',
      properties: { name: { type: 'string' }, how: { type: 'string', enum: ['screen', 'said', 'voice', 'microphone'] } },
      required: ['name', 'how'],
    },
  };
  s.required = [...s.required, 'participants'];
  return s;
})();
const cleanName = (n) => String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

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
  const meeting = segment.mode === 'meeting';
  const build = meeting ? buildMeetingParts : buildSegmentParts;
  const out = await generate(config, build(segment, options), meeting ? MEETING_NOTES_SCHEMA : NOTES_SCHEMA);
  const sections = cleanSections(out?.sections, segment);
  const notices = Array.isArray(out?.onScreenNotices) ? out.onScreenNotices.slice(0, 20) : [];
  const restored = restoreNotices(sections, notices, segment);
  const turns = meeting ? speakerTurns(out?.turns, segment, options.you) : [];
  // Each point takes the speaker of the turn it falls in (the turns are where who-spoke-when is worked out).
  const you = (options.you ?? '').toLowerCase();
  for (const p of sections.flatMap((s) => s.points)) {
    // The turn that contains the point; only between turns, the nearest one within half a second.
    const turn = !Number.isFinite(p.t) ? null : turns.find((x) => p.t >= x.from && p.t <= x.to)
      ?? turns.filter((x) => p.t >= x.from - 0.5 && p.t <= x.to + 0.5).sort((a, b) => Math.min(Math.abs(p.t - a.from), Math.abs(p.t - a.to)) - Math.min(Math.abs(p.t - b.from), Math.abs(p.t - b.to)))[0];
    if (turn) {
      if (turn.speaker) p.speaker = turn.speaker; else delete p.speaker;
    } else if (meeting && you && p.speaker?.toLowerCase() === you && segment.youSpoke && Number.isFinite(p.t)
      && !segment.youSpoke.some(([a, b]) => p.t >= a - 3 && p.t <= b + 3)) {
      delete p.speaker;    // credited to the note-taker where their microphone heard nothing
    }
  }
  // The people who spoke (names to keep using in later batches of this meeting).
  const participants = meeting && Array.isArray(out?.participants)
    ? out.participants.map((p) => ({ name: cleanName(p?.name), how: ['screen', 'said', 'voice', 'microphone'].includes(p?.how) ? p.how : 'voice' })).filter((p) => p.name).slice(0, 30)
    : [];
  return { sections, notices: notices.length, restored, participants, ...(meeting ? { turns } : {}) };
}

/**
 * The model's speaking turns, checked against what this PC measured: a turn mostly inside the note-taker's
 * microphone times is theirs; a turn given to the note-taker with almost no microphone speech is not (it becomes
 * unknown, so it is not credited to them).
 */
export function speakerTurns(raw, segment, you = '') {
  const youSpoke = segment.youSpoke ?? null;
  const overlap = (a, b) => (youSpoke ?? []).reduce((n, [x, y]) => n + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);
  return (Array.isArray(raw) ? raw : [])
    .filter((x) => Number.isFinite(x?.from) && Number.isFinite(x?.to) && x.to >= x.from).slice(0, 200)
    .map((x) => {
      const turn = { from: x.from, to: x.to, speaker: cleanName(x.speaker), how: ['microphone', 'screen', 'said', 'voice'].includes(x.how) ? x.how : 'voice',
        said: String(x.said ?? '').trim().slice(0, 300) };
      if (you && youSpoke) {
        const share = overlap(turn.from, turn.to) / Math.max(0.5, turn.to - turn.from);
        if (share >= 0.5) Object.assign(turn, { speaker: you, how: 'microphone' });
        else if (share < 0.15 && turn.speaker.toLowerCase() === you.toLowerCase()) Object.assign(turn, { speaker: '', how: 'voice' });
      }
      return turn;
    })
    .sort((a, b) => a.from - b.from);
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

/**
 * The section's picture as the model chose it: { t, caption } of one of the frames it was sent, or null when no
 * frame shows the topic (a face, a meme, a transition...). A time that is not one of the frames counts as none
 * rather than a guess. Undefined when no frames were sent (meetings), so nothing is said about pictures.
 */
export function chosenShot(s, segment) {
  const frames = segment.frames ?? [];
  if (segment.mode === 'meeting' || !frames.length || s.frame === undefined) return undefined;
  if (!Number.isFinite(s.frame) || s.frame < 0) return null;
  const near = [...frames].sort((a, b) => Math.abs(a.t - s.frame) - Math.abs(b.t - s.frame))[0];
  if (Math.abs(near.t - s.frame) > 1) return null;
  const caption = typeof s.frameCaption === 'string' ? s.frameCaption.trim().replace(/\s+/g, ' ').slice(0, 200) : '';
  return { t: near.t, ...(caption ? { caption } : {}) };
}

function cleanSections(raw, segment) {
  const sections = Array.isArray(raw) ? raw : [];
  return sections
    .filter((s) => Number.isFinite(s?.t) && typeof s.heading === 'string' && s.heading.trim() && Array.isArray(s.points))
    .map((s) => ({
      t: clampT(s.t, segment),
      heading: s.heading.trim().slice(0, 200),
      ...(sanitizeMermaid(s.diagram) ? { diagram: sanitizeMermaid(s.diagram) } : {}),
      ...(chosenShot(s, segment) !== undefined ? { shot: chosenShot(s, segment) } : {}),
      points: s.points
        .filter((p) => typeof p?.text === 'string' && p.text.trim())
        .slice(0, 20)
        .map((p) => ({
          text: p.text.trim().slice(0, 1000),
          ...(NOTE_TAGS.includes(p.tag) ? { tag: p.tag } : {}),
          ...(p.onScreen === true ? { onScreen: true } : {}),
          ...(cleanName(p.speaker) ? { speaker: cleanName(p.speaker) } : {}),
          ...(Number.isFinite(p.t) ? { t: clampT(p.t, segment) } : {}),
          ...(Array.isArray(p.children) && p.children.length
            ? { children: p.children.filter((c) => typeof c === 'string' && c.trim()).slice(0, 12).map((c) => c.trim().slice(0, 500)) }
            : {}),
        })),
    }))
    .map((s) => ({ ...s, points: dropRedundantPoints(s.points) }))
    .filter((s) => s.points.length);
}

const SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    overview: { type: 'string', description: '2 to 4 sentences: what the meeting was about and where it ended up' },
    decisions: { type: 'array', items: { type: 'string' } },
    actionItems: {
      type: 'array',
      items: {
        type: 'object',
        properties: { task: { type: 'string' }, owner: { type: 'string' }, due: { type: 'string' } },
        required: ['task', 'owner', 'due'],
      },
    },
    openQuestions: { type: 'array', items: { type: 'string' } },
    byPerson: {
      type: 'array',
      description: 'Who said what: one entry per person who spoke, in the order they first spoke',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          summary: { type: 'string', description: 'One or two sentences: what this person contributed' },
          points: { type: 'array', items: { type: 'string' }, description: 'Their main points, questions, commitments and objections' },
        },
        required: ['name', 'summary', 'points'],
      },
    },
  },
  required: ['overview', 'decisions', 'actionItems', 'openQuestions', 'byPerson'],
};

const cleanList = (a, n = 20) => (Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()).slice(0, n).map((x) => x.trim().slice(0, 500)) : []);

/** The end-of-meeting summary, from the meeting notes only (no audio is sent again). */
export async function summaryForMeeting(config, title, sections, language = 'English') {
  const out = await generate(config, [{
    text: [
      `Summarize the meeting "${title}" from its notes below, for someone who was not there.`,
      'Give a short overview of the whole discussion, the decisions made, the action items (task, owner if known else "not stated",',
      'due date if known else "not stated") and the open questions. Use only what is in the notes; do not invent owners or dates.',
      'Each note may start with who said it, in braces like {Taha}. Under byPerson, give everyone who spoke a short summary of what they',
      'contributed and their main points, questions, commitments and objections. Use the names as written; leave out "" (unknown).',
      'Leave byPerson empty if the notes do not say who spoke.',
      writeIn(language),
      ...sections.flatMap((s) => [
        `## [${formatTimestamp(s.t)}] ${s.heading}`,
        ...s.points.map((p) => `- ${p.speaker ? `{${p.speaker}} ` : ''}${p.tag ? `[${p.tag}] ` : ''}${p.text}${p.children?.length ? `: ${p.children.join(', ')}` : ''}`),
      ]),
    ].join('\n'),
  }], SUMMARY_SCHEMA);
  return {
    overview: String(out?.overview ?? '').trim().slice(0, 2000),
    decisions: cleanList(out?.decisions),
    actionItems: (Array.isArray(out?.actionItems) ? out.actionItems : [])
      .filter((a) => typeof a?.task === 'string' && a.task.trim()).slice(0, 30)
      .map((a) => ({ task: a.task.trim().slice(0, 500), owner: String(a.owner ?? '').trim().slice(0, 120) || 'not stated', due: String(a.due ?? '').trim().slice(0, 120) || 'not stated' })),
    openQuestions: cleanList(out?.openQuestions),
    byPerson: (Array.isArray(out?.byPerson) ? out.byPerson : [])
      .filter((p) => cleanName(p?.name)).slice(0, 30)
      .map((p) => ({ name: cleanName(p.name), summary: String(p.summary ?? '').trim().slice(0, 1000), points: cleanList(p.points, 12) })),
  };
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
