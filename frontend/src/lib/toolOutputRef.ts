/* SPDX-License-Identifier: Apache-2.0 */

/**
 * Pure parser for offloaded Ja tool-output pointers and structured `details.offload` metadata.
 *
 * Kept free of DOM/React imports so Node's native TS test runner executes unit tests directly.
 *
 * @author kongweiguang
 */

export interface ToolOutputRef {
  outputId: string;
  totalLines?: number;
  totalBytes?: number;
  reason?: string;
  previewText?: string;
}

const OFFLOAD_POINTER_REGEX = /\[full output offloaded:\s*([^\]]+)\]/i;

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractFromRecord(raw: unknown): ToolOutputRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const offload = (record.offload && typeof record.offload === 'object' && !Array.isArray(record.offload))
    ? record.offload as Record<string, unknown>
    : null;
  const details = (record.details && typeof record.details === 'object' && !Array.isArray(record.details))
    ? record.details as Record<string, unknown>
    : null;
  const detailsOffload = (details?.offload && typeof details.offload === 'object' && !Array.isArray(details.offload))
    ? details.offload as Record<string, unknown>
    : null;

  const candidate = offload ?? detailsOffload ?? record;
  const outputId = asNonEmptyString(candidate.outputId);
  if (!outputId) return null;

  const totalBytes = parsePositiveInt(candidate.totalBytes);
  const totalLines = parsePositiveInt(candidate.totalLines);
  const reason = asNonEmptyString(candidate.reason);

  return {
    outputId,
    ...(totalLines !== undefined ? { totalLines } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * Parses an offloaded tool-output pointer string emitted by `OffloadingToolOutputProjector`:
 * `[full output offloaded: outputId=..., totalBytes=..., totalLines=...; call read_tool_output ...]`
 */
export function parseToolOutputPointer(text: string): ToolOutputRef | null {
  if (!text) return null;
  const match = OFFLOAD_POINTER_REGEX.exec(text);
  if (!match) return null;

  const body = match[1];
  const outputIdMatch = /outputId\s*=\s*([^,;\s\]]+)/i.exec(body);
  const outputId = outputIdMatch?.[1]?.trim();
  if (!outputId) return null;

  const totalBytesMatch = /totalBytes\s*=\s*(\d+)/i.exec(body);
  const totalLinesMatch = /totalLines\s*=\s*(\d+)/i.exec(body);
  const totalBytes = totalBytesMatch ? parsePositiveInt(totalBytesMatch[1]) : undefined;
  const totalLines = totalLinesMatch ? parsePositiveInt(totalLinesMatch[1]) : undefined;

  return {
    outputId,
    ...(totalLines !== undefined ? { totalLines } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    previewText: text,
  };
}

/**
 * Extracts a `ToolOutputRef` from any `ToolCall.result` (string pointer, JSON string containing
 * `offload` metadata, or structured object with `offload` / `details.offload` / `outputId`).
 */
export function parseToolOutputRef(result: unknown): ToolOutputRef | null {
  if (result === null || result === undefined) return null;

  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (!trimmed) return null;

    const pointerRef = parseToolOutputPointer(trimmed);
    if (pointerRef) return pointerRef;

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const fromJson = extractFromRecord(parsed);
        if (fromJson) return { ...fromJson, previewText: trimmed };
      } catch {
        // Not valid JSON; ignore.
      }
    }
    return null;
  }

  return extractFromRecord(result);
}

/** Formats byte size compactly for tool-output badges (`B`, `KB`, `MB`). */
export function formatToolOutputBytes(bytes: number | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export interface ToolOutputFooterInput {
  activeQuery: string;
  startLine: number;
  loading: boolean;
  slice: {
    startLine: number;
    endLine: number;
    totalLines: number;
    truncated: boolean;
    totalMatches: number;
  } | null;
  fallbackTotalLines?: number;
}

export interface ToolOutputFooterState {
  isSearching: boolean;
  showPagination: boolean;
  canPrev: boolean;
  canNext: boolean;
  summaryText: string;
  truncationHint: string | null;
}

/**
 * Computes footer summary and pagination visibility for `ToolOutputDrawer`.
 * Search mode ignores `startLine` on the backend, so line-offset Previous/Next
 * controls are hidden and replaced with a match-range summary.
 *
 * @author kongweiguang
 */
export function resolveToolOutputFooterState(input: ToolOutputFooterInput): ToolOutputFooterState {
  const isSearching = Boolean(input.activeQuery.trim());
  const totalLines = input.slice?.totalLines ?? input.fallbackTotalLines;
  if (!input.slice) {
    return {
      isSearching,
      showPagination: !isSearching,
      canPrev: false,
      canNext: false,
      summaryText: '—',
      truncationHint: null,
    };
  }
  const rangeStart = input.slice.startLine;
  const rangeEnd = input.slice.endLine;
  const totalSuffix = totalLines !== undefined ? ` / 共 ${totalLines.toLocaleString()} 行` : '';
  if (isSearching) {
    return {
      isSearching: true,
      showPagination: false,
      canPrev: false,
      canNext: false,
      summaryText: `命中 ${input.slice.totalMatches} 处（分布于第 ${rangeStart}–${rangeEnd} 行${totalSuffix}）`,
      truncationHint: input.slice.truncated ? '匹配结果最多显示 200 条' : null,
    };
  }
  const canPrev = input.startLine > 1 && !input.loading;
  const canNext = Boolean(
    input.slice.truncated || (totalLines !== undefined && input.slice.endLine < totalLines),
  ) && !input.loading;
  return {
    isSearching: false,
    showPagination: true,
    canPrev,
    canNext,
    summaryText: `第 ${rangeStart}–${rangeEnd} 行${totalSuffix}`,
    truncationHint: null,
  };
}
