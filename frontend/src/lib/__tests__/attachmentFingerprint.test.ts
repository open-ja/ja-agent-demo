import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFileFingerprint,
  sha256Hex,
  submissionFingerprint,
} from '../attachmentFingerprint.ts';

/**
 * 10.6: Content-based attachment fingerprint tests.
 *
 * These import DIRECTLY from the production module `attachmentFingerprint.ts` — zero duplicated
 * logic. The old fingerprint fell back to metadata-only `name:size:lastModified` when
 * `crypto.subtle` was unavailable, allowing two different same-size files to collide.
 */

/** Creates a mock File-like object with controllable content. */
function mockFile(name: string, content: string, lastModified = 1700000000000) {
  const bytes = new TextEncoder().encode(content);
  return {
    name,
    size: bytes.length,
    lastModified,
    arrayBuffer: () => Promise.resolve(bytes.buffer as ArrayBuffer),
  };
}

/** Creates an unreadable file whose arrayBuffer() rejects. */
function unreadableFile(name: string) {
  return {
    name,
    size: 1024,
    lastModified: 1700000000000,
    arrayBuffer: () => Promise.reject(new Error('read failed')),
  };
}

test('10.6: same content produces the same fingerprint (retry idempotency)', async () => {
  const fileA = mockFile('doc.pdf', 'hello world');
  const fileB = mockFile('doc.pdf', 'hello world');
  const fpA = await computeFileFingerprint(fileA);
  const fpB = await computeFileFingerprint(fileB);
  assert.equal(fpA, fpB);
  assert.match(fpA ?? '', /sha256:/);
});

test('10.6: different content with SAME name/size/mtime produces DIFFERENT fingerprints (WebCrypto path)', async () => {
  const fileA = mockFile('report.pdf', 'AAAA', 1700000000000);
  const fileB = mockFile('report.pdf', 'BBBB', 1700000000000);
  assert.equal(fileA.name, fileB.name);
  assert.equal(fileA.size, fileB.size);
  assert.equal(fileA.lastModified, fileB.lastModified);

  const fpA = await computeFileFingerprint(fileA);
  const fpB = await computeFileFingerprint(fileB);
  assert.notEqual(fpA, fpB, 'Different content must produce different fingerprints');
});

test('10.6: different content with SAME name/size/mtime produces DIFFERENT fingerprints (pure-JS path, crypto.subtle disabled)', async () => {
  // Temporarily disable crypto.subtle to force the pure-JS SHA-256 fallback.
  const originalCrypto = globalThis.crypto;
  const cryptoWithoutSubtle = { ...originalCrypto, subtle: undefined };
  Object.defineProperty(globalThis, 'crypto', { value: cryptoWithoutSubtle, configurable: true, writable: true });
  try {
    const fileA = mockFile('report.pdf', 'AAAA', 1700000000000);
    const fileB = mockFile('report.pdf', 'BBBB', 1700000000000);
    const fpA = await computeFileFingerprint(fileA);
    const fpB = await computeFileFingerprint(fileB);
    assert.notEqual(fpA, fpB, 'Pure-JS path must also distinguish different content');
    assert.match(fpA ?? '', /sha256:[0-9a-f]{64}$/);
    assert.match(fpB ?? '', /sha256:[0-9a-f]{64}$/);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true, writable: true });
  }
});

test('10.6: identical content produces IDENTICAL SHA-256 across WebCrypto and pure-JS paths', async () => {
  const content = 'cross-check content 12345';
  const bytes = new TextEncoder().encode(content);

  // Pure-JS path directly.
  const pureJsHash = sha256Hex(bytes);

  // WebCrypto path.
  const subtle = globalThis.crypto?.subtle;
  assert.ok(subtle, 'WebCrypto subtle must be available in Node test env');
  const digest = await subtle.digest('SHA-256', bytes.buffer as ArrayBuffer);
  const webCryptoHash = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  assert.equal(pureJsHash, webCryptoHash, 'Pure-JS SHA-256 must match WebCrypto exactly');

  // Also verify via computeFileFingerprint with subtle disabled.
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    value: { ...originalCrypto, subtle: undefined },
    configurable: true,
    writable: true,
  });
  try {
    const fp = await computeFileFingerprint(mockFile('f.txt', content));
    assert.match(fp ?? '', new RegExp(`sha256:${webCryptoHash}$`));
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true, writable: true });
  }
});

test('10.6: unreadable file (arrayBuffer rejects) returns null — NO metadata fallback', async () => {
  const fp = await computeFileFingerprint(unreadableFile('secret.pdf'));
  assert.equal(fp, null, 'Unreadable file must return null, never a metadata-only fingerprint');
});

test('10.6: submissionFingerprint returns null when ANY file is unreadable', async () => {
  const good = mockFile('good.txt', 'hello');
  const bad = unreadableFile('bad.txt');
  const fp = await submissionFingerprint('text', [good, bad], null, undefined);
  assert.equal(fp, null);
});

test('10.6: submissionFingerprint succeeds when all files are readable', async () => {
  const a = mockFile('a.txt', 'aaa');
  const b = mockFile('b.txt', 'bbb');
  const fp = await submissionFingerprint('hello', [a, b], 'contract-1', 'AUTO');
  assert.ok(fp);
  assert.match(fp ?? '', /^hello\|contract-1\|AUTO\|\|\|/);
});

test('P2-06: submissionFingerprint distinguishes profileId and drillOutcomeUnknown', async () => {
  const base = await submissionFingerprint('refund 100', [], null, undefined, null, false);
  const withProfile = await submissionFingerprint('refund 100', [], null, undefined, 'support_agent', false);
  const withDrill = await submissionFingerprint('refund 100', [], null, undefined, null, true);
  assert.notEqual(base, withProfile);
  assert.notEqual(base, withDrill);
  assert.notEqual(withProfile, withDrill);
});

test('10.6: fingerprint includes name, size, and content hash', async () => {
  const file = mockFile('data.csv', 'a,b,c\n1,2,3');
  const fp = await computeFileFingerprint(file);
  assert.match(fp ?? '', /^data\.csv:\d+:sha256:[0-9a-f]{64}$/);
});

test('10.6: single-byte difference changes the fingerprint', async () => {
  const fileA = mockFile('f.txt', 'hello world');
  const fileB = mockFile('f.txt', 'hello worlX');
  const fpA = await computeFileFingerprint(fileA);
  const fpB = await computeFileFingerprint(fileB);
  assert.notEqual(fpA, fpB);
});

test('10.6: empty content still produces a valid hash', async () => {
  const file = mockFile('empty.txt', '');
  const fp = await computeFileFingerprint(file);
  assert.match(fp ?? '', /sha256:[0-9a-f]{64}$/);
});

test('10.6: pure-JS sha256Hex matches known SHA-256 test vectors', () => {
  // FIPS 180-4 / RFC 4634 test vectors.
  assert.equal(sha256Hex(new TextEncoder().encode('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(
    sha256Hex(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
  );
});
