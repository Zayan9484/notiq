// Company-mode encryption (NOTIQ 0.15.0, Stage 7 of docs/NOTIQ-PLAN.md). Node's built-in crypto only.
//
// On a company PC NOTIQ holds only the organisation's PUBLIC key: it can seal records but never open them. The
// organisation keeps the PRIVATE key (an RSA key protected by a passphrase) and opens the records with NOTIQ's company
// tool on its own PC.
//
// A sealed day file, data\<day>.jsonl.enc, is a series of segments, one per run of the activity service:
//   {"notiq":"sealed-v1","keyId":"…","segment":"…","wrapped":"…","started":"…"}   a segment's header
//   {"s":"<segment>","n":<seq>,"d":"<base64 of iv | tag | ciphertext>"}          one record per line
// Each segment has its own random AES-256-GCM key, kept only in memory while the service runs and stored in the
// header "wrapped" with the public key (RSA-OAEP, SHA-256). A record's sequence number and segment are bound to its
// ciphertext (GCM additional data), so a changed, moved or swapped line fails to open, and a deleted line shows as a
// gap in the numbers. Only the segment id and sequence numbers are readable without the private key.
import { constants, createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes } from 'node:crypto';

export const FORMAT = 'sealed-v1';
const OAEP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };
export const MIN_PASSPHRASE = 12;

/** The key's short id: the first 16 hex digits of the SHA-256 of its public key (DER). */
export const keyIdOf = (spkiDer) => createHash('sha256').update(spkiDer).digest('hex').slice(0, 16);

/**
 * A new key pair for an organisation. Returns the public key as base64 (DER, for the registry policy), its id, and the
 * private key as PEM, encrypted with the passphrase (AES-256-CBC, PKCS#8).
 */
export function generateCompanyKeys(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) throw new Error(`The passphrase must have at least ${MIN_PASSPHRASE} characters.`);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase },
  });
  return { publicKey: publicKey.toString('base64'), keyId: keyIdOf(publicKey), privateKeyPem: privateKey };
}

/** The organisation's public key from its base64 (DER) form, checked: { key, keyId }, or null if it is not one. */
export function parsePublicKey(b64) {
  try {
    const der = Buffer.from(String(b64 ?? '').replace(/\s+/g, ''), 'base64');
    if (der.length < 200) return null;
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) return null;
    return { key, keyId: keyIdOf(der) };
  } catch {
    return null;
  }
}

/** The organisation's private key from its PEM and passphrase; throws a plain message if either is wrong. */
export function openPrivateKey(pem, passphrase) {
  try {
    const key = createPrivateKey({ key: pem, format: 'pem', passphrase });
    const der = createPublicKey(key).export({ type: 'spki', format: 'der' });
    return { key, keyId: keyIdOf(der) };
  } catch {
    throw new Error('The private key could not be opened: wrong passphrase, or not a NOTIQ company key file.');
  }
}

/**
 * Seals records for one run of the service. header() is written once at the top of each day file this run writes
 * to; seal(record) gives one line. The AES key exists only in this object.
 */
export function createSealer({ key, keyId }) {
  const aesKey = randomBytes(32);
  const segment = randomBytes(8).toString('hex');
  const wrapped = publicEncrypt({ key, ...OAEP }, aesKey).toString('base64');
  const started = new Date().toISOString();
  let n = 0;
  return {
    segment,
    header: () => JSON.stringify({ notiq: FORMAT, keyId, segment, wrapped, started }),
    seal(record) {
      const seq = n++;
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
      cipher.setAAD(Buffer.from(`${segment}.${seq}`));
      const ct = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
      return JSON.stringify({ s: segment, n: seq, d: Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64') });
    },
  };
}

/**
 * Opens a sealed day file with the private key. Returns the records (in file order) and what was wrong:
 *   damaged: lines that do not open (changed, cut off, or not NOTIQ lines);
 *   missing: records missing inside a segment (gaps in the sequence numbers);
 *   otherKey: records sealed to a different key (another organisation key, or a header that is gone).
 * A segment's last records can be cut off without trace (there is no end marker): stated in the documents.
 */
export function openSealed(text, { key, keyId }) {
  const segments = new Map();   // segment → { aesKey | null, seqs: [] }
  const records = [];
  let damaged = 0;
  let otherKey = 0;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { damaged++; continue; }
    if (o?.notiq === FORMAT) {
      let aesKey = null;
      if (o.keyId === keyId) {
        try { aesKey = privateDecrypt({ key, ...OAEP }, Buffer.from(o.wrapped, 'base64')); } catch { aesKey = null; }
        if (aesKey?.length !== 32) aesKey = null;
      }
      if (!segments.has(o.segment)) segments.set(o.segment, { aesKey, seen: new Set() });
      continue;
    }
    if (typeof o?.s !== 'string' || !Number.isInteger(o?.n) || typeof o?.d !== 'string') { damaged++; continue; }
    const seg = segments.get(o.s);
    if (!seg?.aesKey) { otherKey++; continue; }
    seg.seen.add(o.n);   // a line that is there, opened or damaged (only a line that is gone counts as missing)
    try {
      const buf = Buffer.from(o.d, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', seg.aesKey, buf.subarray(0, 12));
      decipher.setAAD(Buffer.from(`${o.s}.${o.n}`));
      decipher.setAuthTag(buf.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
      records.push(JSON.parse(plain));
    } catch {
      damaged++;
    }
  }
  let missing = 0;
  for (const { seen } of segments.values()) {
    if (!seen.size) continue;
    let top = 0;
    for (const n of seen) if (n > top) top = n;
    for (let i = 0; i <= top; i++) if (!seen.has(i)) missing++;
  }
  return { records, damaged, missing, otherKey, segments: segments.size };
}
