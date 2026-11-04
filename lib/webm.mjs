// MediaRecorder writes WebM without a Duration, so players show an unknown length and no usable
// seek bar. This inserts Segment > Info > Duration (float64, in TimecodeScale units; default 1 ms).
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const DURATION = 0x4489;

function readId(buf, pos) {
  const first = buf[pos];
  let len = 1;
  while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i];
  return { id, len };
}

function readSize(buf, pos) {
  const first = buf[pos];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  let value = first & (0xff >> len);
  let unknown = value === (0xff >> len);
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) unknown = false;
  }
  return { value, len, unknown };
}

function encodeSize(n) {
  // 8-byte vint keeps the math simple and always fits.
  const out = Buffer.alloc(8);
  out[0] = 0x01;
  let v = n;
  for (let i = 7; i >= 1; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  return out;
}

export function setWebmDuration(buf, durationMs) {
  let pos = 0;
  // Skip EBML header.
  const ebml = readId(buf, pos); pos += ebml.len;
  const ebmlSize = readSize(buf, pos); pos += ebmlSize.len + ebmlSize.value;
  const seg = readId(buf, pos);
  if (seg.id !== SEGMENT) throw new Error('Not a WebM segment');
  pos += seg.len;
  const segSize = readSize(buf, pos);
  pos += segSize.len;
  const segEnd = segSize.unknown ? buf.length : pos + segSize.value;
  while (pos < segEnd) {
    const el = readId(buf, pos);
    const size = readSize(buf, pos + el.len);
    const dataStart = pos + el.len + size.len;
    if (el.id === INFO) {
      const dataEnd = dataStart + size.value;
      // Drop any existing Duration, then append ours.
      const kept = [];
      let p = dataStart;
      while (p < dataEnd) {
        const child = readId(buf, p);
        const cs = readSize(buf, p + child.len);
        const end = p + child.len + cs.len + cs.value;
        if (child.id !== DURATION) kept.push(buf.subarray(p, end));
        p = end;
      }
      const dur = Buffer.alloc(11);
      dur.writeUInt16BE(DURATION, 0);
      dur[2] = 0x88; // size = 8
      dur.writeDoubleBE(durationMs, 3);
      const body = Buffer.concat([...kept, dur]);
      const info = Buffer.concat([buf.subarray(pos, pos + el.len), encodeSize(body.length), body]);
      const out = Buffer.concat([buf.subarray(0, pos), info, buf.subarray(dataEnd)]);
      if (!segSize.unknown) {
        // Fix the Segment size for the bytes we added.
        const segSizePos = buf.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67])) + 4;
        const newSize = encodeSize(segSize.value + (out.length - buf.length));
        if (segSize.len !== 8) throw new Error('Unsupported Segment size width');
        newSize.copy(out, segSizePos);
      }
      return out;
    }
    if (size.unknown) break;
    pos = dataStart + size.value;
  }
  throw new Error('WebM Info element not found');
}
