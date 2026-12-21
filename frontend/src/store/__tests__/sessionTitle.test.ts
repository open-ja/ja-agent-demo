import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOptimisticSessionTitle,
  canRollbackOptimisticTitle,
  isDefaultSessionTitle,
  planOptimisticTitleChange,
  resolveRollbackTitle,
} from '../sessionTitle.ts';

/**
 * 10.4 + DEMO-FRONTEND-R3 Fix 2: Optimistic session title tests.
 *
 * These import DIRECTLY from the production module `sessionTitle.ts` — zero duplicated logic.
 * Clicking sidebar "新建会话" creates a "New session" BEFORE the user submits; the optimistic
 * title must apply to pre-created sessions too, never overwrite manual renames, and roll back
 * cleanly on failure — but ONLY when the user hasn't manually renamed during flight.
 */

test('10.4: isDefaultSessionTitle recognizes empty and well-known defaults', () => {
  assert.equal(isDefaultSessionTitle(''), true);
  assert.equal(isDefaultSessionTitle('  '), true);
  assert.equal(isDefaultSessionTitle('New session'), true);
  assert.equal(isDefaultSessionTitle('新的会话'), true);
  assert.equal(isDefaultSessionTitle('新会话'), true);
  assert.equal(isDefaultSessionTitle(null), true);
  assert.equal(isDefaultSessionTitle(undefined), true);
});

test('Fix2: isDefaultSessionTitle("Untitled") === false — manual "Untitled" is preserved', () => {
  // DEMO-FRONTEND-R3 Fix 2: 'Untitled' does NOT match the backend's actual defaults
  // ('New session' / '新的会话'). A user manually naming a session 'Untitled' must NOT be
  // overwritten by an optimistic title.
  assert.equal(isDefaultSessionTitle('Untitled'), false);
});

test('10.4: isDefaultSessionTitle rejects manually-renamed titles', () => {
  assert.equal(isDefaultSessionTitle('我的退款分析'), false);
  assert.equal(isDefaultSessionTitle('Project Alpha'), false);
  assert.equal(isDefaultSessionTitle('New session notes'), false);
});

test('10.4: pre-created "New session" gets optimistic title from prompt', () => {
  // User clicked sidebar "新建会话" (creates "New session"), THEN submitted a prompt.
  const result = applyOptimisticSessionTitle('New session', '帮我分析一下订单退款情况');
  assert.equal(result, '帮我分析一下订单退款情况');
});

test('10.4: pre-created "新的会话" gets optimistic title from prompt', () => {
  const result = applyOptimisticSessionTitle('新的会话', '查询库存并提交退款');
  assert.equal(result, '查询库存并提交退款');
});

test('10.4: empty title gets optimistic title from prompt', () => {
  const result = applyOptimisticSessionTitle('', 'hello world');
  assert.equal(result, 'hello world');
});

test('10.4: manually-renamed title is NEVER overwritten', () => {
  assert.equal(applyOptimisticSessionTitle('我的自定义标题', 'new prompt'), null);
  assert.equal(applyOptimisticSessionTitle('Project Alpha', 'new prompt'), null);
});

test('Fix2: manually-renamed "Untitled" is NEVER overwritten by optimistic title', () => {
  assert.equal(applyOptimisticSessionTitle('Untitled', 'new prompt'), null);
});

test('10.4: empty prompt produces no optimistic title', () => {
  assert.equal(applyOptimisticSessionTitle('New session', ''), null);
  assert.equal(applyOptimisticSessionTitle('New session', '   '), null);
});

test('10.4: long prompt is truncated to 28 chars with ellipsis', () => {
  const longPrompt = '这是一个非常非常长的提示词用来测试标题截断是否正常工作超过二十八个字符';
  const result = applyOptimisticSessionTitle('New session', longPrompt);
  assert.ok(result);
  assert.ok(result.length <= 29); // 28 chars + ellipsis
  assert.ok(result.endsWith('…'));
});

test('10.4: planOptimisticTitleChange captures previous title for rollback', () => {
  const change = planOptimisticTitleChange('New session', '分析订单');
  assert.ok(change);
  assert.equal(change.previousTitle, 'New session');
  assert.equal(change.nextTitle, '分析订单');
});

test('10.4: planOptimisticTitleChange returns null for manual titles (no rollback needed)', () => {
  assert.equal(planOptimisticTitleChange('我的标题', 'prompt'), null);
});

test('10.4: first-line-only title extraction (multi-line prompt)', () => {
  const result = applyOptimisticSessionTitle('New session', '第一行标题\n第二行内容\n第三行');
  assert.equal(result, '第一行标题');
});

// --- Fix 2: canRollbackOptimisticTitle ---

test('Fix2: canRollbackOptimisticTitle returns true when revision & title still match', () => {
  const planned = { optimisticTitle: '分析订单', appliedRevision: 5 };
  assert.equal(canRollbackOptimisticTitle('分析订单', 5, planned), true);
});

test('Fix2: canRollbackOptimisticTitle returns false when revision advanced (manual rename)', () => {
  const planned = { optimisticTitle: '分析订单', appliedRevision: 5 };
  // User manually renamed during flight → revision bumped from 5 to 6.
  assert.equal(canRollbackOptimisticTitle('分析订单', 6, planned), false);
});

test('Fix2: canRollbackOptimisticTitle returns false when title changed externally', () => {
  const planned = { optimisticTitle: '分析订单', appliedRevision: 5 };
  // Title changed externally (e.g. backend refresh) without a revision bump.
  assert.equal(canRollbackOptimisticTitle('用户手动改的标题', 5, planned), false);
});

// --- Fix 2: resolveRollbackTitle ---

test('Fix2: resolveRollbackTitle returns previousTitle when revision & optimistic title match', () => {
  const planned = { previousTitle: 'New session', optimisticTitle: '分析订单', appliedRevision: 5 };
  assert.equal(resolveRollbackTitle('分析订单', 5, planned), 'New session');
});

test('Fix2: resolveRollbackTitle REFUSES rollback when user manually renamed during flight (revision bumped)', () => {
  // Scenario: user submitted a prompt (optimistic title applied at revision 5), then manually
  // renamed the session while the request was pending (revision bumped to 6), then the
  // submission failed. Rollback must NOT overwrite the user's manual rename.
  const planned = { previousTitle: 'New session', optimisticTitle: '分析订单', appliedRevision: 5 };
  assert.equal(resolveRollbackTitle('分析订单', 6, planned), null);
  // Even if the current title still happens to equal the optimistic title, the revision
  // mismatch alone is enough to refuse.
  assert.equal(resolveRollbackTitle('分析订单', 7, planned), null);
});

test('Fix2: resolveRollbackTitle REFUSES rollback if title changed externally', () => {
  // Revision unchanged but title no longer matches the optimistic title — something else
  // changed it, so rollback must not fire.
  const planned = { previousTitle: 'New session', optimisticTitle: '分析订单', appliedRevision: 5 };
  assert.equal(resolveRollbackTitle('别的标题', 5, planned), null);
  assert.equal(resolveRollbackTitle(null, 5, planned), null);
  assert.equal(resolveRollbackTitle(undefined, 5, planned), null);
});

test('Fix2: resolveRollbackTitle refuses when BOTH revision and title mismatch', () => {
  const planned = { previousTitle: 'New session', optimisticTitle: '分析订单', appliedRevision: 5 };
  assert.equal(resolveRollbackTitle('用户手动改的标题', 6, planned), null);
});
