import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeAttachmentUrl } from '../utils.ts';

/**
 * P2-05: centralized canonical attachment URL validator (real production helper, shared by
 * AttachmentItem thumbnails and AttachmentPreview).
 */

test('P2-05: canonical same-origin attachment URLs are accepted', () => {
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/sess-1/attachments/att-1'), true);
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/abc%20def/attachments/xyz'), true);
});

test('P2-05: blob: Object URLs (local drafts) are accepted', () => {
  assert.equal(isSafeAttachmentUrl('blob:https://example.com/uuid'), true);
});

test('P2-05: cross-origin, absolute, javascript: and data: URLs are rejected', () => {
  assert.equal(isSafeAttachmentUrl('https://evil.com/api/v1/sessions/s/a/attachments/b'), false);
  assert.equal(isSafeAttachmentUrl('http://localhost:8080/api/v1/sessions/s/attachments/a'), false);
  assert.equal(isSafeAttachmentUrl('javascript:alert(1)'), false);
  assert.equal(isSafeAttachmentUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeAttachmentUrl('//evil.com/path'), false);
});

test('P2-05: malformed paths and empty values are rejected', () => {
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/'), false);
  assert.equal(isSafeAttachmentUrl('/api/v1/sessions/sess-1/attachments/'), false);
  assert.equal(isSafeAttachmentUrl('/api/v2/sessions/sess-1/attachments/att-1'), false);
  assert.equal(isSafeAttachmentUrl('/other/path'), false);
  assert.equal(isSafeAttachmentUrl(undefined), false);
  assert.equal(isSafeAttachmentUrl(null), false);
  assert.equal(isSafeAttachmentUrl(''), false);
});
