// Builds a Word .docx (OOXML) in Consolas: learner notes, then AI study-note sections with their frame
// screenshot, real bullet lists, timestamps that link back to the video, and any section diagrams.
import { formatTimestamp } from '../time.mjs';
import { zip } from './zip.mjs';
import { decodeImage } from './images.mjs';
import { exportLabel, GENERATED_HEADING, groupPoints, SUMMARY_HEADING, summaryBlocks, LEARNER_HEADING, LEARNER_LABEL, sortedLearnerNotes, subtitle, timestampUrl } from './labels.mjs';

const FONT = 'Consolas';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const run = (t, { bold, italic, color, size, underline } = {}) =>
  `<w:r><w:rPr>${bold ? '<w:b/>' : ''}${italic ? '<w:i/>' : ''}${underline ? '<w:u w:val="single"/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}${size ? `<w:sz w:val="${size}"/>` : ''}</w:rPr><w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const para = (runs, { style, list, keepNext } = {}) => {
  const ppr = [
    style ? `<w:pStyle w:val="${style}"/>` : '',
    keepNext ? '<w:keepNext/>' : '',
    list !== undefined ? `<w:numPr><w:ilvl w:val="${list}"/><w:numId w:val="1"/></w:numPr>` : '',
  ].join('');
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${runs}</w:p>`;
};

const EMU_PER_PX = 9525; // at 96 dpi
const MAX_WIDTH_EMU = 6 * 914400; // 6 inches fits A4/Letter with default margins
const MAX_HEIGHT_EMU = 7.5 * 914400; // leaves room for the heading and caption on the same page
// Screenshots use the full text width so slide text stays readable, but never more than 1.5 image pixels per
// point of page (a small video is not blown up), and keep their aspect ratio.
const FRAME_MAX_WIDTH_EMU = 6.3 * 914400;
const frameWidthEmu = (img) => Math.min(FRAME_MAX_WIDTH_EMU, Math.round((img.widthPx / 1.5) * EMU_PER_PX));
const SECTION_DIAGRAM_WIDTH_EMU = 4.5 * 914400;
const SECTION_DIAGRAM_HEIGHT_EMU = 3.2 * 914400;

function imageDrawing(id, rId, widthPx, heightPx, name, maxWidthEmu = MAX_WIDTH_EMU, maxHeightEmu = MAX_HEIGHT_EMU) {
  const scale = Math.min(1, maxWidthEmu / (widthPx * EMU_PER_PX), maxHeightEmu / (heightPx * EMU_PER_PX));
  const cx = Math.round(widthPx * EMU_PER_PX * scale);
  const cy = Math.round(heightPx * EMU_PER_PX * scale);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">
<wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="${esc(name)}" descr="${esc(name)}"/>
<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${esc(name)}"/><pic:cNvPicPr/></pic:nvPicPr>
<pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}" w:cs="${FONT}" w:eastAsia="${FONT}"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:color w:val="1B2430"/></w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="240"/><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="6" w:color="D5DBE3"/></w:pBdr></w:pPr><w:rPr><w:color w:val="5B6675"/><w:sz w:val="17"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="2563EB"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="260" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="GroupHeading"><w:name w:val="Group heading"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="120" w:after="40"/></w:pPr><w:rPr><w:spacing w:val="10"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="120"/></w:pPr><w:rPr><w:i/><w:sz w:val="16"/><w:color w:val="5B6675"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="2563EB"/></w:rPr></w:style>
</w:styles>`;

// Real Word bullet lists: level 0 "•", level 1 "–".
const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="400" w:hanging="260"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}"/></w:rPr></w:lvl>
<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="–"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="800" w:hanging="260"/></w:pPr><w:rPr><w:rFonts w:ascii="${FONT}" w:hAnsi="${FONT}"/></w:rPr></w:lvl>
</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;

export function buildDocx(doc, diagramPng, { exportedAt, appUrl = 'http://127.0.0.1:4173/', sectionDiagrams = [] }) {
  const rels = [];
  const files = [];
  let imageId = 0;
  let linkId = 0;
  const addImage = (img, name, maxWidthEmu, maxHeightEmu) => {
    imageId++;
    const rId = `rIdImg${imageId}`;
    const file = `media/image${imageId}.${img.ext === 'jpeg' ? 'jpeg' : 'png'}`;
    rels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${file}"/>`);
    files.push({ name: `word/${file}`, data: img.data });
    return para(imageDrawing(imageId, rId, img.widthPx, img.heightPx, name, maxWidthEmu, maxHeightEmu));
  };
  // A timestamp that opens the video at that moment (YouTube &t=, or the local player).
  const tsLink = (t, { size = 17 } = {}) => {
    if (!timestampUrl(doc, appUrl, t)) return run(formatTimestamp(t), { color: '2563EB', size });
    linkId++;
    const rId = `rIdLink${linkId}`;
    rels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(timestampUrl(doc, appUrl, t))}" TargetMode="External"/>`);
    return `<w:hyperlink r:id="${rId}" w:history="1">${run(formatTimestamp(t), { color: '2563EB', size, underline: true })}</w:hyperlink>`;
  };

  const body = [
    para(run(doc.title), { style: 'Title' }),
    para(run(subtitle(doc, exportedAt)), { style: 'Subtitle' }),
  ];
  const summary = summaryBlocks(doc.summary);
  if (summary.length) {
    body.push(para(run(SUMMARY_HEADING), { style: 'Heading1' }));
    for (const b of summary) {
      if (b.title) body.push(para(run(b.title), { style: 'Heading2' }));
      if (b.paragraph) body.push(para(run(b.items[0])));
      else for (const item of b.items) body.push(para(run(item), { list: 0 }));
    }
  }
  const learner = sortedLearnerNotes(doc);
  if (learner.length) {
    body.push(para(run(LEARNER_HEADING), { style: 'Heading1' }));
    body.push(para(run(LEARNER_LABEL, { italic: true, color: '15803D', size: 17 })));
    for (const n of learner) {
      const lines = (n.text.trim() || 'Screenshot').split(/\r?\n/).map((l) => run(l)).join('<w:r><w:br/></w:r>');
      body.push(para(`${tsLink(n.t, { size: 20 })}${run('  ')}${lines}`, { list: 0, keepNext: !!n.shot }));
      const shot = decodeImage(n.shot?.src);
      if (shot) body.push(addImage(shot, `Screenshot at ${formatTimestamp(n.t)}`, frameWidthEmu(shot)));
    }
  }
  if (doc.sections.length) {
    body.push(para(run(GENERATED_HEADING), { style: 'Heading1' }));
    if (exportLabel(doc)) body.push(para(run(exportLabel(doc), { bold: true, color: '92400E', size: 17 })));
  }
  doc.sections.forEach((s, i) => {
    body.push(para(run(s.heading) + run('  ') + tsLink(s.t, { size: 20 }), { style: 'Heading2' }));
    const frame = decodeImage(s.frame?.src);
    if (frame) {
      body.push(addImage(frame, s.frame.caption || `Video frame at ${formatTimestamp(s.frame.t)}`, frameWidthEmu(frame)));
      if (s.frame.caption) body.push(para(run(s.frame.caption, { italic: true, color: '5B6675', size: 17 })));
    }
    // One colored heading per run of same-kind points (STEPS, RULES, ...), then real bullets.
    for (const g of groupPoints(s.points)) {
      if (g.label) body.push(para(run(g.label, { bold: true, color: g.color, size: 17 }), { keepNext: true, style: 'GroupHeading' }));
      for (const p of g.points) {
        body.push(para(
          (p.speaker ? run(`${p.speaker}: `, { bold: true }) : '')
          + run(p.text)
          + (p.onScreen ? run('  (on screen)', { italic: true, color: '92400E', size: 17 }) : '')
          + (Number.isFinite(p.t) && p.t - s.t >= 3 ? run('  ') + tsLink(p.t) : ''),
          { list: 0 },
        ));
        for (const c of p.children ?? []) body.push(para(run(c), { list: 1 }));
      }
    }
    const diagram = sectionDiagrams[i];
    if (diagram) {
      body.push(addImage({ ...diagram, ext: 'png' }, `Diagram: ${s.heading}`, SECTION_DIAGRAM_WIDTH_EMU, SECTION_DIAGRAM_HEIGHT_EMU));
      body.push(para(run(`Diagram: ${s.heading}`), { style: 'Caption' }));
    }
  });
  if (doc.diagram && diagramPng) {
    body.push(para(run(doc.diagram.title), { style: 'Heading1' }));
    body.push(addImage({ ...diagramPng, ext: 'png' }, doc.diagram.title));
    body.push(para(run('Rendered from Mermaid; the editable source is in the Markdown export.'), { style: 'Caption' }));
  }

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
 xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>${body.join('\n')}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>
</w:body></w:document>`;

  return zip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="jpeg" ContentType="image/jpeg"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>` },
    { name: 'word/document.xml', data: document },
    { name: 'word/styles.xml', data: STYLES },
    { name: 'word/numbering.xml', data: NUMBERING },
    { name: 'word/_rels/document.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
${rels.join('\n')}
</Relationships>` },
    ...files,
  ]);
}
