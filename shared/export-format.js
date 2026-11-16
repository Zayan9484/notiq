// Export wording and the Markdown export, shared by the server and the extension. The extension builds
// Markdown itself, so notes can be exported even when the CueNote server is offline.
import { fmt as formatTimestamp } from './format.js';

export const LEARNER_HEADING = 'My notes';
export const LEARNER_LABEL = 'Written by the learner';
export const GENERATED_HEADING = 'AI notes';

export const sortedLearnerNotes = (doc) => [...(doc.learnerNotes ?? [])].sort((a, b) => a.t - b.t);

/** One colored heading per run of same-kind points (STEPS, RULES, ...), replacing per-bullet "[Step]" labels. */
export const POINT_GROUPS = {
  Definition: { label: 'DEFINITIONS', color: '0F766E' },
  Importance: { label: 'WHY IT MATTERS', color: '6D28D9' },
  Rule: { label: 'RULES', color: '92400E' },
  Step: { label: 'STEPS', color: '1D4ED8' },
  Example: { label: 'EXAMPLES', color: '475569' },
  Tip: { label: 'TIPS', color: '15803D' },
  Warning: { label: 'WARNINGS', color: 'B91C1C' },
  // Meeting notes.
  Decision: { label: 'DECISIONS', color: '0E7490' },
  Action: { label: 'ACTION ITEMS', color: 'C2410C' },
  Question: { label: 'OPEN QUESTIONS', color: '7C3AED' },
};

/** A meeting's end summary in plain text blocks, shared by Markdown, Word and PDF. */
export const SUMMARY_HEADING = 'Meeting summary';
export function summaryBlocks(summary) {
  if (!summary?.overview && !summary?.decisions?.length && !summary?.actionItems?.length && !summary?.openQuestions?.length) return [];
  return [
    summary.overview ? { title: null, items: [summary.overview], paragraph: true } : null,
    summary.decisions?.length ? { title: 'Decisions', items: summary.decisions } : null,
    summary.actionItems?.length ? { title: 'Action items', items: summary.actionItems.map((a) => `${a.task} (owner: ${a.owner}; due: ${a.due})`) } : null,
    summary.openQuestions?.length ? { title: 'Open questions', items: summary.openQuestions } : null,
    // Who said what: each person's contribution, then their main points.
    summary.byPerson?.length ? { title: 'Who said what', items: summary.byPerson.map((p) => `${p.name}: ${p.summary}${p.points?.length ? ` Points: ${p.points.join('; ')}.` : ''}`) } : null,
  ].filter(Boolean);
}

/** "Taha: " before a meeting note, when it is known who said it. */
export const speakerPrefix = (p) => (p.speaker ? `${p.speaker}: ` : '');

/**
 * Splits a section's points, in their original (chronological) order, into consecutive runs of the same tag.
 * Untagged points ("None", or notes saved before tags existed) form runs without a heading.
 * @returns {{ tag: string|null, label: string|null, color: string|null, points: object[] }[]}
 */
export function groupPoints(points = []) {
  const groups = [];
  for (const p of points) {
    const tag = POINT_GROUPS[p.tag] ? p.tag : null;
    const last = groups.at(-1);
    if (last && last.tag === tag) last.points.push(p);
    else groups.push({ tag, label: POINT_GROUPS[tag]?.label ?? null, color: POINT_GROUPS[tag]?.color ?? null, points: [p] });
  }
  // Next to labeled groups, untagged points get their own neutral heading so they don't read as part of the
  // group above them. A section with no tags at all stays a plain list.
  if (groups.some((g) => g.tag)) for (const g of groups) if (!g.tag) Object.assign(g, { tag: 'Note', label: 'NOTES', color: '334155' });
  return groups;
}

/** Link for a moment in the video: back to the source when known (YouTube &t=), else the local player. */
export function timestampUrl(doc, appUrl, t) {
  // A meeting or a desktop recording has no video to jump into: its timestamps are plain text.
  if (doc.kind === 'meeting' || doc.kind === 'recording') return null;
  const sec = Math.floor(t);
  const src = doc.source?.url;
  if (src && /^https:\/\/(www\.)?youtube\.com\/watch\?v=[\w-]+$/.test(src)) return `${src}&t=${sec}s`;
  if (src && /^https?:\/\//.test(src)) return `${src}#t=${sec}`;
  return `${appUrl}?t=${sec}`;
}

/** Only simulated notes (demo or test double) carry a label in exports; real AI notes are exported plainly. */
export const exportLabel = (doc) => (doc.generatedBy?.simulated ? doc.generatedBy.label : null);

/** "Video: <url> · Exported <date>" when the source is known, else the lesson id. */
export const subtitle = (doc, exportedAt) => (doc.kind === 'meeting'
  ? `Meeting notes${doc.source?.site ? ` · ${doc.source.site}` : doc.recordedFrom ? ` · ${doc.recordedFrom}` : ''} · Exported ${exportedAt}`
  : doc.kind === 'recording'
  ? `Notes from ${doc.recordedFrom || 'a screen recording'} · Exported ${exportedAt}`
  : doc.source?.url
  ? `Video: ${doc.source.url} · Exported ${exportedAt}`
  : `Lesson: ${doc.lessonId} · Exported ${exportedAt}`);

/**
 * imageRef(image, name) (optional) returns the path to link a screenshot from; without it images are left out.
 * The extension passes one and downloads the images next to the Markdown file in a .zip.
 */
export function buildMarkdown(doc, { appUrl, exportedAt, imageRef = null }) {
  const link = (t) => (timestampUrl(doc, appUrl, t) ? `[${formatTimestamp(t)}](${timestampUrl(doc, appUrl, t)})` : `[${formatTimestamp(t)}]`);
  const sections = doc.sections ?? [];
  const lines = [
    `# ${doc.title} — Notes`,
    '',
    subtitle(doc, exportedAt),
  ];

  const summary = summaryBlocks(doc.summary);
  if (summary.length) {
    lines.push('', `## ${SUMMARY_HEADING}`);
    for (const b of summary) {
      lines.push('');
      if (b.title) lines.push(`**${b.title}**`, '');
      if (b.paragraph) lines.push(b.items[0]);
      else for (const item of b.items) lines.push(`- ${item}`);
    }
  }

  const learner = sortedLearnerNotes(doc);
  if (learner.length) {
    lines.push('', `## ${LEARNER_HEADING}`, '', `_${LEARNER_LABEL}._`, '');
    for (const n of learner) {
      // Keep multi-line notes inside their list item; a screenshot follows its timestamp.
      const text = n.text?.trim() ? n.text.trim().split(/\r?\n/).join('\n  ') : 'Screenshot';
      lines.push(`- **${link(n.t)}** — ${text}`);
      const shot = n.shot && imageRef?.(n.shot, `screenshot-${formatTimestamp(n.t)}`);
      if (shot) lines.push('', `  ![Screenshot at ${formatTimestamp(n.t)}](${shot})`, '');
    }
  }

  if (sections.length) {
    lines.push('', `## ${GENERATED_HEADING}`);
    if (exportLabel(doc)) lines.push('', `> **${exportLabel(doc)}**`);
    for (const s of sections) {
      lines.push('', `### ${s.heading} · ${link(s.t)}`, '');
      const frame = s.frame && imageRef?.(s.frame, `frame-${formatTimestamp(s.frame.t ?? s.t)}`);
      if (frame) lines.push(`![Video frame at ${formatTimestamp(s.frame.t ?? s.t)}](${frame})`, '');
      if (frame && s.frame.caption) lines.push(`*${s.frame.caption.replace(/([\\*_[\]])/g, '\\$1')}*`, '');
      for (const g of groupPoints(s.points)) {
        // Markdown has no color, so group headings are bold capitals.
        if (g.label) lines.push(`**${g.label}**`, '');
        for (const p of g.points) {
          const onScreen = p.onScreen ? '_(on screen)_ ' : '';
          const at = Number.isFinite(p.t) && p.t - s.t >= 3 ? ` (${link(p.t)})` : '';
          lines.push(`- ${p.speaker ? `**${p.speaker}:** ` : ''}${onScreen}${p.text}${at}`);
          for (const c of p.children ?? []) lines.push(`  - ${c}`);
        }
        lines.push('');
      }
      if (s.diagram) lines.push('```mermaid', s.diagram, '```');
    }
  }

  if (doc.diagram) {
    lines.push('', `## ${doc.diagram.title}`, '', 'Editable Mermaid source:', '', '```mermaid', doc.diagram.source, '```');
  }
  return lines.join('\n') + '\n';
}
