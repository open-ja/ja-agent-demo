/**
 * P2-03 + P1-05: Pure attachment validation & bucket helpers extracted from useAttachments.ts
 * so they can be unit-tested directly (zero shadow tests).
 */

import type { AttachmentModality } from '../types.ts';

/** Drafts created before the first session exists share one isolated bucket. */
export const NEW_SESSION_ATTACHMENT_KEY = '__new__';

/** Client-side mirror of the framework AttachmentLimits defaults for instant feedback. */
export const ATTACHMENT_LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxRequestBytes: 25 * 1024 * 1024,
  maxAttachmentsPerMessage: 8,
  allowedMimeTypes: [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'application/pdf',
    'text/plain',
    'text/markdown',
    'text/csv',
    'application/json',
  ],
} as const;

const EXTENSION_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

const ALLOWED_MIME_TYPES = new Set<string>(ATTACHMENT_LIMITS.allowedMimeTypes);

const FORMAT_HINT = '仅支持 PNG、JPEG、WebP、GIF、PDF、纯文本、Markdown、CSV、JSON';

/** Storage bucket key for session-scoped attachment drafts. */
export function attachmentStorageKey(sessionId: string | null | undefined): string {
  const trimmed = sessionId?.trim();
  return trimmed ? trimmed : NEW_SESSION_ATTACHMENT_KEY;
}

/** Browsers occasionally omit or genericize a type; extension fallback is only a preflight hint. */
export function resolveMimeType(fileName: string, fileType: string): string {
  const raw = (fileType || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (raw && raw !== 'application/octet-stream') return raw;
  const name = (fileName || '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot >= 0) return EXTENSION_MIME_TYPES[name.slice(dot + 1)] ?? raw;
  return raw;
}

export function modalityForMime(mimeType: string): AttachmentModality | null {
  if (mimeType.startsWith('image/')) return 'IMAGE';
  if (mimeType === 'application/pdf') return 'PDF';
  if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'TEXT_DOCUMENT';
  return null;
}

export interface FileValidationInput {
  name: string;
  size: number;
  mimeType: string;
}

export interface FileValidationContext {
  currentCount: number;
  currentTotalBytes: number;
}

/**
 * Validates one file against the client-side attachment limits. Returns an error message when
 * the file must be rejected, or null when it is acceptable.
 */
export function validateAttachmentFile(
  file: FileValidationInput,
  context: FileValidationContext,
): string | null {
  const name = file.name || '未命名附件';
  // P2-03: reject 0-byte files locally with a clear message before any upload attempt.
  if (file.size === 0) {
    return `「${name}」是空文件（0 字节），无法上传`;
  }
  if (!file.mimeType || !ALLOWED_MIME_TYPES.has(file.mimeType)) {
    return `「${name}」格式不受支持，${FORMAT_HINT}`;
  }
  if (!modalityForMime(file.mimeType)) {
    return `「${name}」格式不受支持，${FORMAT_HINT}`;
  }
  if (file.size > ATTACHMENT_LIMITS.maxFileBytes) {
    return `「${name}」超过单文件大小上限 10 MiB`;
  }
  if (context.currentCount >= ATTACHMENT_LIMITS.maxAttachmentsPerMessage) {
    return `单条消息最多添加 ${ATTACHMENT_LIMITS.maxAttachmentsPerMessage} 个附件，「${name}」未添加`;
  }
  if (context.currentTotalBytes + file.size > ATTACHMENT_LIMITS.maxRequestBytes) {
    return `附件总大小不能超过 25 MiB，「${name}」未添加`;
  }
  return null;
}

/**
 * P1-05: removes ONLY the specified attachment IDs from a bucket, preserving files added while
 * a submission was in flight. Returns `{ remaining, removed }`.
 */
export function removeAttachmentsByIds<T extends { id: string }>(
  items: T[],
  ids: string[],
): { remaining: T[]; removed: T[] } {
  if (!Array.isArray(ids) || ids.length === 0) return { remaining: items, removed: [] };
  const idSet = new Set(ids);
  const removed = items.filter((item) => idSet.has(item.id));
  const remaining = items.filter((item) => !idSet.has(item.id));
  return { remaining, removed };
}
