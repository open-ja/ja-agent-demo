import { useCallback, useEffect, useRef, useState } from 'react';
import type { AttachmentDraftController, AttachmentModality, DraftAttachment } from '../types';
import { createOperationKey } from '../lib/utils.ts';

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

function storageKey(sessionId: string | null | undefined): string {
  const trimmed = sessionId?.trim();
  return trimmed ? trimmed : NEW_SESSION_ATTACHMENT_KEY;
}

/** Browsers occasionally omit or genericize a type; extension fallback is only a preflight hint. */
function resolveMimeType(file: File): string {
  const raw = (file.type || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (raw && raw !== 'application/octet-stream') return raw;
  const name = (file.name || '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot >= 0) return EXTENSION_MIME_TYPES[name.slice(dot + 1)] ?? raw;
  return raw;
}

function modalityForMime(mimeType: string): AttachmentModality | null {
  if (mimeType.startsWith('image/')) return 'IMAGE';
  if (mimeType === 'application/pdf') return 'PDF';
  if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'TEXT_DOCUMENT';
  return null;
}

function createPreviewUrl(file: File): string | undefined {
  try {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
    return URL.createObjectURL(file);
  } catch {
    return undefined;
  }
}

/** Revocation is best-effort: an already-released URL must never block draft cleanup. */
function revokePreviewUrl(url: string | undefined): void {
  if (!url) return;
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  } catch {
    // Ignore browsers that reject revoking an expired Object URL.
  }
}

interface SessionAttachmentBucket {
  items: DraftAttachment[];
  errors: string[];
}

type AttachmentBuckets = Record<string, SessionAttachmentBucket>;

const EMPTY_BUCKET: SessionAttachmentBucket = { items: [], errors: [] };

/** Internal helpers let StudioProvider transfer drafts on session creation and release them on delete. */
export interface UseAttachmentsResult extends AttachmentDraftController {
  getAttachments: (sessionId?: string | null) => DraftAttachment[];
  transferDrafts: (fromSessionId: string | null | undefined, toSessionId: string) => void;
  clearSession: (sessionId: string | null | undefined) => void;
  /**
   * Removes ONLY the specified attachment IDs from the target session bucket, preserving any
   * files added while a submission was in flight (P1-05). Returns the removed items so the
   * caller can revoke their Object URLs.
   */
  removeAttachmentsByIds: (sessionId: string | null | undefined, ids: string[]) => DraftAttachment[];
}

/**
 * Per-session staged attachment drafts with client-side preflight validation.
 *
 * Object URLs are created for previewable images/PDFs only and revoked on removal, clear,
 * session deletion and unmount; validation errors never discard already valid drafts.
 */
export function useAttachments(activeSessionId: string | null | undefined): UseAttachmentsResult {
  const [buckets, setBuckets] = useState<AttachmentBuckets>({});
  const bucketsRef = useRef<AttachmentBuckets>({});
  const activeKey = storageKey(activeSessionId);
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;

  const commit = useCallback((updater: (current: AttachmentBuckets) => AttachmentBuckets): void => {
    const current = bucketsRef.current;
    const next = updater(current);
    if (next === current) return;
    bucketsRef.current = next;
    setBuckets(next);
  }, []);

  /** Validates and stages picker, drop or clipboard files for the active session bucket. */
  const addFiles = useCallback((input: FileList | File[]): void => {
    const incoming = Array.from(input ?? []);
    if (incoming.length === 0) return;
    const key = activeKeyRef.current;
    const existing = bucketsRef.current[key] ?? EMPTY_BUCKET;
    let count = existing.items.length;
    let totalBytes = existing.items.reduce((sum, item) => sum + item.sizeBytes, 0);
    const accepted: DraftAttachment[] = [];
    const errors: string[] = [];

    for (const file of incoming) {
      const name = file.name || '未命名附件';
      // P2-03: reject 0-byte files locally with a clear message before any upload attempt.
      if (file.size === 0) {
        errors.push(`「${name}」是空文件（0 字节），无法上传`);
        continue;
      }
      const mimeType = resolveMimeType(file);
      if (!mimeType || !ALLOWED_MIME_TYPES.has(mimeType)) {
        errors.push(`「${name}」格式不受支持，${FORMAT_HINT}`);
        continue;
      }
      const modality = modalityForMime(mimeType);
      if (!modality) {
        errors.push(`「${name}」格式不受支持，${FORMAT_HINT}`);
        continue;
      }
      if (file.size > ATTACHMENT_LIMITS.maxFileBytes) {
        errors.push(`「${name}」超过单文件大小上限 10 MiB`);
        continue;
      }
      if (count >= ATTACHMENT_LIMITS.maxAttachmentsPerMessage) {
        errors.push(`单条消息最多添加 ${ATTACHMENT_LIMITS.maxAttachmentsPerMessage} 个附件，「${name}」未添加`);
        continue;
      }
      if (totalBytes + file.size > ATTACHMENT_LIMITS.maxRequestBytes) {
        errors.push(`附件总大小不能超过 25 MiB，「${name}」未添加`);
        continue;
      }
      const previewUrl = modality === 'IMAGE' || modality === 'PDF' ? createPreviewUrl(file) : undefined;
      accepted.push({
        id: createOperationKey(),
        file,
        name,
        mimeType,
        sizeBytes: file.size,
        modality,
        ...(previewUrl ? { previewUrl } : {}),
      });
      count += 1;
      totalBytes += file.size;
    }

    if (accepted.length === 0 && errors.length === 0) return;

    commit((current) => {
      const base = current[key] ?? EMPTY_BUCKET;
      return {
        ...current,
        [key]: {
          items: [...base.items, ...accepted],
          errors: errors.length > 0 ? [...base.errors, ...errors].slice(-8) : base.errors,
        },
      };
    });
  }, [commit]);

  /** Removes one staged attachment and immediately releases its Object URL. */
  const removeAttachment = useCallback((id: string): void => {
    const key = activeKeyRef.current;
    const existing = bucketsRef.current[key];
    const target = existing?.items.find((item) => item.id === id);
    if (!existing || !target) return;
    revokePreviewUrl(target.previewUrl);
    commit((current) => {
      const base = current[key] ?? EMPTY_BUCKET;
      return {
        ...current,
        [key]: {
          items: base.items.filter((item) => item.id !== id),
          errors: base.errors,
        },
      };
    });
  }, [commit]);

  /** Clears every staged attachment and validation message for the active session. */
  const clearAttachments = useCallback((): void => {
    const key = activeKeyRef.current;
    const existing = bucketsRef.current[key];
    if (!existing || (existing.items.length === 0 && existing.errors.length === 0)) return;
    for (const item of existing.items) revokePreviewUrl(item.previewUrl);
    commit((current) => ({ ...current, [key]: { items: [], errors: [] } }));
  }, [commit]);

  /** Dismisses validation messages while keeping staged attachments selectable for submission. */
  const clearErrors = useCallback((): void => {
    const key = activeKeyRef.current;
    const existing = bucketsRef.current[key];
    if (!existing || existing.errors.length === 0) return;
    commit((current) => {
      const base = current[key] ?? existing;
      return { ...current, [key]: { ...base, errors: [] } };
    });
  }, [commit]);

  const getAttachments = useCallback((sessionId?: string | null): DraftAttachment[] => {
    const key = sessionId === undefined ? activeKeyRef.current : storageKey(sessionId);
    return [...(bucketsRef.current[key]?.items ?? [])];
  }, []);

  /** Moves staged drafts when an attachment-only submission creates the first session. */
  const transferDrafts = useCallback((fromSessionId: string | null | undefined, toSessionId: string): void => {
    const fromKey = storageKey(fromSessionId);
    const toKey = storageKey(toSessionId);
    if (fromKey === toKey) return;
    const source = bucketsRef.current[fromKey];
    if (!source || (source.items.length === 0 && source.errors.length === 0)) return;
    commit((current) => {
      const from = current[fromKey] ?? EMPTY_BUCKET;
      if (from.items.length === 0 && from.errors.length === 0) return current;
      const to = current[toKey] ?? EMPTY_BUCKET;
      return {
        ...current,
        [fromKey]: { items: [], errors: [] },
        [toKey]: {
          items: [...to.items, ...from.items],
          errors: [...to.errors, ...from.errors].slice(-8),
        },
      };
    });
  }, [commit]);

  /** Releases all Object URLs for a deleted/settled session without touching other drafts. */
  const clearSession = useCallback((sessionId: string | null | undefined): void => {
    const key = storageKey(sessionId);
    const existing = bucketsRef.current[key];
    if (!existing) return;
    for (const item of existing.items) revokePreviewUrl(item.previewUrl);
    commit((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, [commit]);

  /**
   * Removes only the exact submitted attachment IDs from the target session, preserving files
   * staged while the request was in flight. Object URLs of removed items are revoked here so
   * the provider does not need to know about preview URL lifecycle (P1-05).
   */
  const removeAttachmentsByIds = useCallback((sessionId: string | null | undefined, ids: string[]): DraftAttachment[] => {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const key = storageKey(sessionId);
    const idSet = new Set(ids);
    const existing = bucketsRef.current[key];
    if (!existing) return [];
    const removed = existing.items.filter((item) => idSet.has(item.id));
    if (removed.length === 0) return [];
    for (const item of removed) revokePreviewUrl(item.previewUrl);
    commit((current) => {
      const base = current[key] ?? EMPTY_BUCKET;
      return {
        ...current,
        [key]: {
          items: base.items.filter((item) => !idSet.has(item.id)),
          errors: base.errors,
        },
      };
    });
    return removed;
  }, [commit]);

  useEffect(() => {
    return () => {
      for (const bucket of Object.values(bucketsRef.current)) {
        for (const item of bucket.items) revokePreviewUrl(item.previewUrl);
      }
      bucketsRef.current = {};
    };
  }, []);

  const activeBucket = buckets[activeKey] ?? EMPTY_BUCKET;
  const totalSizeBytes = activeBucket.items.reduce((sum, item) => sum + item.sizeBytes, 0);

  return {
    attachments: activeBucket.items,
    totalSizeBytes,
    errors: activeBucket.errors,
    addFiles,
    removeAttachment,
    clearAttachments,
    clearErrors,
    getAttachments,
    transferDrafts,
    clearSession,
    removeAttachmentsByIds,
  };
}
