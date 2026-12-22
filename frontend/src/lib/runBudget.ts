import type { RunBudgetView } from '../types.ts';
import { parseDecimalAmount } from './wireDecoder.ts';

/**
 * Pure formatting and threshold helpers for Ja 1.0.0 per-run resource budgets.
 * Strictly separate from `contextBudget.ts` (context window occupancy vs run call/cost quota).
 * Parses decimal string amounts cleanly from `AgentEventWireCodec` without losing precision or
 * confusing retries (`usedModelCalls`) with conversation turns (`turnCount`).
 *
 * @author kongweiguang
 */

export type RunBudgetTone = 'accent' | 'warning' | 'danger';

function safeNonNegative(value: number | string | null | undefined): number {
  const parsed = parseDecimalAmount(value);
  return parsed !== null && parsed >= 0 ? parsed : 0;
}

/** Formats token numbers compactly without losing readability for tight chrome. */
export function formatBudgetTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const safe = Math.max(0, value);
  if (safe >= 1_000_000) return `${Number((safe / 1_000_000).toFixed(1))}M`;
  if (safe >= 100_000) return `${Math.round(safe / 1_000)}K`;
  if (safe >= 1_000) return `${Number((safe / 1_000).toFixed(1))}K`;
  return String(Math.round(safe));
}

/** Formats elapsed run duration cleanly across milliseconds, seconds, and minutes. */
export function formatElapsedTime(elapsedMillis: number | null | undefined): string {
  if (elapsedMillis === null || elapsedMillis === undefined || !Number.isFinite(elapsedMillis)) return '—';
  const ms = Math.max(0, elapsedMillis);
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${Number(seconds.toFixed(1))}s`;
  const totalSeconds = Math.round(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainSeconds = totalSeconds % 60;
  return `${minutes}m ${remainSeconds}s`;
}

/** Formats currency amounts cleanly from either numbers or exact decimal strings. Returns `—` when unknown; preserves real `0`. */
export function formatBudgetCost(amount: number | string | null | undefined, currency?: string | null): string {
  const numeric = parseDecimalAmount(amount);
  if (numeric === null) return '—';
  const code = (currency ?? 'USD').trim().toUpperCase();
  const symbol = code === 'CNY' || code === 'RMB' ? '¥' : code === 'EUR' ? '€' : '$';
  if (numeric > 0 && numeric < 0.01) {
    return `${symbol}${numeric.toFixed(4)}`;
  }
  return `${symbol}${numeric.toFixed(2)}`;
}

/** Computes a clamped 0..1 consumption ratio when a positive limit exists, or null for unlimited/unknown. */
export function formatBudgetRatio(
  used: number | string | null | undefined,
  max: number | string | null | undefined,
): number | null {
  const maxNum = parseDecimalAmount(max);
  if (maxNum === null || maxNum <= 0) return null;
  const usedNum = parseDecimalAmount(used);
  if (usedNum === null) return null;
  const ratio = Math.max(0, usedNum) / maxNum;
  return Math.max(0, Math.min(1, ratio));
}

/** Computes remaining quota when a positive limit is defined; returns null when unlimited or unknown. */
export function remainingBudget(
  used: number | string | null | undefined,
  max: number | string | null | undefined,
): number | null {
  const maxNum = parseDecimalAmount(max);
  if (maxNum === null || maxNum <= 0) return null;
  const usedNum = safeNonNegative(used);
  return Math.max(0, maxNum - usedNum);
}

/** Returns the worst utilization tone across all capped budget dimensions. */
export function runBudgetTone(budget: RunBudgetView | null | undefined): RunBudgetTone {
  if (!budget) return 'accent';
  if (budget.exhausted) return 'danger';
  const ratios = [
    formatBudgetRatio(budget.usedModelCalls, budget.maxModelCalls),
    formatBudgetRatio(budget.usedToolCalls, budget.maxToolCalls),
    formatBudgetRatio(budget.usedTotalTokens, budget.maxTotalTokens),
    formatBudgetRatio(budget.elapsedMillis / 1_000, budget.maxWallTimeSeconds),
    formatBudgetRatio(budget.estimatedCostAmount, budget.maxCostAmount),
  ].filter((item): item is number => item !== null);
  const peak = ratios.length > 0 ? Math.max(...ratios) : 0;
  if (peak >= 0.9) return 'danger';
  if (peak >= 0.7) return 'warning';
  return 'accent';
}

/**
 * Produces a concise single-line pill summary suitable for the chat header or composer bar.
 * Shows `turnCount` cleanly when available instead of confusing model call retries with turns.
 */
export function runBudgetSummaryText(budget: RunBudgetView | null | undefined): string {
  if (!budget) return '—';
  const hasTurns = typeof budget.turnCount === 'number' && Number.isFinite(budget.turnCount);
  const callsPart = hasTurns
    ? `${budget.turnCount} 轮`
    : budget.maxModelCalls && budget.maxModelCalls > 0
      ? `${budget.usedModelCalls}/${budget.maxModelCalls} 次`
      : `${budget.usedModelCalls} 次`;
  const tokensPart = budget.maxTotalTokens && budget.maxTotalTokens > 0
    ? `${formatBudgetTokens(budget.usedTotalTokens)}/${formatBudgetTokens(budget.maxTotalTokens)}`
    : formatBudgetTokens(budget.usedTotalTokens);
  const parts = [callsPart, tokensPart];
  const costNum = parseDecimalAmount(budget.estimatedCostAmount);
  if (costNum !== null) {
    const cost = formatBudgetCost(costNum, budget.estimatedCostCurrency);
    parts.push(budget.unknownUsagePresent ? `≥${cost}` : cost);
  }
  return parts.join(' · ');
}
