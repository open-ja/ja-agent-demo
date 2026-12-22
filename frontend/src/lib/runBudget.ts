import type { RunBudgetView } from '../types.ts';

/**
 * Pure formatting and threshold helpers for Ja 1.0.0 per-run resource budgets.
 * Strictly separate from `contextBudget.ts` (context window occupancy vs run call/cost quota).
 *
 * @author kongweiguang
 */

export type RunBudgetTone = 'accent' | 'warning' | 'danger';

function safeNonNegative(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Formats token numbers compactly without losing readability for tight chrome. */
export function formatBudgetTokens(value: number | null | undefined): string {
  const safe = safeNonNegative(value);
  if (safe >= 1_000_000) return `${Number((safe / 1_000_000).toFixed(1))}M`;
  if (safe >= 100_000) return `${Math.round(safe / 1_000)}K`;
  if (safe >= 1_000) return `${Number((safe / 1_000).toFixed(1))}K`;
  return String(Math.round(safe));
}

/** Formats elapsed run duration cleanly across milliseconds, seconds, and minutes. */
export function formatElapsedTime(elapsedMillis: number | null | undefined): string {
  const ms = safeNonNegative(elapsedMillis);
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${Number(seconds.toFixed(1))}s`;
  const totalSeconds = Math.round(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainSeconds = totalSeconds % 60;
  return `${minutes}m ${remainSeconds}s`;
}

/** Formats currency amounts cleanly with symbol support and safe decimal precision. */
export function formatBudgetCost(amount: number | null | undefined, currency?: string | null): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const code = (currency ?? 'USD').trim().toUpperCase();
  const symbol = code === 'CNY' || code === 'RMB' ? '¥' : code === 'EUR' ? '€' : '$';
  if (amount > 0 && amount < 0.01) {
    return `${symbol}${amount.toFixed(4)}`;
  }
  return `${symbol}${amount.toFixed(2)}`;
}

/** Computes a clamped 0..1 consumption ratio when a positive limit exists, or null for unlimited. */
export function formatBudgetRatio(used: number | null | undefined, max: number | null | undefined): number | null {
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return null;
  const ratio = safeNonNegative(used) / max;
  return Math.max(0, Math.min(1, ratio));
}

/** Computes remaining quota when a positive limit is defined; returns null when unlimited. */
export function remainingBudget(used: number | null | undefined, max: number | null | undefined): number | null {
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return null;
  return Math.max(0, max - safeNonNegative(used));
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

/** Produces a concise single-line pill summary suitable for the chat header or composer bar. */
export function runBudgetSummaryText(budget: RunBudgetView | null | undefined): string {
  if (!budget) return '—';
  const callsPart = budget.maxModelCalls && budget.maxModelCalls > 0
    ? `${budget.usedModelCalls}/${budget.maxModelCalls} 轮`
    : `${budget.usedModelCalls} 轮`;
  const tokensPart = budget.maxTotalTokens && budget.maxTotalTokens > 0
    ? `${formatBudgetTokens(budget.usedTotalTokens)}/${formatBudgetTokens(budget.maxTotalTokens)}`
    : formatBudgetTokens(budget.usedTotalTokens);
  const parts = [callsPart, tokensPart];
  if (budget.estimatedCostAmount !== null && Number.isFinite(budget.estimatedCostAmount)) {
    const cost = formatBudgetCost(budget.estimatedCostAmount, budget.estimatedCostCurrency);
    parts.push(budget.unknownUsagePresent ? `≥${cost}` : cost);
  }
  return parts.join(' · ');
}
