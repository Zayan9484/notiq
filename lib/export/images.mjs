// Decodes data-URL screenshots (JPEG/PNG) and reads their pixel size, for embedding in Word and PDF.
export function decodeImage(src) {
  const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(src ?? '');
  if (!m) return null;
  const data = Buffer.from(m[2], 'base64');
  const size = m[1] === 'png' ? pngSize(data) : jpegSize(data);
  return size ? { data, ext: m[1] === 'png' ? 'png' : 'jpeg', ...size } : null;
}

function pngSize(buf) {
  if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { widthPx: buf.readUInt32BE(16), heightPx: buf.readUInt32BE(20) };
}

function jpegSize(buf) {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    // SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { heightPx: buf.readUInt16BE(i + 5), widthPx: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}
