import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../chrome.mjs';
import { buildMarkdown } from './markdown.mjs';
import { buildDocx } from './docx.mjs';
import { renderMermaidPng, renderPdf } from './render.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const TYPES = {
  md: 'text/markdown; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
};

/** Returns { filename, contentType, data } for format 'md' | 'docx' | 'pdf'. */
export async function exportNotes(doc, format, { appUrl }) {
  const exportedAt = new Date().toISOString().slice(0, 10);
  const slug = doc.lessonId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'lesson';
  const filename = `${slug}-notes.${format}`;
  if (format === 'md') {
    return { filename, contentType: TYPES.md, data: Buffer.from(buildMarkdown(doc, { appUrl, exportedAt }), 'utf8') };
  }
  const chrome = await launchChrome();
  // A diagram that does not render (or takes over 20 s) is left out of Word/PDF; its source stays in the Markdown export.
  const render = (source) => withTimeout(renderMermaidPng(chrome, source, root), 20000, 'diagram').catch(() => null);
  try {
    const work = (async () => {
      const png = doc.diagram ? await render(doc.diagram.source) : null;
      const sectionDiagrams = [];
      for (const s of doc.sections) sectionDiagrams.push(s.diagram ? await render(s.diagram) : null);
      // Word sizes the image from CSS pixels; the PNG itself is 2x for sharpness.
      return format === 'docx'
        ? buildDocx(doc, png, { exportedAt, appUrl, sectionDiagrams })
        : renderPdf(chrome, doc, png, { appUrl, exportedAt, sectionDiagrams });
    })();
    // Never leave the person waiting forever: an error they can see is better than "Preparing…" for good.
    const data = await withTimeout(work, EXPORT_TIMEOUT_MS, `${format.toUpperCase()} export`);
    return { filename, contentType: TYPES[format], data };
  } finally {
    await chrome.close();
  }
}

const EXPORT_TIMEOUT_MS = Number(process.env.CUENOTE_EXPORT_TIMEOUT_MS) || 120000;

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`The ${what} took too long. Please try again.`), { status: 504 })), ms); }),
  ]).finally(() => clearTimeout(timer));
}
