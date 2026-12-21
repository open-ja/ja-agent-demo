import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Tests for session-scoped draft isolation and per-session attachment settlement (P1-05).
 * These verify the pure logic without mounting React components.
 */

/** Mirrors the session-scoped draft text store from StudioProvider.tsx. */
class SessionDraftStore {
  private drafts: Record<string, string> = {};

  get(sessionId: string | null): string {
    const key = sessionId ?? '__new__';
    return this.drafts[key] ?? '';
  }

  set(sessionId: string | null, text: string): void {
    const key = sessionId ?? '__new__';
    this.drafts[key] = text;
  }

  clear(sessionId: string | null): void {
    const key = sessionId ?? '__new__';
    delete this.drafts[key];
  }
}

test('P1-05: switching sessions preserves each session\'s own draft text', () => {
  const store = new SessionDraftStore();
  store.set('sess-A', 'draft for A');
  store.set('sess-B', 'draft for B');

  // Switch to A — sees A's draft.
  assert.equal(store.get('sess-A'), 'draft for A');
  // Switch to B — sees B's draft, NOT A's.
  assert.equal(store.get('sess-B'), 'draft for B');
  // Switch back to A — A's draft is preserved.
  assert.equal(store.get('sess-A'), 'draft for A');
});

test('P1-05: clearing session A\'s draft does not affect session B', () => {
  const store = new SessionDraftStore();
  store.set('sess-A', 'draft A');
  store.set('sess-B', 'draft B');
  store.clear('sess-A');
  assert.equal(store.get('sess-A'), '');
  assert.equal(store.get('sess-B'), 'draft B');
});

test('P1-05: new-session bucket (__new__) is isolated from named sessions', () => {
  const store = new SessionDraftStore();
  store.set(null, 'new session draft');
  store.set('sess-A', 'session A draft');
  assert.equal(store.get(null), 'new session draft');
  assert.equal(store.get('sess-A'), 'session A draft');
});

/** Mirrors removeAttachmentsByIds from useAttachments.ts (P1-05). */
interface DraftItem {
  id: string;
  name: string;
}

function removeByIds(items: DraftItem[], ids: string[]): { remaining: DraftItem[]; removed: DraftItem[] } {
  const idSet = new Set(ids);
  const removed = items.filter((item) => idSet.has(item.id));
  const remaining = items.filter((item) => !idSet.has(item.id));
  return { remaining, removed };
}

test('P1-05: removeAttachmentsByIds removes ONLY the submitted IDs', () => {
  const items: DraftItem[] = [
    { id: 'att-1', name: 'file1.png' },
    { id: 'att-2', name: 'file2.pdf' },
    { id: 'att-3', name: 'file3.txt' },
  ];
  // Submission captured att-1 and att-2; att-3 was added while the request was in flight.
  const { remaining, removed } = removeByIds(items, ['att-1', 'att-2']);
  assert.deepEqual(removed.map((i) => i.id), ['att-1', 'att-2']);
  assert.deepEqual(remaining.map((i) => i.id), ['att-3']);
});

test('P1-05: removing from session A does not touch session B\'s attachments', () => {
  const buckets: Record<string, DraftItem[]> = {
    'sess-A': [{ id: 'a-1', name: 'a.png' }, { id: 'a-2', name: 'b.png' }],
    'sess-B': [{ id: 'b-1', name: 'c.png' }],
  };
  const idSet = new Set(['a-1', 'a-2']);
  buckets['sess-A'] = buckets['sess-A'].filter((item) => !idSet.has(item.id));
  assert.equal(buckets['sess-A'].length, 0);
  assert.equal(buckets['sess-B'].length, 1);
  assert.equal(buckets['sess-B'][0].id, 'b-1');
});

test('P1-05: removing non-existent IDs is a no-op', () => {
  const items: DraftItem[] = [{ id: 'att-1', name: 'file.png' }];
  const { remaining, removed } = removeByIds(items, ['att-999']);
  assert.equal(removed.length, 0);
  assert.equal(remaining.length, 1);
});

test('P1-05: empty ID list is a no-op', () => {
  const items: DraftItem[] = [{ id: 'att-1', name: 'file.png' }];
  const { remaining, removed } = removeByIds(items, []);
  assert.equal(removed.length, 0);
  assert.equal(remaining.length, 1);
});

/** Mirrors the 0-byte file rejection from useAttachments.ts (P2-03). */
function validateFileSize(size: number, name: string): string | null {
  if (size === 0) return `「${name}」是空文件（0 字节），无法上传`;
  return null;
}

test('P2-03: 0-byte files are rejected locally with a clear message', () => {
  assert.match(validateFileSize(0, 'empty.png') ?? '', /空文件/);
  assert.match(validateFileSize(0, 'empty.png') ?? '', /0 字节/);
  assert.equal(validateFileSize(1024, 'ok.png'), null);
});

/** Mirrors normalizeFileForTransport from lib/api.ts (P2-03). */
const KNOWN_MIME: Record<string, string> = {
  png: 'image/png',
  pdf: 'application/pdf',
  txt: 'text/plain',
};

function resolveTransportMime(fileName: string, fileType: string): string {
  const raw = (fileType || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (raw && raw !== 'application/octet-stream') return raw;
  const name = fileName.trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return raw;
  return KNOWN_MIME[name.slice(dot + 1)] ?? raw;
}

test('P2-03: MIME fallback resolves valid type when file.type is empty', () => {
  assert.equal(resolveTransportMime('photo.png', ''), 'image/png');
  assert.equal(resolveTransportMime('doc.pdf', ''), 'application/pdf');
});

test('P2-03: MIME fallback resolves valid type when file.type is octet-stream', () => {
  assert.equal(resolveTransportMime('photo.png', 'application/octet-stream'), 'image/png');
  assert.equal(resolveTransportMime('notes.txt', 'application/octet-stream'), 'text/plain');
});

test('P2-03: explicit non-generic file.type is preserved', () => {
  assert.equal(resolveTransportMime('photo.png', 'image/png'), 'image/png');
  assert.equal(resolveTransportMime('photo.jpg', 'image/jpeg'), 'image/jpeg');
});

test('P2-03: unknown extension with empty type stays empty (rejected by caller)', () => {
  assert.equal(resolveTransportMime('file.xyz', ''), '');
});

/** Mirrors the canonical attachment URL validation from AttachmentPreview.tsx (P2-05). */
const CANONICAL_URL = /^\/api\/v1\/sessions\/[^/]+\/attachments\/[^/]+$/;

function isSafePreviewUrl(url: string | undefined): boolean {
  if (!url) return false;
  if (url.startsWith('blob:')) return true;
  return CANONICAL_URL.test(url);
}

test('P2-05: canonical same-origin attachment URLs are accepted', () => {
  assert.equal(isSafePreviewUrl('/api/v1/sessions/sess-1/attachments/att-1'), true);
  assert.equal(isSafePreviewUrl('/api/v1/sessions/abc%20def/attachments/xyz'), true);
});

test('P2-05: blob: Object URLs (local drafts) are accepted', () => {
  assert.equal(isSafePreviewUrl('blob:https://example.com/uuid'), true);
});

test('P2-05: cross-origin, absolute, and javascript: URLs are rejected', () => {
  assert.equal(isSafePreviewUrl('https://evil.com/api/v1/sessions/s/a/attachments/b'), false);
  assert.equal(isSafePreviewUrl('http://localhost:8080/api/v1/sessions/s/attachments/a'), false);
  assert.equal(isSafePreviewUrl('javascript:alert(1)'), false);
  assert.equal(isSafePreviewUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafePreviewUrl('//evil.com/path'), false);
});

test('P2-05: malformed paths are rejected', () => {
  assert.equal(isSafePreviewUrl('/api/v1/sessions/'), false);
  assert.equal(isSafePreviewUrl('/api/v1/sessions/sess-1/attachments/'), false);
  assert.equal(isSafePreviewUrl('/api/v2/sessions/sess-1/attachments/att-1'), false);
  assert.equal(isSafePreviewUrl('/other/path'), false);
  assert.equal(isSafePreviewUrl(undefined), false);
  assert.equal(isSafePreviewUrl(''), false);
});
