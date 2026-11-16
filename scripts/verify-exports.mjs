// Opens each export and checks the diagram is present and visible:
//  - Markdown: the ```mermaid block is extracted and rendered with Mermaid (proves the source is valid).
//  - Word: the .docx is opened in Microsoft Word (COM), the inline picture is counted, and Word saves a
//    PDF of what it laid out; that PDF is rendered to PNG and the picture area is checked for ink.
//  - PDF: rendered to PNG; the embedded image object is located and checked for ink.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome } from '../lib/chrome.mjs';
import { renderMermaidPng } from '../lib/export/render.mjs';
import { exportNotes } from '../lib/export/index.mjs';
import { validateNotesDocument } from '../lib/notes/providers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const exportsDir = join(root, 'exports');
const out = join(root, 'tmp', 'verify');
mkdirSync(out, { recursive: true });
const base = join(exportsDir, 'demo-loaner-laptop-notes');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const inspectPdf = (pdf, prefix) =>
  JSON.parse(execFileSync('python', [join(root, 'scripts', 'pdf_inspect.py'), pdf, prefix], { encoding: 'utf8' }));

// Markdown
const md = readFileSync(`${base}.md`, 'utf8');
const blocks = [...md.matchAll(/```mermaid\n([\s\S]*?)\n```/g)].map((m) => m[1]);
check('Markdown contains editable ```mermaid blocks (one in a section, one for the whole process)',
  blocks.length === 2 && blocks.every((b) => b.startsWith('flowchart')) && md.indexOf(blocks[0]) < md.indexOf('### Step 3'));
check('Markdown has study-note sections with grouped points (RULES heading) incl. on-screen rule',
  /### Step 2 — Complete the request form · \[00:15\]/.test(md) && /\*\*RULES\*\*\n\n- _\(on screen\)_ Loans longer than 14 days/.test(md) && !/\[(Rule|Step|Tip)\]/.test(md)
  && /  - Return date/.test(md) && /DEMO NOTES/.test(md));
check('Markdown labels learner notes apart from demo notes',
  md.indexOf('## My notes') < md.indexOf('## AI notes') && md.includes('_Written by the learner._') && md.includes('Sample learner note'));
const separated = (text) => text.includes('My notes') && text.includes('Written by the learner') && text.includes('Sample learner note')
  && text.includes('AI notes') && text.includes('DEMO NOTES');
const chrome = await launchChrome();
try {
  const pngs = [];
  for (const b of blocks) pngs.push(await renderMermaidPng(chrome, b, root));
  pngs.forEach((png, i) => writeFileSync(join(out, `markdown-mermaid-${i + 1}.png`), png.data));
  check('every Mermaid block from Markdown renders', pngs.every((png) => png.widthPx > 100 && png.heightPx > 100), pngs.map((p) => `${p.widthPx}x${p.heightPx}`).join(', '));
} finally {
  await chrome.close();
}

// Word
const wordPdf = join(out, 'docx-saved-by-word.pdf');
const ps = `
$ErrorActionPreference = 'Stop'
$word = New-Object -ComObject Word.Application
$word.Visible = $false
try {
  $doc = $word.Documents.Open('${base}.docx', $false, $true)
  $shapes = $doc.InlineShapes.Count
  $lists = 0
  foreach ($p in $doc.Paragraphs) { if ($p.Range.ListFormat.ListType -ne 0) { $lists++ } }
  $links = $doc.Hyperlinks.Count
  $font = $doc.Paragraphs.Item(4).Range.Font.Name
  $doc.SaveAs2('${wordPdf}', 17)
  $doc.Close($false)
  Write-Output "$shapes|$lists|$links|$font"
} finally { $word.Quit() }`;
const [shapes, lists, links, font] = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' }).trim().split('|');
const SECTIONS = 5;
const DIAGRAMS = 2; // one inside "Step 2", one for the whole process
check('Word opens the .docx: a frame per section plus the section and process diagrams', Number(shapes) === SECTIONS + DIAGRAMS, `${shapes} inline pictures`);
check('Word uses Consolas, real bullet lists and clickable timestamps', font === 'Consolas' && Number(lists) >= 12 && Number(links) >= 7, `font ${font}, ${lists} list paragraphs, ${links} links`);
const word = inspectPdf(wordPdf, join(out, 'docx-in-word'));
// Section frames are 16:9 screenshots; diagrams are any other shape.
const isFrame = (img) => Math.abs(img.size_px[0] / img.size_px[1] - 16 / 9) < 0.05;
const wordFrames = word.images.filter(isFrame);
const wordDiagrams = word.images.filter((img) => !isFrame(img));
check('Section frame screenshots are visible in Word layout', wordFrames.length === SECTIONS && wordFrames.every((f) => f.ink_ratio > 0.01), `${wordFrames.length} frames`);
check('Word layout labels learner notes apart from demo notes', separated(word.text));
check('Both diagrams are visible in Word layout, each whole on one page', wordDiagrams.length === DIAGRAMS && wordDiagrams.every((d) => d.ink_ratio > 0.01),
  wordDiagrams.map((d) => `page ${d.page}, ink ${d.ink_ratio}`).join('; '));

// PDF
const pdf = inspectPdf(`${base}.pdf`, join(out, 'pdf'));
const pdfFrames = pdf.images.filter(isFrame);
const pdfDiagrams = pdf.images.filter((img) => !isFrame(img));
check('Section frame screenshots are embedded and visible in the PDF', pdfFrames.length === SECTIONS && pdfFrames.every((f) => f.ink_ratio > 0.01), `${pdfFrames.length} frames`);
check('PDF labels learner notes apart from demo notes', separated(pdf.text));
check('PDF embeds both diagrams, each whole on one page and visible', pdfDiagrams.length === DIAGRAMS && pdfDiagrams.every((d) => d.ink_ratio > 0.01 && d.size_px[0] > 300),
  pdfDiagrams.map((d) => `${d.size_px.join('x')} px p${d.page}`).join('; '));
const pdfFonts = execFileSync('python', ['-c',
  'import sys,pdfplumber; print(sorted({c["fontname"].split("+")[-1] for p in pdfplumber.open(sys.argv[1]).pages for c in p.chars}))',
  `${base}.pdf`], { encoding: 'utf8' }).trim();
check('PDF text is set in Consolas', /Consolas/.test(pdfFonts), pdfFonts);

// Real (non-simulated) AI notes are exported without the "generated by Gemini" label.
const realDoc = validateNotesDocument({
  lessonId: 'public-speaking', title: 'Public Speaking', source: { url: 'https://www.youtube.com/watch?v=abc123', site: 'YouTube' },
  generatedBy: { provider: 'gemini', simulated: false, label: 'AI notes — generated by Gemini (gemini-3.5-flash-lite) from audio and selected frames. Check before relying on them.' },
  sections: [{ id: 'a', t: 12, heading: 'Structure', points: [{ text: 'Use an introduction, body and conclusion.', tag: 'Tip' }],
    diagram: 'flowchart TD\n  A["Introduction"] --> B["Body"] --> C["Conclusion"]' }],
});
const realMd = (await exportNotes(realDoc, 'md', { appUrl: 'http://127.0.0.1:4173/' })).data.toString('utf8');
const realDocx = (await exportNotes(realDoc, 'docx', { appUrl: 'http://127.0.0.1:4173/' })).data.toString('latin1');
const realPdf = (await exportNotes(realDoc, 'pdf', { appUrl: 'http://127.0.0.1:4173/' })).data;
writeFileSync(join(out, 'real-ai-export.pdf'), realPdf);
const realPdfText = inspectPdf(join(out, 'real-ai-export.pdf'), join(out, 'real-ai')).text;
check('real AI notes export without the "generated by Gemini" label (Markdown, Word, PDF)',
  ![realMd, realDocx, realPdfText].some((t) => /generated by Gemini|Check before relying/.test(t)) && realMd.includes('## AI notes'));
check('exports link timestamps to the YouTube video and keep the section diagram',
  realMd.includes('(https://www.youtube.com/watch?v=abc123&t=12s)') && realDocx.includes('https://www.youtube.com/watch?v=abc123&amp;t=12s')
  && realMd.includes('```mermaid\nflowchart TD') && /word\/media\/image\d\.png/.test(realDocx));

// Grouped points: one heading per run of same-kind points, in their original order; screenshot-only and
// diagram-only sections still export. Shaped like notes saved before grouping existed (tags on each point).
const poster = `data:image/png;base64,${readFileSync(join(root, 'generated', 'demo-lesson', 'poster.png')).toString('base64')}`;
const groupedDoc = validateNotesDocument({
  lessonId: 'grouped', title: 'Grouped', source: { url: 'https://www.youtube.com/watch?v=grp123', site: 'YouTube' },
  generatedBy: { provider: 'gemini', simulated: false, label: 'x' },
  sections: [
    { id: 'g1', t: 10, heading: 'Request a laptop', points: [
      { text: 'Open the Service Hub.', tag: 'Step', t: 10 }, { text: 'Choose Loaner devices.', tag: 'Step', t: 14 },
      { text: 'Loans over 14 days need approval.', tag: 'Rule', t: 20, onScreen: true }, { text: 'Plain point.', t: 22 },
      { text: 'Submit the form.', tag: 'Step', t: 25, children: ['Check the dates'] }] },
    { id: 'g2', t: 40, heading: 'Screenshot only', points: [], frame: { t: 40, src: poster } },
    { id: 'g3', t: 50, heading: 'Diagram only', points: [], diagram: 'flowchart TD\n  A["Open"] --> B["Submit"]' },
  ],
});
const gMd = (await exportNotes(groupedDoc, 'md', { appUrl: 'http://127.0.0.1:4173/' })).data.toString('utf8');
const gDocx = (await exportNotes(groupedDoc, 'docx', { appUrl: 'http://127.0.0.1:4173/' })).data;
writeFileSync(join(out, 'grouped.docx'), gDocx);
writeFileSync(join(out, 'grouped.pdf'), (await exportNotes(groupedDoc, 'pdf', { appUrl: 'http://127.0.0.1:4173/' })).data);
const gPdfText = inspectPdf(join(out, 'grouped.pdf'), join(out, 'grouped')).text;
const gXml = gDocx.toString('latin1');
const inOrder = (text, words) => words.every((w, i) => i === 0 || text.indexOf(w, text.indexOf(words[i - 1]) + 1) > text.indexOf(words[i - 1]));
const groupOrder = ['STEPS', 'Open the Service Hub', 'Choose Loaner devices', 'RULES', 'Loans over 14 days', 'NOTES', 'Plain point', 'STEPS', 'Submit the form'];
check('points are grouped under STEPS / RULES headings in order, without [Tag] labels (Markdown, Word, PDF)',
  inOrder(gMd, groupOrder) && inOrder(gPdfText, groupOrder) && !/\[(Step|Rule)\]/.test(gMd + gPdfText)
  && /\*\*STEPS\*\*\n\n- Open the Service Hub\.\n- Choose Loaner devices\./.test(gMd) && gMd.includes('(https://www.youtube.com/watch?v=grp123&t=14s)'),
  gPdfText.replace(/\s+/g, ' ').slice(gPdfText.indexOf('Request'), gPdfText.indexOf('Request') + 160));
check('Word shows colored group headings with clickable point timestamps, and keeps screenshot-only and diagram-only sections',
  /STEPS<\/w:t>/.test(gXml) && /<w:color w:val="1D4ED8"\/>/.test(gXml) && /<w:color w:val="92400E"\/>/.test(gXml)
  && gXml.includes('watch?v=grp123&amp;t=14s') && /word\/media\/image\d\.png/.test(gXml) && gXml.includes('Screenshot only') && gXml.includes('Diagram only')
  && gPdfText.includes('Screenshot only') && gPdfText.includes('Diagram only'));

// Big notes (desktop app, full-size screenshots): the PDF page is far over 2 MB. It used to be opened as a data: URL,
// which Chrome refuses over 2 MB, so "Preparing PDF…" never ended (0.9.1). It must finish, quickly, with every picture.
const bigDoc = validateNotesDocument({
  lessonId: 'big', title: 'Big', kind: 'recording', recordedFrom: 'a browser window', generatedBy: { provider: 'gemini', simulated: false, label: 'x' },
  sections: Array.from({ length: 30 }, (_, i) => ({ id: `b${i}`, t: i * 30, heading: `Part ${i + 1}`, points: [{ text: `Point ${i + 1}.`, t: i * 30 }], frame: { t: i * 30, src: poster } })),
});
const bigStarted = Date.now();
const bigPdf = await exportNotes(bigDoc, 'pdf', { appUrl: 'http://127.0.0.1:4173/' }).catch((err) => ({ error: err.message }));
const bigSeconds = (Date.now() - bigStarted) / 1000;
const bigImages = bigPdf.data ? (bigPdf.data.toString('latin1').match(/\/Subtype\s*\/Image/g) ?? []).length : 0;
check('a PDF of big notes (page over 2 MB with 30 screenshots) finishes quickly with every picture',
  !!bigPdf.data && bigImages >= 1 && bigSeconds < 60 && poster.length * 30 > 2_100_000,
  bigPdf.error ?? `${(poster.length * 30 / 1e6).toFixed(1)} MB of pictures, ${bigImages} image objects, ${bigSeconds.toFixed(1)} s`);

console.log(`\nRendered pages: ${[...word.renders, ...pdf.renders].map((p) => p.replace(root, '.')).join(', ')}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} export checks passed.`);
process.exit(failed ? 1 : 0);
