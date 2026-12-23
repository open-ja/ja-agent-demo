/**
 * 10.6: Content-based attachment fingerprint.
 *
 * The retry operationKey for an ambiguous submission is derived partly from a per-file
 * fingerprint. The old implementation fell back to metadata-only `name:size:lastModified`
 * when `crypto.subtle` was unavailable — two DIFFERENT same-size files would then collide and
 * an uncertain retry could recover an unrelated accepted result.
 *
 * This module ALWAYS hashes the actual file bytes:
 * - Primary path: `globalThis.crypto.subtle.digest('SHA-256', buffer)` (WebCrypto).
 * - Fallback path: a pure-JS deterministic SHA-256 over the same `Uint8Array` bytes, used when
 *   WebCrypto is absent (non-HTTPS LAN, Node test env without subtle).
 * - If reading `arrayBuffer()` itself throws, the failure is propagated (returns null) — there
 *   is NO metadata-only fallback. The caller must refuse automatic retry-key reuse.
 */

export interface FingerprintFile {
  name: string;
  size: number;
  lastModified: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

// --- Pure-JS SHA-256 (FIPS 180-4) -------------------------------------------
// Used only when WebCrypto `crypto.subtle` is unavailable. Operates on the exact same bytes
// as the WebCrypto path so both produce identical digests for identical content.

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Computes the SHA-256 digest of `bytes` as a lowercase hex string (pure JS, no WebCrypto). */
export function sha256Hex(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  // Padded message length: original + 0x80 + zeros + 8-byte length, multiple of 64.
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  // Write the 64-bit big-endian bit length into the final 8 bytes.
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

// --- Public fingerprint API --------------------------------------------------

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Computes a content-based fingerprint for a file.
 *
 * Returns `${name}:${size}:sha256:${hexDigest}` where the digest is computed over the actual
 * file bytes — via WebCrypto when available, otherwise via the pure-JS SHA-256 fallback.
 * Both paths produce IDENTICAL digests for identical content.
 *
 * Returns `null` when the file bytes cannot be read (`arrayBuffer()` rejects/throws). There is
 * deliberately NO metadata-only fallback: the caller must refuse automatic retry-key reuse and
 * surface an explicit error instead of silently reusing an operationKey for different content.
 */
export async function computeFileFingerprint(file: FingerprintFile): Promise<string | null> {
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    // Unreadable file — propagate failure as null. Never fall back to metadata.
    return null;
  }
  const bytes = new Uint8Array(buffer);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digest = await subtle.digest('SHA-256', buffer);
      return `${file.name}:${file.size}:sha256:${bytesToHex(new Uint8Array(digest))}`;
    } catch {
      // WebCrypto digest failed — fall through to the pure-JS path over the same bytes.
    }
  }
  return `${file.name}:${file.size}:sha256:${sha256Hex(bytes)}`;
}

/**
 * Builds a submission fingerprint from text, contract, strategy, profile, drill flag, outputMode, and content-hashed files.
 * Returns null when ANY file is unreadable — the caller must not reuse a retry operationKey.
 */
export async function submissionFingerprint(
  text: string,
  files: FingerprintFile[],
  contractId: string | null,
  strategy: string | undefined,
  profileId?: string | null,
  drillOutcomeUnknown?: boolean,
  outputMode?: string | null,
): Promise<string | null> {
  const fileParts: string[] = [];
  for (const file of files) {
    const fp = await computeFileFingerprint(file);
    if (fp === null) return null;
    fileParts.push(fp);
  }
  const modeSegment = outputMode?.trim().toUpperCase() ?? '';
  const modeSuffix = modeSegment ? `|mode:${modeSegment}` : '';
  return `${text}|${contractId ?? ''}|${strategy ?? ''}|${profileId?.trim() ?? ''}|${drillOutcomeUnknown ? 'drill' : ''}|${fileParts.join(',')}${modeSuffix}`;
}
