// Helpers for driving the CueNote side panel in automated checks.

/** Records the files the panel downloads (blob links), by format, with their file names. */
export async function captureDownloads(panel) {
  await panel.eval(`(() => { window.__downloads = {}; const blobs = new Map(); const make = URL.createObjectURL;
    URL.createObjectURL = (b) => { const u = make(b); blobs.set(u, b); return u; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      const blob = blobs.get(this.href);
      if (!blob || !this.download) return click.call(this);
      const name = this.download;
      blob.arrayBuffer().then((buf) => { const bytes = new Uint8Array(buf); let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        window.__downloads[name.split('.').pop()] = { name, data: btoa(s) }; });
    }; })()`);
}

/** Clicks an export button and returns { name, data: Buffer } for the downloaded file. */
export async function exportFrom(panel, format, ext = format) {
  await panel.eval(`delete window.__downloads['${ext}']; document.querySelector('[data-export="${format}"]').click()`);
  await panel.waitFor(`window.__downloads['${ext}']`, 60000);
  const { name, data } = await panel.eval(`window.__downloads['${ext}']`);
  return { name, data: Buffer.from(data, 'base64') };
}

/** Exports Markdown and returns its text: a plain .md, or the .md inside the .zip used when there are screenshots. */
export async function markdownFrom(panel) {
  await panel.eval(`delete window.__downloads.md; delete window.__downloads.zip; document.querySelector('[data-export="md"]').click()`);
  await panel.waitFor(`window.__downloads.md || window.__downloads.zip`, 60000);
  const { name, data } = await panel.eval(`window.__downloads.md ?? window.__downloads.zip`);
  const bytes = Buffer.from(data, 'base64');
  return name.endsWith('.zip') ? readZipEntry(bytes, name.replace(/\.zip$/, '.md')).toString('utf8') : bytes.toString('utf8');
}

/** Reads one file out of a stored (uncompressed) ZIP such as a .docx. */
export function readZipEntry(zip, wanted) {
  let i = 0;
  while (i + 30 <= zip.length && zip.readUInt32LE(i) === 0x04034b50) {
    const size = zip.readUInt32LE(i + 18);
    const nameLen = zip.readUInt16LE(i + 26);
    const extraLen = zip.readUInt16LE(i + 28);
    const name = zip.toString('utf8', i + 30, i + 30 + nameLen);
    const start = i + 30 + nameLen + extraLen;
    if (name === wanted) return zip.subarray(start, start + size);
    i = start + size;
  }
  return null;
}
