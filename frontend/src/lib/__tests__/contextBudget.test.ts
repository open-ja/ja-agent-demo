import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compactionSavedPercent,
  compactionSkipMessage,
  compactionStrategyLabel,
  compactionTriggerLabel,
  contextToneFromRatio,
  estimateSourceLabel,
  formatCompactionDuration,
  formatTokensCompact,
  isCompactSlashPrefix,
  mergeContextUsagePayload,
  parseCompactSlashCommand,
  splitAtLatestCompactionBoundary,
} from '../contextBudget.ts';
import type { ChatMessage } from '../../types.ts';

function msg(entryId: string, role: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    entryId,
    parentId: null,
    type: role === 'compaction' ? 'compaction' : 'message',
    role,
    text: role === 'compaction' ? '' : `msg-${entryId}`,
    createdAt: '2026-12-22T00:00:00Z',
    ...overrides,
  };
}

test('formatTokensCompact formats small, thousand, hundred-thousand, and million counts cleanly', () => {
  assert.equal(formatTokensCompact(0), '0');
  assert.equal(formatTokensCompact(-10), '0');
  assert.equal(formatTokensCompact(840), '840');
  assert.equal(formatTokensCompact(1000), '1K');
  assert.equal(formatTokensCompact(73200), '73.2K');
  assert.equal(formatTokensCompact(94240), '94.2K');
  assert.equal(formatTokensCompact(128000), '128K');
  assert.equal(formatTokensCompact(1250000), '1.3M');
});

test('slash command helpers intercept /compact with optional focus instructions and ignore /compaction', () => {
  assert.equal(isCompactSlashPrefix('/compact'), true);
  assert.equal(isCompactSlashPrefix('  /compact   保留待办'), true);
  assert.equal(isCompactSlashPrefix('/compact\n保留接口'), true);
  assert.equal(isCompactSlashPrefix('/compaction'), false);
  assert.equal(isCompactSlashPrefix('hello /compact'), false);

  assert.deepEqual(parseCompactSlashCommand('/compact'), { isCompact: true });
  assert.deepEqual(parseCompactSlashCommand('  /compact   保留接口契约与待办  '), {
    isCompact: true,
    customInstructions: '保留接口契约与待办',
  });
  assert.deepEqual(parseCompactSlashCommand('/compaction status'), { isCompact: false });
  assert.deepEqual(parseCompactSlashCommand('normal message'), { isCompact: false });
});

test('compactionSavedPercent and formatCompactionDuration handle edge cases safely', () => {
  assert.equal(compactionSavedPercent(10000, 4000), 60);
  assert.equal(compactionSavedPercent(73200, 28400), 61);
  assert.equal(compactionSavedPercent(5000, 5000), 0);
  assert.equal(compactionSavedPercent(5000, 6000), 0);
  assert.equal(compactionSavedPercent(0, 0), 0);

  assert.equal(formatCompactionDuration(420), '420ms');
  assert.equal(formatCompactionDuration(1800), '1.8s');
  assert.equal(formatCompactionDuration(2000), '2s');
  assert.equal(formatCompactionDuration(null), null);
});

test('contextToneFromRatio maps utilization ratios to semantic token tiers', () => {
  assert.equal(contextToneFromRatio(0), 'accent');
  assert.equal(contextToneFromRatio(0.64), 'accent');
  assert.equal(contextToneFromRatio(0.65), 'warning');
  assert.equal(contextToneFromRatio(0.799), 'warning');
  assert.equal(contextToneFromRatio(0.8), 'danger');
  assert.equal(contextToneFromRatio(1.1), 'danger');
});

test('label helpers return clear Chinese labels for triggers, strategies, sources, and skip reasons', () => {
  assert.equal(compactionTriggerLabel('manual'), '手动压缩');
  assert.equal(compactionTriggerLabel('OVERFLOW_RECOVERY'), '溢出恢复');
  assert.equal(compactionTriggerLabel('auto'), '自动压缩');

  assert.equal(compactionStrategyLabel('model'), '模型摘要');
  assert.equal(compactionStrategyLabel('deterministic'), '离线摘要');

  assert.equal(estimateSourceLabel('PROVIDER_PLUS_DELTA'), '服务商真实计量 + 增量');
  assert.equal(estimateSourceLabel('CALIBRATED'), '自校准估算');
  assert.equal(estimateSourceLabel('HEURISTIC'), '启发式估算');

  assert.equal(compactionSkipMessage('NOTHING_TO_COMPACT').description.includes('有效历史较少'), true);
  assert.equal(compactionSkipMessage('NO_SAFE_BOUNDARY').description.includes('未闭合的工具调用'), true);
  assert.equal(compactionSkipMessage('DISABLED').title, '自动压缩已关闭');
  assert.equal(compactionSkipMessage('BELOW_THRESHOLD').title, '暂无需压缩');
  assert.equal(compactionSkipMessage('ALREADY_COMPACTED').title, '无需重复压缩');
  assert.equal(compactionSkipMessage('NO_TOKEN_GAIN').title, '暂无需压缩');
});

test('splitAtLatestCompactionBoundary groups messages before latest firstKeptEntryId', () => {
  const messages: ChatMessage[] = [
    msg('u1', 'user'),
    msg('a1', 'assistant'),
    msg('c1', 'compaction', {
      compaction: { summary: 'old', firstKeptEntryId: 'u2', tokensBefore: 1000, tokensAfter: 400 },
    }),
    msg('u2', 'user'),
    msg('a2', 'assistant'),
    msg('c2', 'compaction', {
      compaction: { summary: 'latest', firstKeptEntryId: 'u3', tokensBefore: 2000, tokensAfter: 600 },
    }),
    msg('u3', 'user'),
    msg('a3', 'assistant'),
  ];

  const view = splitAtLatestCompactionBoundary(messages);
  assert.ok(view);
  assert.equal(view.boundaryMessage.entryId, 'c2');
  assert.deepEqual(view.archivedMessages.map((m) => m.entryId), ['u1', 'a1', 'c1', 'u2', 'a2']);
  assert.deepEqual(view.activeMessages.map((m) => m.entryId), ['u3', 'a3']);
});

test('splitAtLatestCompactionBoundary returns null when no compaction boundary resolves', () => {
  assert.equal(splitAtLatestCompactionBoundary([msg('u1', 'user'), msg('a1', 'assistant')]), null);
  assert.equal(splitAtLatestCompactionBoundary([
    msg('c1', 'compaction', {
      compaction: { summary: 'orphan', firstKeptEntryId: 'missing', tokensBefore: 1000, tokensAfter: 400 },
    }),
    msg('u1', 'user'),
  ]), null);
});

test('mergeContextUsagePayload preserves prior server flags when SSE frame omits them', () => {
  const merged = mergeContextUsagePayload(
    {
      systemTokens: 1200,
      toolSchemaTokens: 800,
      responseSchemaTokens: 0,
      conversationTokens: 5000,
      toolObservationTokens: 1000,
      attachmentTokens: 0,
      effectiveInputTokens: 8000,
      inputLimitTokens: 100000,
      triggerTokens: 80000,
      targetTokens: 50000,
      contextWindowTokens: 128000,
      outputReserveTokens: 28000,
      utilizationRatio: 0.08,
      estimateSource: 'PROVIDER_PLUS_DELTA',
      latestCompactionEntryId: 'c1',
      compactionCount: 1,
    },
    {
      autoCompactEnabled: false,
      summaryMode: 'deterministic',
      activeMessageCount: 6,
      compactedMessageCount: 10,
    },
  );
  assert.equal(merged.effectiveInputTokens, 8000);
  assert.equal(merged.estimateSource, 'PROVIDER_PLUS_DELTA');
  assert.equal(merged.autoCompactEnabled, false);
  assert.equal(merged.summaryMode, 'deterministic');
  assert.equal(merged.activeMessageCount, 6);
  assert.equal(merged.compactedMessageCount, 10);
});
