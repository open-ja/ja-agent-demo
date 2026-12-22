import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTACHMENT_LIMITS,
  attachmentStorageKey,
  findUnsupportedAttachments,
  modalityForMime,
  removeAttachmentsByIds,
  resolveAttachmentPolicy,
  resolveMimeType,
  validateAttachmentFile,
} from '../../lib/attachmentValidation.ts';
import type { ModelCapabilities } from '../../types.ts';
import { isSafeAttachmentUrl } from '../../lib/utils.ts';
import { draftStorageKey } from '../draftRevisions.ts';

/**
 * P1-05 + P2-03 + P2-05: Session-scoped draft/attachment isolation tests.
 *
 * These import DIRECTLY from production modules — zero duplicated logic:
 * - attachmentValidation.ts (file validation, MIME resolution, removeAttachmentsByIds)
 * - utils.ts (isSafeAttachmentUrl)
 * - draftRevisions.ts (draftStorageKey)
 */

// --- Session-scoped storage key isolation ---

test('P1-05: draft and attachment buckets use isolated per-session keys', () => {
  assert.equal(draftStorageKey(null), '__new__');
  assert.equal(draftStorageKey('sess-A'), 'sess-A');
  assert.equal(attachmentStorageKey(null), '__new__');
  assert.equal(attachmentStorageKey('sess-A'), 'sess-A');
  assert.equal(attachmentStorageKey('  '), '__new__');
  // Draft and attachment buckets for the same session share the key namespace.
  assert.equal(draftStorageKey('sess-A'), attachmentStorageKey('sess-A'));
});

test('P1-05: __new__ bucket is isolated from named sessions', () => {
  assert.notEqual(draftStorageKey(null), draftStorageKey('sess-A'));
  assert.notEqual(attachmentStorageKey(null), attachmentStorageKey('sess-A'));
});

// --- removeAttachmentsByIds (P1-05) ---

test('P1-05: removeAttachmentsByIds removes ONLY the submitted IDs', () => {
  const items = [
    { id: 'att-1', name: 'file1.png' },
    { id: 'att-2', name: 'file2.pdf' },
    { id: 'att-3', name: 'file3.txt' },
  ];
  // Submission captured att-1 and att-2; att-3 was added while the request was in flight.
  const { remaining, removed } = removeAttachmentsByIds(items, ['att-1', 'att-2']);
  assert.deepEqual(removed.map((i) => i.id), ['att-1', 'att-2']);
  assert.deepEqual(remaining.map((i) => i.id), ['att-3']);
});

test('P1-05: removing non-existent IDs is a no-op', () => {
  const items = [{ id: 'att-1', name: 'file.png' }];
  const { remaining, removed } = removeAttachmentsByIds(items, ['att-999']);
  assert.equal(removed.length, 0);
  assert.equal(remaining.length, 1);
});

test('P1-05: empty ID list is a no-op', () => {
  const items = [{ id: 'att-1', name: 'file.png' }];
  const { remaining, removed } = removeAttachmentsByIds(items, []);
  assert.equal(removed.length, 0);
  assert.equal(remaining.length, 1);
});

// --- File validation (P2-03) ---

test('P2-03: 0-byte files are rejected locally with a clear message', () => {
  const error = validateAttachmentFile(
    { name: 'empty.png', size: 0, mimeType: 'image/png' },
    { currentCount: 0, currentTotalBytes: 0 },
  );
  assert.match(error ?? '', /空文件/);
  assert.match(error ?? '', /0 字节/);
});

test('P2-03: valid files pass validation', () => {
  const error = validateAttachmentFile(
    { name: 'ok.png', size: 1024, mimeType: 'image/png' },
    { currentCount: 0, currentTotalBytes: 0 },
  );
  assert.equal(error, null);
});

test('P2-03: files exceeding the per-file size limit are rejected', () => {
  const error = validateAttachmentFile(
    { name: 'big.png', size: ATTACHMENT_LIMITS.maxFileBytes + 1, mimeType: 'image/png' },
    { currentCount: 0, currentTotalBytes: 0 },
  );
  assert.match(error ?? '', /10 MiB/);
});

test('P2-03: exceeding the attachment count limit is rejected', () => {
  const error = validateAttachmentFile(
    { name: 'extra.png', size: 1024, mimeType: 'image/png' },
    { currentCount: ATTACHMENT_LIMITS.maxAttachmentsPerMessage, currentTotalBytes: 0 },
  );
  assert.match(error ?? '', /最多添加/);
});

test('P2-03: exceeding the total request size limit is rejected', () => {
  const error = validateAttachmentFile(
    { name: 'huge.png', size: 1024, mimeType: 'image/png' },
    { currentCount: 0, currentTotalBytes: ATTACHMENT_LIMITS.maxRequestBytes },
  );
  assert.match(error ?? '', /25 MiB/);
});

test('P2-03: unsupported MIME types are rejected', () => {
  const error = validateAttachmentFile(
    { name: 'evil.exe', size: 1024, mimeType: 'application/x-msdownload' },
    { currentCount: 0, currentTotalBytes: 0 },
  );
  assert.match(error ?? '', /格式不受支持/);
});

// --- MIME resolution (P2-03) ---

test('P2-03: MIME fallback resolves valid type when file.type is empty', () => {
  assert.equal(resolveMimeType('photo.png', ''), 'image/png');
  assert.equal(resolveMimeType('doc.pdf', ''), 'application/pdf');
  assert.equal(resolveMimeType('notes.txt', ''), 'text/plain');
});

test('P2-03: MIME fallback resolves valid type when file.type is octet-stream', () => {
  assert.equal(resolveMimeType('photo.png', 'application/octet-stream'), 'image/png');
  assert.equal(resolveMimeType('doc.pdf', 'application/octet-stream'), 'application/pdf');
});

test('P2-03: explicit non-generic file.type is preserved', () => {
  assert.equal(resolveMimeType('photo.png', 'image/png'), 'image/png');
  assert.equal(resolveMimeType('photo.jpg', 'image/jpeg'), 'image/jpeg');
});

test('P2-03: unknown extension with empty type stays empty (rejected by caller)', () => {
  assert.equal(resolveMimeType('file.xyz', ''), '');
});

test('P2-03: modalityForMime maps MIME types to modalities', () => {
  assert.equal(modalityForMime('image/png'), 'IMAGE');
  assert.equal(modalityForMime('application/pdf'), 'PDF');
  assert.equal(modalityForMime('text/plain'), 'TEXT_DOCUMENT');
  assert.equal(modalityForMime('application/json'), 'TEXT_DOCUMENT');
  assert.equal(modalityForMime('application/x-msdownload'), null);
});

// --- Attachment URL validation (P2-05) ---

test('P2-05: canonical same-origin attachment URLs are accepted', () => {
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/sess-1/attachments/att-1'), true);
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/abc%20def/attachments/xyz'), true);
});

test('P2-05: blob: Object URLs (local drafts) are accepted', () => {
  assert.equal(isSafeAttachmentUrl('blob:https://example.com/uuid'), true);
});

test('P2-05: cross-origin, absolute, and javascript: URLs are rejected', () => {
  assert.equal(isSafeAttachmentUrl('https://evil.com/api/v1/sessions/s/a/attachments/b'), false);
  assert.equal(isSafeAttachmentUrl('http://localhost:8080/api/v1/sessions/s/attachments/a'), false);
  assert.equal(isSafeAttachmentUrl('javascript:alert(1)'), false);
  assert.equal(isSafeAttachmentUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeAttachmentUrl('//evil.com/path'), false);
});

test('P2-05: malformed paths are rejected', () => {
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/'), false);
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/sess-1/attachments/'), false);
  assert.equal(isSafeAttachmentUrl('/api/v2/sessions/sess-1/attachments/att-1'), false);
  assert.equal(isSafeAttachmentUrl('/other/path'), false);
  assert.equal(isSafeAttachmentUrl(undefined), false);
  assert.equal(isSafeAttachmentUrl(''), false);
});

// --- Model-capability-aware attachment validation ---

const CONSERVATIVE_CAPS: ModelCapabilities = {
  tools: true,
  nativeJsonSchema: false,
  nativeJsonSchemaWithTools: false,
  namedToolChoice: false,
  inputModalities: ['TEXT', 'TEXT_DOCUMENT'],
  allowedMimeTypes: ['application/json', 'text/csv', 'text/markdown', 'text/plain'],
  maxFileBytes: ATTACHMENT_LIMITS.maxFileBytes,
  maxRequestBytes: ATTACHMENT_LIMITS.maxRequestBytes,
  maxAttachmentsPerMessage: ATTACHMENT_LIMITS.maxAttachmentsPerMessage,
  maxAttachmentsPerRequest: 16,
};

const DEMO_CAPS: ModelCapabilities = {
  tools: true,
  nativeJsonSchema: true,
  nativeJsonSchemaWithTools: true,
  namedToolChoice: true,
  inputModalities: ['TEXT', 'IMAGE', 'PDF', 'TEXT_DOCUMENT'],
  allowedMimeTypes: [...ATTACHMENT_LIMITS.allowedMimeTypes],
  maxFileBytes: ATTACHMENT_LIMITS.maxFileBytes,
  maxRequestBytes: ATTACHMENT_LIMITS.maxRequestBytes,
  maxAttachmentsPerMessage: ATTACHMENT_LIMITS.maxAttachmentsPerMessage,
  maxAttachmentsPerRequest: 16,
};

const TEXT_ONLY_CAPS: ModelCapabilities = {
  tools: true,
  nativeJsonSchema: false,
  nativeJsonSchemaWithTools: false,
  namedToolChoice: false,
  inputModalities: ['TEXT'],
  allowedMimeTypes: [],
  maxFileBytes: ATTACHMENT_LIMITS.maxFileBytes,
  maxRequestBytes: ATTACHMENT_LIMITS.maxRequestBytes,
  maxAttachmentsPerMessage: 0,
  maxAttachmentsPerRequest: 0,
};

test('resolveAttachmentPolicy restricts accept list and copy for conservative capabilities', () => {
  const policy = resolveAttachmentPolicy(CONSERVATIVE_CAPS);
  assert.equal(policy.supportsAttachments, true);
  assert.deepEqual(policy.allowedMimeTypes, ['application/json', 'text/csv', 'text/markdown', 'text/plain']);
  assert.equal(policy.acceptAttribute.includes('image/'), false);
  assert.equal(policy.acceptAttribute.includes('application/pdf'), false);
  assert.match(policy.pickerLabel, /不支持图片\/PDF/);
  assert.match(policy.dropTitle, /文本附件/);
});

test('resolveAttachmentPolicy defensively drops MIME types whose modality is not declared', () => {
  const mismatched: ModelCapabilities = {
    ...CONSERVATIVE_CAPS,
    allowedMimeTypes: ['text/plain', 'application/pdf', 'image/png'],
  };
  const policy = resolveAttachmentPolicy(mismatched);
  assert.deepEqual(policy.allowedMimeTypes, ['text/plain']);
});

test('validateAttachmentFile enforces active model modalities and accepts full demo capabilities', () => {
  const ctx = { currentCount: 0, currentTotalBytes: 0 };
  const imageErr = validateAttachmentFile({ name: 'seal.png', size: 1024, mimeType: 'image/png' }, ctx, CONSERVATIVE_CAPS);
  assert.match(imageErr ?? '', /不支持图片附件/);
  assert.match(imageErr ?? '', /Demo 模式/);

  const pdfErr = validateAttachmentFile({ name: 'spec.pdf', size: 1024, mimeType: 'application/pdf' }, ctx, CONSERVATIVE_CAPS);
  assert.match(pdfErr ?? '', /不支持PDF附件/);

  assert.equal(validateAttachmentFile({ name: 'notes.md', size: 512, mimeType: 'text/markdown' }, ctx, CONSERVATIVE_CAPS), null);
  assert.equal(validateAttachmentFile({ name: 'data.json', size: 512, mimeType: 'application/json' }, ctx, CONSERVATIVE_CAPS), null);
  assert.equal(validateAttachmentFile({ name: 'seal.png', size: 1024, mimeType: 'image/png' }, ctx, DEMO_CAPS), null);
  assert.equal(validateAttachmentFile({ name: 'spec.pdf', size: 1024, mimeType: 'application/pdf' }, ctx, DEMO_CAPS), null);
});

test('text-only capabilities disable attachments and reject any file cleanly', () => {
  const policy = resolveAttachmentPolicy(TEXT_ONLY_CAPS);
  assert.equal(policy.supportsAttachments, false);
  assert.equal(policy.acceptAttribute, '');
  const err = validateAttachmentFile(
    { name: 'notes.txt', size: 128, mimeType: 'text/plain' },
    { currentCount: 0, currentTotalBytes: 0 },
    TEXT_ONLY_CAPS,
  );
  assert.match(err ?? '', /当前模型不支持上传附件/);
});

test('findUnsupportedAttachments flags staged files incompatible after model switch', () => {
  const staged = [
    { id: '1', name: 'seal.png', mimeType: 'image/png', modality: 'IMAGE' as const },
    { id: '2', name: 'notes.txt', mimeType: 'text/plain', modality: 'TEXT_DOCUMENT' as const },
    { id: '3', name: 'spec.pdf', mimeType: 'application/pdf', modality: 'PDF' as const },
  ];
  assert.deepEqual(
    findUnsupportedAttachments(staged, CONSERVATIVE_CAPS).map((item) => item.id),
    ['1', '3'],
  );
  assert.deepEqual(findUnsupportedAttachments(staged, DEMO_CAPS), []);
  assert.deepEqual(
    findUnsupportedAttachments(staged, TEXT_ONLY_CAPS).map((item) => item.id),
    ['1', '2', '3'],
  );
});
