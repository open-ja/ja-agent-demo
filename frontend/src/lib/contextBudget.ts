import type { ChatMessage, ContextEstimateSource } from '../types.ts';

/**
 * Pure formatting and parsing helpers for context budget telemetry and compaction UI.
 * Kept free of DOM/React dependencies so Node's native TS test runner can execute them directly.
 *
 * @author kongweiguang
 */

export type ContextTone = 'accent' | 'warning' | 'danger';

export type ParsedCompactCommand =
  | { isCompact: false }
  | { isCompact: true; customInstructions?: string };

export interface CompactionBoundaryView {
  /** Messages rendered inside the collapsed archive section above the latest boundary card. */
  archivedMessages: ChatMessage[];
  /** Latest compaction message carrying a valid boundary, rendered prominently between archive and active. */
  boundaryMessage: ChatMessage;
  /** Active messages from firstKeptEntryId onward that the model currently sees. */
  activeMessages: ChatMessage[];
}

function formatCompactDecimal(value: number): string {
  return String(Number(value.toFixed(1)));
}

/** Formats token counts concisely for tight chrome (e.g. 128K, 73.2K, 840). */
export function formatTokensCompact(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${formatCompactDecimal(value / 1_000_000)}M`;
  if (abs >= 100_000) return `${Math.round(value / 1_000)}K`;
  if (abs >= 1_000) return `${formatCompactDecimal(value / 1_000)}K`;
  return String(Math.round(value));
}

/**
 * Detects whether composer input invokes the local `/compact` slash command.
 * Rejects longer unrelated prefixes such as `/compaction` so normal prompts pass through.
 */
export function isCompactSlashPrefix(input: string): boolean {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/compact')) return false;
  if (trimmed.length === '/compact'.length) return true;
  return /\s/.test(trimmed['/compact'.length] ?? '');
}

/** Parses `/compact [customInstructions]` for local interception before chat submission. */
export function parseCompactSlashCommand(input: string): ParsedCompactCommand {
  const trimmed = input.trim();
  if (!isCompactSlashPrefix(trimmed)) return { isCompact: false };
  const rest = trimmed.slice('/compact'.length).trim();
  return rest ? { isCompact: true, customInstructions: rest } : { isCompact: true };
}

/** Computes rounded savings percentage while guarding against zero or negative gains. */
export function compactionSavedPercent(tokensBefore: number, tokensAfter: number): number {
  if (!Number.isFinite(tokensBefore) || !Number.isFinite(tokensAfter) || tokensBefore <= 0) return 0;
  if (tokensAfter >= tokensBefore) return 0;
  return Math.min(100, Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 100));
}

/** Formats compaction duration cleanly for badge metadata (e.g. `1.8s` or `420ms`). */
export function formatCompactionDuration(durationMillis?: number | null): string | null {
  if (typeof durationMillis !== 'number' || !Number.isFinite(durationMillis) || durationMillis < 0) return null;
  if (durationMillis >= 1_000) return `${Number((durationMillis / 1_000).toFixed(1))}s`;
  return `${Math.round(durationMillis)}ms`;
}

/** Maps utilization ratio to semantic Studio tokens (`accent` < 65%, `warning` 65-80%, `danger` >= 80%). */
export function contextToneFromRatio(ratio: number): ContextTone {
  if (!Number.isFinite(ratio)) return 'accent';
  if (ratio >= 0.8) return 'danger';
  if (ratio >= 0.65) return 'warning';
  return 'accent';
}

export function compactionTriggerLabel(trigger?: string | null): string {
  const normalized = (trigger ?? '').trim().toLowerCase();
  if (normalized === 'manual' || normalized === 'user') return '手动压缩';
  if (normalized.includes('overflow')) return '溢出恢复';
  return '自动压缩';
}

export function compactionStrategyLabel(strategy?: string | null): string {
  const normalized = (strategy ?? '').trim().toLowerCase();
  if (normalized.includes('deterministic') || normalized.includes('offline') || normalized.includes('fallback')) {
    return '离线摘要';
  }
  return '模型摘要';
}

export function estimateSourceLabel(source?: ContextEstimateSource | string | null): string {
  switch (source) {
    case 'PROVIDER_PLUS_DELTA':
      return '服务商真实计量 + 增量';
    case 'CALIBRATED':
      return '自校准估算';
    default:
      return '启发式估算';
  }
}

/** Translates backend skip reasons into calm, actionable Chinese copy. */
export function compactionSkipMessage(skipReason?: string | null, reason?: string | null): { title: string; description: string } {
  const normalized = (skipReason ?? '').trim().toUpperCase();
  switch (normalized) {
    case 'DISABLED':
      return { title: '自动压缩已关闭', description: '可在右侧「设置 → 上下文压缩」中重新开启' };
    case 'BELOW_THRESHOLD':
      return { title: '暂无需压缩', description: '当前上下文仍低于压缩阈值，继续对话后可再次尝试' };
    case 'NOTHING_TO_COMPACT':
      return { title: '暂无需压缩', description: '当前有效历史较少，继续对话后可再次尝试' };
    case 'NO_SAFE_BOUNDARY':
      return { title: '暂无法安全压缩', description: '当前存在未闭合的工具调用或缺少安全切分边界，请稍后重试' };
    case 'ALREADY_COMPACTED':
      return { title: '无需重复压缩', description: '当前历史边界已完成压缩，没有新增可压缩内容' };
    case 'NO_TOKEN_GAIN':
      return { title: '暂无需压缩', description: '压缩后的摘要不会明显减少 Token 占用，已保留原始历史' };
    default:
      return {
        title: '当前上下文无需压缩',
        description: reason?.trim() ? reason.trim() : '当前有效历史较少，继续对话后可再次尝试',
      };
  }
}

function isCompactionMessage(message: ChatMessage): boolean {
  return Boolean(message.compaction || message.type.toLowerCase().includes('compact'));
}

/**
 * Splits a conversation stream around the latest compaction boundary whose `firstKeptEntryId`
 * still resolves inside the active message list. Returning null keeps linear rendering unchanged
 * when no valid boundary exists yet.
 */
export function splitAtLatestCompactionBoundary(messages: ChatMessage[]): CompactionBoundaryView | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    const firstKeptEntryId = candidate.compaction?.firstKeptEntryId?.trim();
    if (!isCompactionMessage(candidate) || !firstKeptEntryId) continue;

    const keptIndex = messages.findIndex((item) => item.entryId === firstKeptEntryId);
    if (keptIndex < 0) continue;

    const archivedMessages: ChatMessage[] = [];
    const activeMessages: ChatMessage[] = [];
    for (let j = 0; j < messages.length; j += 1) {
      if (j === i) continue;
      if (j < keptIndex) archivedMessages.push(messages[j]);
      else activeMessages.push(messages[j]);
    }
    return {
      archivedMessages,
      boundaryMessage: candidate,
      activeMessages,
    };
  }
  return null;
}

/** Normalizes partial SSE context usage payloads against an existing snapshot or safe defaults. */
export function mergeContextUsagePayload(
  event: Record<string, unknown>,
  previous?: {
    autoCompactEnabled?: boolean;
    summaryMode?: string;
    activeMessageCount?: number;
    compactedMessageCount?: number;
  } | null,
) {
  const num = (key: string, fallback = 0): number => {
    const value = Number(event[key]);
    return Number.isFinite(value) ? value : fallback;
  };
  const sourceRaw = typeof event.estimateSource === 'string' ? event.estimateSource.trim().toUpperCase() : '';
  const estimateSource: ContextEstimateSource =
    sourceRaw === 'PROVIDER_PLUS_DELTA' || sourceRaw === 'CALIBRATED' || sourceRaw === 'HEURISTIC'
      ? sourceRaw
      : 'HEURISTIC';
  return {
    systemTokens: num('systemTokens'),
    toolSchemaTokens: num('toolSchemaTokens'),
    responseSchemaTokens: num('responseSchemaTokens'),
    conversationTokens: num('conversationTokens'),
    toolObservationTokens: num('toolObservationTokens'),
    attachmentTokens: num('attachmentTokens'),
    effectiveInputTokens: num('effectiveInputTokens'),
    inputLimitTokens: num('inputLimitTokens'),
    triggerTokens: num('triggerTokens'),
    targetTokens: num('targetTokens'),
    contextWindowTokens: num('contextWindowTokens'),
    outputReserveTokens: num('outputReserveTokens'),
    utilizationRatio: num('utilizationRatio'),
    estimateSource,
    latestCompactionEntryId: typeof event.latestCompactionEntryId === 'string' ? event.latestCompactionEntryId : null,
    compactionCount: num('compactionCount'),
    autoCompactEnabled: typeof event.autoCompactEnabled === 'boolean'
      ? event.autoCompactEnabled
      : (previous?.autoCompactEnabled ?? true),
    summaryMode: typeof event.summaryMode === 'string' ? event.summaryMode : (previous?.summaryMode ?? 'auto'),
    activeMessageCount: typeof event.activeMessageCount === 'number' && Number.isFinite(event.activeMessageCount)
      ? event.activeMessageCount
      : (previous?.activeMessageCount ?? 0),
    compactedMessageCount: typeof event.compactedMessageCount === 'number' && Number.isFinite(event.compactedMessageCount)
      ? event.compactedMessageCount
      : (previous?.compactedMessageCount ?? 0),
  };
}
