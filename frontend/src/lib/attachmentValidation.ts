/**
 * P2-03 + P1-05: Pure attachment validation & bucket helpers extracted from useAttachments.ts
 * so they can be unit-tested directly (zero shadow tests).
 */

import type { AttachmentModality, ModelCapabilities } from '../types.ts';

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

const MIME_LABELS: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
  'application/pdf': 'PDF',
  'text/plain': '纯文本',
  'text/markdown': 'Markdown',
  'text/csv': 'CSV',
  'application/json': 'JSON',
};

const MODALITY_LABELS: Record<AttachmentModality, string> = {
  TEXT: '文本',
  IMAGE: '图片',
  PDF: 'PDF',
  TEXT_DOCUMENT: '文本',
};

export interface AttachmentCapabilityPolicy {
  allowedModalities: Set<AttachmentModality>;
  allowedMimeTypes: string[];
  allowedMimeTypeSet: Set<string>;
  maxFileBytes: number;
  maxRequestBytes: number;
  maxAttachmentsPerMessage: number;
  supportsAttachments: boolean;
  acceptAttribute: string;
  formatSummary: string;
  pickerLabel: string;
  dropTitle: string;
}

function isAttachmentModality(value: string): value is AttachmentModality {
  return value === 'IMAGE' || value === 'PDF' || value === 'TEXT_DOCUMENT';
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function formatByteLimit(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib) {
    const value = bytes / mib;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MiB`;
  }
  const kib = 1024;
  if (bytes >= kib) {
    const value = bytes / kib;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

function joinWithDunhao(labels: string[]): string {
  return labels.join('、');
}

function buildCapabilityCopy(
  allowedModalities: Set<AttachmentModality>,
  allowedMimeTypes: string[],
  supportsAttachments: boolean,
): Pick<AttachmentCapabilityPolicy, 'formatSummary' | 'pickerLabel' | 'dropTitle'> {
  if (!supportsAttachments) {
    return {
      formatSummary: '',
      pickerLabel: '当前模型不支持上传附件',
      dropTitle: '当前模型不支持附件',
    };
  }
  const orderedMimeLabels: string[] = [];
  for (const mime of ATTACHMENT_LIMITS.allowedMimeTypes) {
    if (allowedMimeTypes.includes(mime)) {
      orderedMimeLabels.push(MIME_LABELS[mime] ?? mime);
    }
  }
  for (const mime of allowedMimeTypes) {
    if (!(mime in MIME_LABELS)) {
      orderedMimeLabels.push(mime);
    }
  }
  const formatSummary = joinWithDunhao(orderedMimeLabels);

  const hasImage = allowedModalities.has('IMAGE');
  const hasPdf = allowedModalities.has('PDF');
  const hasText = allowedModalities.has('TEXT_DOCUMENT');

  const unsupportedLabels: string[] = [];
  if (!hasImage) unsupportedLabels.push('图片');
  if (!hasPdf) unsupportedLabels.push('PDF');

  const supportedShortLabels: string[] = [];
  if (hasImage) supportedShortLabels.push('图片');
  if (hasPdf) supportedShortLabels.push('PDF');
  if (hasText) supportedShortLabels.push('文本');

  const unsupportedHint = unsupportedLabels.length > 0
    ? `；当前模型不支持${unsupportedLabels.join('/')}`
    : '';
  const pickerLabel = hasImage && hasPdf && hasText
    ? '添加附件（图片、PDF 或文本）'
    : `添加附件（${formatSummary}${unsupportedHint}）`;

  let dropTitle: string;
  if (hasImage && hasPdf && hasText) {
    dropTitle = '释放以添加图片、PDF 或文本附件';
  } else if (supportedShortLabels.length === 1) {
    dropTitle = `释放以添加${supportedShortLabels[0]}附件`;
  } else {
    dropTitle = `释放以添加${supportedShortLabels.join('或')}附件`;
  }

  return { formatSummary, pickerLabel, dropTitle };
}

/**
 * Derives the effective attachment policy from backend model capabilities.
 *
 * When capabilities are unavailable (initial load), fall back to framework defaults so existing
 * behavior stays intact. When capabilities are present, intersect MIME types with declared
 * modalities defensively so a misconfigured server list can never widen the UI allow-list.
 */
export function resolveAttachmentPolicy(
  capabilities?: ModelCapabilities | null,
): AttachmentCapabilityPolicy {
  if (!capabilities) {
    const defaultMimeTypes = [...ATTACHMENT_LIMITS.allowedMimeTypes];
    const allowedModalities = new Set<AttachmentModality>(['IMAGE', 'PDF', 'TEXT_DOCUMENT']);
    const copy = buildCapabilityCopy(allowedModalities, defaultMimeTypes, true);
    return {
      allowedModalities,
      allowedMimeTypes: defaultMimeTypes,
      allowedMimeTypeSet: new Set(defaultMimeTypes),
      maxFileBytes: ATTACHMENT_LIMITS.maxFileBytes,
      maxRequestBytes: ATTACHMENT_LIMITS.maxRequestBytes,
      maxAttachmentsPerMessage: ATTACHMENT_LIMITS.maxAttachmentsPerMessage,
      supportsAttachments: true,
      acceptAttribute: defaultMimeTypes.join(','),
      ...copy,
    };
  }

  const allowedModalities = new Set<AttachmentModality>();
  for (const modality of capabilities.inputModalities ?? []) {
    const normalized = typeof modality === 'string' ? modality.trim().toUpperCase() : '';
    if (isAttachmentModality(normalized)) {
      allowedModalities.add(normalized);
    }
  }

  const allowedMimeTypeSet = new Set<string>();
  for (const mime of capabilities.allowedMimeTypes ?? []) {
    const normalized = (mime || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!normalized) continue;
    const modality = modalityForMime(normalized);
    if (modality && allowedModalities.has(modality)) {
      allowedMimeTypeSet.add(normalized);
    }
  }
  const allowedMimeTypes = Array.from(allowedMimeTypeSet);
  const maxFileBytes = positiveLimit(capabilities.maxFileBytes, ATTACHMENT_LIMITS.maxFileBytes);
  const maxRequestBytes = positiveLimit(capabilities.maxRequestBytes, ATTACHMENT_LIMITS.maxRequestBytes);
  const maxAttachmentsPerMessage = nonNegativeLimit(
    capabilities.maxAttachmentsPerMessage,
    ATTACHMENT_LIMITS.maxAttachmentsPerMessage,
  );
  const supportsAttachments = allowedModalities.size > 0
    && allowedMimeTypes.length > 0
    && maxAttachmentsPerMessage > 0;
  const copy = buildCapabilityCopy(allowedModalities, allowedMimeTypes, supportsAttachments);

  return {
    allowedModalities,
    allowedMimeTypes,
    allowedMimeTypeSet,
    maxFileBytes,
    maxRequestBytes,
    maxAttachmentsPerMessage,
    supportsAttachments,
    acceptAttribute: allowedMimeTypes.join(','),
    ...copy,
  };
}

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
 * Validates one file against both framework attachment limits and the active model's
 * capabilities. Returns an error message when the file must be rejected, or null when valid.
 */
export function validateAttachmentFile(
  file: FileValidationInput,
  context: FileValidationContext,
  capabilities?: ModelCapabilities | null,
): string | null {
  const name = file.name || '未命名附件';
  const policy = resolveAttachmentPolicy(capabilities);
  // P2-03: reject 0-byte files locally with a clear message before any upload attempt.
  if (file.size === 0) {
    return `「${name}」是空文件（0 字节），无法上传`;
  }
  if (!policy.supportsAttachments) {
    return `当前模型不支持上传附件，请移除「${name}」或在设置中切换支持多模态的模型 / Demo 模式`;
  }
  const modality = file.mimeType ? modalityForMime(file.mimeType) : null;
  if (file.mimeType && ALLOWED_MIME_TYPES.has(file.mimeType) && modality) {
    if (!policy.allowedModalities.has(modality) || !policy.allowedMimeTypeSet.has(file.mimeType)) {
      const typeLabel = modality === 'TEXT_DOCUMENT' ? '该类型文本文件' : `${MODALITY_LABELS[modality]}附件`;
      return `当前模型不支持${typeLabel}（「${name}」），仅支持 ${policy.formatSummary}；可在设置中切换支持多模态的模型或 Demo 模式`;
    }
  } else if (!file.mimeType || !policy.allowedMimeTypeSet.has(file.mimeType) || !modality) {
    return `「${name}」格式不受支持，仅支持 ${policy.formatSummary}`;
  }
  if (file.size > policy.maxFileBytes) {
    return `「${name}」超过单文件大小上限 ${formatByteLimit(policy.maxFileBytes)}`;
  }
  if (context.currentCount >= policy.maxAttachmentsPerMessage) {
    return `单条消息最多添加 ${policy.maxAttachmentsPerMessage} 个附件，「${name}」未添加`;
  }
  if (context.currentTotalBytes + file.size > policy.maxRequestBytes) {
    return `附件总大小不能超过 ${formatByteLimit(policy.maxRequestBytes)}，「${name}」未添加`;
  }
  return null;
}

/**
 * Returns already-staged attachments that are incompatible with the active model capabilities
 * (for example after switching from Demo mode to a text-only live route in Settings).
 */
export function findUnsupportedAttachments<T extends { mimeType: string; modality: AttachmentModality }>(
  items: readonly T[],
  capabilities?: ModelCapabilities | null,
): T[] {
  if (items.length === 0 || !capabilities) return [];
  const policy = resolveAttachmentPolicy(capabilities);
  if (!policy.supportsAttachments) return [...items];
  return items.filter(
    (item) => !policy.allowedModalities.has(item.modality)
      || !policy.allowedMimeTypeSet.has((item.mimeType || '').toLowerCase()),
  );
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
