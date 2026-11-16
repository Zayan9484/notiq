// Uses headless Chrome to rasterize the Mermaid diagram and to print the PDF export.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatTimestamp } from '../time.mjs';
import { decodeImage } from './images.mjs';
import { exportLabel, GENERATED_HEADING, groupPoints, SUMMARY_HEADING, summaryBlocks, LEARNER_HEADING, LEARNER_LABEL, sortedLearnerNotes, subtitle, timestampUrl } from './labels.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SCALE = 2; // render at 2x for a crisp image in Word and PDF

export async function renderMermaidPng(chrome, source, root) {
  const page = await chrome.newPage({ width: 1400, height: 900 });
  try {
    await page.call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: SCALE, mobile: false });
    await page.setContent('<!doctype html><body style="margin:0;background:#fff"><div id="d" style="display:inline-block;padding:16px;background:#fff"></div></body>');
    await page.eval(readFileSync(join(root, 'vendor', 'mermaid', 'mermaid.min.js'), 'utf8') + ';0');
    const box = await page.eval(`(async () => {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default', themeVariables: { fontFamily: 'Consolas, monospace' } });
      const { svg } = await mermaid.render('diagram', ${JSON.stringify(source)});
      const host = document.getElementById('d');
      host.innerHTML = svg;
      const el = host.querySelector('svg');
      const w = el.viewBox.baseVal.width;
      el.style.maxWidth = 'none';
      el.setAttribute('width', Math.min(w, 1200));
      el.removeAttribute('height');
      await document.fonts.ready;
      const r = host.getBoundingClientRect();
      return { x: r.x, y: r.y, width: Math.ceil(r.width), height: Math.ceil(r.height), nodes: host.querySelectorAll('.node').length };
    })()`);
    if (!box.nodes) throw new Error('Mermaid rendered no nodes');
    const data = await page.screenshot({ x: box.x, y: box.y, width: box.width, height: box.height });
    return { data, widthPx: box.width, heightPx: box.height, scale: SCALE };
  } finally {
    await page.close();
  }
}

export async function renderPdf(chrome, doc, diagramPng, { appUrl, exportedAt, sectionDiagrams = [] }) {
  const tsLink = (t) => (timestampUrl(doc, appUrl, t)
    ? `<a class="ts" href="${esc(timestampUrl(doc, appUrl, t))}">${formatTimestamp(t)}</a>`
    : `<span class="ts">${formatTimestamp(t)}</span>`);
  const summary = summaryBlocks(doc.summary).map((b) => `${b.title ? `<h3>${esc(b.title)}</h3>` : ''}${b.paragraph
    ? `<p>${esc(b.items[0])}</p>` : `<ul>${b.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`}`).join('');
  // Screenshots fill the text width, but never more than 1.5 image pixels per CSS pixel (no blowing up small videos).
  const shotImg = (src, alt) => {
    const size = decodeImage(src);
    return size ? `<img class="frame" alt="${esc(alt)}" style="width:min(100%, ${Math.round(size.widthPx / 1.5)}px)" src="${src}">` : '';
  };
  const learner = sortedLearnerNotes(doc).map((n) => `
    <li class="learner">${tsLink(n.t)} <span class="text">${esc(n.text.trim() || 'Screenshot')}</span>${n.shot ? shotImg(n.shot.src, `Screenshot at ${formatTimestamp(n.t)}`) : ''}</li>`).join('');
  const png = (img) => `data:image/png;base64,${img.data.toString('base64')}`;
  const notes = doc.sections.map((s, i) => `
    <section class="study">
      <h3>${esc(s.heading)} ${tsLink(s.t)}</h3>
      ${s.frame?.src ? shotImg(s.frame.src, s.frame.caption || `Video frame at ${formatTimestamp(s.frame.t)}`) : ''}
      ${s.frame?.src && s.frame.caption ? `<p class="caption frame-caption">${esc(s.frame.caption)}</p>` : ''}
      ${groupPoints(s.points).map((g) => `${g.label ? `<p class="group" style="color:#${g.color}">${g.label}</p>` : ''}
      <ul class="points">${g.points.map((p) => `
        <li>${p.speaker ? `<strong>${esc(p.speaker)}:</strong> ` : ''}${esc(p.text)}${p.onScreen ? ' <em class="on-screen">(on screen)</em>' : ''}${Number.isFinite(p.t) && p.t - s.t >= 3 ? ` ${tsLink(p.t)}` : ''}
          ${p.children?.length ? `<ul>${p.children.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}</li>`).join('')}
      </ul>`).join('')}
      ${sectionDiagrams[i] ? `<figure class="section-diagram"><img alt="Diagram: ${esc(s.heading)}" style="width:min(${sectionDiagrams[i].widthPx}px, 100%);max-height:110mm;object-fit:contain" src="${png(sectionDiagrams[i])}"><figcaption>Diagram: ${esc(s.heading)}</figcaption></figure>` : ''}
    </section>`).join('');
  const diagram = doc.diagram && diagramPng ? `<section class="diagram">
    <h2>${esc(doc.diagram.title)}</h2>
    <img id="diagram" alt="${esc(doc.diagram.title)}" style="height:min(${diagramPng.heightPx}px, 190mm);width:auto;max-width:100%" src="${png(diagramPng)}">
    <p class="caption">Rendered from Mermaid; the editable source is in the Markdown export.</p></section>` : '';
  const label = exportLabel(doc);
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(doc.title)} — Notes</title><style>
    @page { size: A4; margin: 18mm; }
    body { font: 10pt/1.55 Consolas, "Courier New", monospace; color: #1b2430; }
    h1 { font-size: 18pt; margin: 0 0 4pt; }
    .meta { color: #5b6675; font-size: 8.5pt; padding-bottom: 8pt; border-bottom: 1px solid #d5dbe3; margin: 0 0 12pt; word-break: break-all; }
    h2 { font-size: 13.5pt; color: #2563eb; margin: 16pt 0 8pt; }
    h3 { font-size: 12pt; margin: 14pt 0 6pt; break-after: avoid; }
    .label { background: #fef3c7; color: #92400e; padding: 5pt 7pt; border-radius: 4pt; font-weight: 700; font-size: 9pt; }
    .learner-label { color: #15803d; font-style: italic; font-size: 8.5pt; margin: 0 0 6pt; }
    a.ts, span.ts { color: #2563eb; font-size: 8.5pt; }
    ul { padding-left: 14pt; margin: 4pt 0; } li { margin: 0 0 4pt; break-inside: avoid; }
    li ul { list-style: "– "; margin-top: 2pt; }
    .learner { list-style: disc; }
    .text { white-space: pre-wrap; }
    .study { margin: 0 0 10pt; }
    .frame { display: block; height: auto; border: 1px solid #d5dbe3; border-radius: 3pt; margin: 4pt 0 6pt; break-inside: avoid; }
    .group { margin: 6pt 0 2pt; font-size: 8.5pt; font-weight: 700; letter-spacing: .06em; break-after: avoid; }
    .on-screen { color: #92400e; font-size: 8.5pt; }
    figure { margin: 6pt 0 8pt; break-inside: avoid; } figcaption, .caption { color: #5b6675; font-size: 8pt; font-style: italic; }
    .section-diagram img { display: block; border: 1px solid #e5e9f0; border-radius: 3pt; }
    .diagram { break-inside: avoid; } img { break-inside: avoid; }
  </style></head><body>
    <h1>${esc(doc.title)}</h1>
    <p class="meta">${esc(subtitle(doc, exportedAt))}</p>
    ${learner ? `<h2>${LEARNER_HEADING}</h2><p class="learner-label">${LEARNER_LABEL}</p><ul>${learner}</ul>` : ''}
    ${summary ? `<h2>${SUMMARY_HEADING}</h2>${summary}` : ''}
    ${notes ? `<h2>${GENERATED_HEADING}</h2>${label ? `<p class="label">${esc(label)}</p>` : ''}${notes}` : ''}
    ${diagram}
  </body></html>`;

  const page = await chrome.newPage();
  try {
    // Not a data: URL: with full-size screenshots the page is over Chrome's 2 MB URL limit, and the load never ends.
    await page.setContent(html);
    await page.waitFor(`document.readyState === 'complete' && [...document.images].every((img) => img.complete)`, 60000);
    return await page.pdf();
  } finally {
    await page.close();
  }
}
