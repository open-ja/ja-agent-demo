export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ');
}

/** Storage can be denied by browser policy; preferences must never break the workspace. */
export function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore quota/privacy-mode failures for non-critical preferences.
  }
}

export function sessionStorageGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function sessionStorageSet(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Sequence persistence is an optimization; in-memory replay still works.
  }
}

export function sessionStorageRemove(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Nothing else is required when storage is unavailable.
  }
}

/** Clipboard API requires a secure context, so keep a selection-based fallback for LAN previews. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('浏览器未允许复制，请手动选择文本复制');
}

export function createOperationKey(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function titleFromText(text: string): string {
  const firstLine = text.trim().split(/\r?\n/, 1)[0] ?? '新的会话';
  return firstLine.length > 28 ? `${firstLine.slice(0, 28)}…` : firstLine;
}

export function truncate(text: string, length = 80): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > length ? `${normalized.slice(0, length)}…` : normalized;
}

/** Relative labels stay compact in the session rail while absolute dates remain available on hover. */
export function formatRelativeTime(value: string): string {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return '';
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const absolute = Math.abs(seconds);
  const formatter = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
  if (absolute < 60) return formatter.format(seconds, 'second');
  if (absolute < 3600) return formatter.format(Math.round(seconds / 60), 'minute');
  if (absolute < 86400) return formatter.format(Math.round(seconds / 3600), 'hour');
  if (absolute < 604800) return formatter.format(Math.round(seconds / 86400), 'day');
  return new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(timestamp);
}

export function prettyValue(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * P2-05: canonical same-origin relative attachment path pattern. Only URLs matching this
 * pattern (or locally created blob: Object URLs) are trusted for rendering attachment
 * previews — absolute/cross-origin/javascript:/data: URLs are rejected.
 */
const CANONICAL_ATTACHMENT_URL = /^\/api\/v1\/sessions\/[^/]+\/attachments\/[^/]+$/;

/** Centralized attachment URL validator shared by thumbnails and the preview modal (P2-05). */
export function isSafeAttachmentUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  // Draft Object URLs (blob:) are created locally and are safe.
  if (url.startsWith('blob:')) return true;
  return CANONICAL_ATTACHMENT_URL.test(url);
}

export function roleLabel(role: string): string {
  const labels: Record<string, string> = {
    user: '用户',
    assistant: '助手',
    tool: '工具',
    system: '系统',
    compaction: '上下文压缩',
  };
  return labels[role] ?? role;
}
