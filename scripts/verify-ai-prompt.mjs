// Offline checks of the Gemini request and the on-screen-notice safeguard. No network access.
import { buildSegmentParts, dropRedundantPoints, restoreNotices, sanitizeMermaid } from '../lib/ai/gemini.mjs';

const results = [];
const check = (name, ok, detail = '') => {
  results.push(!!ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const segment = { start: 15.9, end: 31.9, audio: null, frames: [] };
const RULE = 'Loans longer than 14 days need manager approval.';

// Prompt
const prompt = buildSegmentParts(segment, { detail: 'concise' })[0].text;
check('prompt asks to list on-screen notices before writing notes', /First, read every frame and fill onScreenNotices/.test(prompt) && prompt.indexOf('onScreenNotices') < prompt.indexOf('Group what is taught'));
check('prompt makes every rule, limit and number its own point, even when concise',
  /approval requirement \(said or shown\) must be its own point/.test(prompt) && /never leave one out, even when being concise/.test(prompt) && /keep every rule, limit and requirement/.test(prompt));
check('prompt limits Rule/Warning to real requirements and risks, and skips repeated on-screen keywords',
  /Do not tag ordinary advice as Rule or Warning/.test(prompt) && /only repeats a point you already wrote/.test(prompt) && /single keywords/.test(prompt));
check('prompt asks for a small Mermaid diagram only where a picture helps',
  /add a small Mermaid\s+diagram/.test(prompt.replace(/\n\s*/g, ' ')) && /Leave diagram as an empty string/.test(prompt));

// From the real YouTube export: bare on-screen keywords repeated a point that was already written.
const kept = dropRedundantPoints([
  { text: 'Avoid rambling to keep presentations easy to follow', tag: 'Warning' },
  { text: 'RAMBLING', tag: 'Warning', onScreen: true },
  { text: 'Organize and make your message concise so it has an orderly presentation' },
  { text: 'ORGANIZED & CONCISE', onScreen: true },
  { text: 'Loans longer than 14 days need manager approval.', tag: 'Rule', onScreen: true },
  { text: 'Practice daily', tag: 'Tip' },
]).map((p) => p.text);
check('repeated on-screen keywords are dropped; real rules and short tips stay',
  kept.length === 4 && !kept.includes('RAMBLING') && !kept.includes('ORGANIZED & CONCISE') && kept.includes('Practice daily'), kept.join(' | '));
check('section diagrams: flowcharts kept, click/link/init directives refused',
  sanitizeMermaid('```mermaid\nflowchart TD\n  A["Plan"] --> B["Practice"]\n```') === 'flowchart TD\n  A["Plan"] --> B["Practice"]'
  && sanitizeMermaid('flowchart TD\n  A --> B\n  click A href "javascript:alert(1)"') === ''
  && sanitizeMermaid('%%{init: {}}%%\nflowchart TD\n A --> B') === '' && sanitizeMermaid('sequenceDiagram\n A->>B: hi') === '');
check('prompt still asks for study notes, not a transcript', /not a transcript/.test(prompt) && /Do not quote the speaker/.test(prompt));

// Safeguard: the failing live run, where the model summarised Step 2 and dropped the rule.
const dropped = () => [
  { t: 15, heading: 'Step 2: Complete the request form', points: [{ text: 'Fill out the required fields in the loan request form', tag: 'Step', children: ['Pickup date', 'Return date', 'Device', 'Reason for the loan'] }] },
  { t: 27, heading: 'Step 3: Submit and collect', points: [{ text: 'Review and submit the loaner device request', tag: 'Step' }] },
];
let sections = dropped();
let restored = restoreNotices(sections, [{ t: 20.9, text: RULE }], segment);
const added = sections[0].points.at(-1);
check('a listed notice missing from the notes is restored into its section as an on-screen Rule',
  restored === 1 && added.text === RULE && added.tag === 'Rule' && added.onScreen === true && added.t === 20.9 && sections[1].points.length === 1,
  `${sections[0].heading} → ${added.tag}: ${added.text}`);

// Already covered (reworded, numbers kept): nothing added.
sections = dropped();
sections[0].points.push({ text: 'A loan over 14 days needs approval from your manager.', tag: 'Rule', onScreen: true });
restored = restoreNotices(sections, [{ t: 20.9, text: RULE }], segment);
check('a notice the notes already state (reworded) is not duplicated', restored === 0 && sections[0].points.length === 2);

// Same words but a different number: still restored, because numbers must match.
sections = dropped();
sections[0].points.push({ text: 'Loans longer than 7 days need manager approval.', tag: 'Rule' });
restored = restoreNotices(sections, [{ t: 20.9, text: RULE }], segment);
check('a point with a different number does not count as covering the notice', restored === 1);

// No sections at all: the notice still becomes a note.
sections = [];
restored = restoreNotices(sections, [{ t: 20.9, text: RULE }], segment);
check('with no sections, the notice gets its own "On-screen notice" section', restored === 1 && sections.length === 1 && sections[0].heading === 'On-screen notice');

// Notice times outside the batch are clamped into it; empty notices are ignored.
sections = dropped();
restored = restoreNotices(sections, [{ t: 99, text: RULE }, { t: 20, text: '  ' }], segment);
check('notice times are clamped to the batch and empty notices ignored', restored === 1 && sections[1].points.at(-1).t === 32.9);

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} prompt and safeguard checks passed (offline).`);
process.exit(failed ? 1 : 0);
