import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBudgetCost,
  formatBudgetRatio,
  formatElapsedTime,
  remainingBudget,
  runBudgetSummaryText,
  runBudgetTone,
} from '../runBudget.ts';
import type { RunBudgetView } from '../../types.ts';

function makeBudget(overrides: Partial<RunBudgetView> = {}): RunBudgetView {
  return {
    maxModelCalls: 10,
    maxToolCalls: 20,
    maxTotalTokens: 100000,
    maxWallTimeSeconds: 120,
    maxCostAmount: 1.0,
    maxCostCurrency: 'USD',
    usedModelCalls: 3,
    usedToolCalls: 4,
    usedInputTokens: 10000,
    usedOutputTokens: 4200,
    usedTotalTokens: 14200,
    elapsedMillis: 12500,
    estimatedCostAmount: 0.04,
    estimatedCostCurrency: 'USD',
    unknownUsagePresent: false,
    exhausted: false,
    ...overrides,
  };
}

test('formatBudgetRatio and remainingBudget handle capped and unlimited quotas', () => {
  assert.equal(formatBudgetRatio(3, 10), 0.3);
  assert.equal(formatBudgetRatio(15, 10), 1);
  assert.equal(formatBudgetRatio(5, null), null);
  assert.equal(remainingBudget(3, 10), 7);
  assert.equal(remainingBudget(12, 10), 0);
  assert.equal(remainingBudget(3, null), null);
});

test('formatElapsedTime and formatBudgetCost format cleanly across scales including decimal strings and real zero', () => {
  assert.equal(formatElapsedTime(420), '420ms');
  assert.equal(formatElapsedTime(12500), '12.5s');
  assert.equal(formatElapsedTime(125000), '2m 5s');
  assert.equal(formatBudgetCost(0.04, 'USD'), '$0.04');
  assert.equal(formatBudgetCost('0.04', 'USD'), '$0.04');
  assert.equal(formatBudgetCost('0', 'USD'), '$0.00');
  assert.equal(formatBudgetCost(0, 'CNY'), '¥0.00');
  assert.equal(formatBudgetCost(0.0025, 'USD'), '$0.0025');
  assert.equal(formatBudgetCost('0.0025', 'USD'), '$0.0025');
  assert.equal(formatBudgetCost(12.5, 'CNY'), '¥12.50');
  assert.equal(formatBudgetCost(null, 'USD'), '—');
});

test('runBudgetTone escalates warning at 70% and danger at 90% or exhausted', () => {
  assert.equal(runBudgetTone(makeBudget()), 'accent');
  assert.equal(runBudgetTone(makeBudget({ usedModelCalls: 7 })), 'warning');
  assert.equal(runBudgetTone(makeBudget({ usedTotalTokens: 92000 })), 'danger');
  assert.equal(runBudgetTone(makeBudget({ estimatedCostAmount: '0.95', maxCostAmount: '1.00' })), 'danger');
  assert.equal(runBudgetTone(makeBudget({ exhausted: true })), 'danger');
});

test('runBudgetSummaryText prefers turnCount over retries and marks lower-bound unknown usage', () => {
  assert.equal(runBudgetSummaryText(makeBudget()), '3/10 次 · 14.2K/100K · $0.04');
  assert.equal(
    runBudgetSummaryText(makeBudget({ turnCount: 2, usedModelCalls: 5, estimatedCostAmount: '0.04' })),
    '2 轮 · 14.2K/100K · $0.04',
  );
  assert.equal(
    runBudgetSummaryText(makeBudget({ unknownUsagePresent: true })),
    '3/10 次 · 14.2K/100K · ≥$0.04',
  );
  assert.equal(
    runBudgetSummaryText(makeBudget({ estimatedCostAmount: null })),
    '3/10 次 · 14.2K/100K',
  );
  assert.equal(runBudgetSummaryText(null), '—');
});
