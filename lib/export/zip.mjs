// The ZIP writer lives in shared/ so the extension can use it too; the server works with Buffers.
import { zip as zipBytes } from '../../shared/zip.js';

/** @param {{ name: string, data: Buffer | string }[]} entries */
export function zip(entries) {
  const bytes = zipBytes(entries);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
}
