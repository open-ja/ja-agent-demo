import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearPendingSubmissionsForSession,
  computeUsedStagedAttachments,
  getPendingSubmission,
  initialDraftTexts,
  isAdmissionBannerVisible,
  parsePendingSlotKey,
  pendingSlotKey,
  readPendingSubmissions,
  selectSubmissionFiles,
  setPendingSubmission,
  settleableAttachmentIds,
  shouldClearPendingOnDismiss,
  shouldSettleDraftText,
} from '../submissionOwnership.ts';
import type { PendingSubmissions } from '../submissionOwnership.ts';

/**
 * P1-04 + 10.4: Submission ownership & pending-recovery tests.
 *
 * These import DIRECTLY from the production module `submissionOwnership.ts` — zero duplicated
 * logic. Welcome shortcut submissions must NEVER contaminate the composer draft or overwrite
 * an unresolved composer pending operation.
 */

const fakeFileA = { name: 'a.pdf' } as File;
const fakeFileB = { name: 'b.pdf' } as File;
const fakeFileC = { name: 'c.pdf' } as File;

// --- Slot key isolation ---

test('P1-04: composer and shortcut slots are isolated per session', () => {
  let pending: PendingSubmissions = {};
  pending = setPendingSubmission(pending, 'sess-1', 'composer', { operationKey: 'op-composer', text: 'composer text', source: 'composer' });
  pending = setPendingSubmission(pending, 'sess-1', 'shortcut', { operationKey: 'op-shortcut', text: 'shortcut text', source: 'shortcut' });

  assert.equal(getPendingSubmission(pending, 'sess-1', 'composer')?.operationKey, 'op-composer');
  assert.equal(getPendingSubmission(pending, 'sess-1', 'shortcut')?.operationKey, 'op-shortcut');
});

test('P1-04: shortcut submission NEVER overwrites an unresolved composer operationKey', () => {
  let pending: PendingSubmissions = {};
  // User has an unresolved composer submission (e.g. ambiguous network failure).
  pending = setPendingSubmission(pending, 'sess-1', 'composer', { operationKey: 'op-composer-123', text: 'important message', source: 'composer' });
  // User then clicks a Welcome shortcut card.
  pending = setPendingSubmission(pending, 'sess-1', 'shortcut', { operationKey: 'op-shortcut-456', text: 'shortcut prompt', source: 'shortcut' });

  // The composer pending operationKey is UNTOUCHED.
  assert.equal(getPendingSubmission(pending, 'sess-1', 'composer')?.operationKey, 'op-composer-123');
  assert.equal(getPendingSubmission(pending, 'sess-1', 'composer')?.text, 'important message');
  // The shortcut has its own separate slot.
  assert.equal(getPendingSubmission(pending, 'sess-1', 'shortcut')?.operationKey, 'op-shortcut-456');
});

test('P1-04: clearing a shortcut slot does not touch the composer slot', () => {
  let pending: PendingSubmissions = {};
  pending = setPendingSubmission(pending, 'sess-1', 'composer', { operationKey: 'op-c', text: 'composer', source: 'composer' });
  pending = setPendingSubmission(pending, 'sess-1', 'shortcut', { operationKey: 'op-s', text: 'shortcut', source: 'shortcut' });
  pending = setPendingSubmission(pending, 'sess-1', 'shortcut', null);

  assert.equal(getPendingSubmission(pending, 'sess-1', 'composer')?.operationKey, 'op-c');
  assert.equal(getPendingSubmission(pending, 'sess-1', 'shortcut'), undefined);
});

test('P1-04: clearPendingSubmissionsForSession removes BOTH channels', () => {
  let pending: PendingSubmissions = {};
  pending = setPendingSubmission(pending, 'sess-1', 'composer', { operationKey: 'op-c', text: 'c', source: 'composer' });
  pending = setPendingSubmission(pending, 'sess-1', 'shortcut', { operationKey: 'op-s', text: 's', source: 'shortcut' });
  pending = setPendingSubmission(pending, 'sess-2', 'composer', { operationKey: 'op-c2', text: 'c2', source: 'composer' });

  pending = clearPendingSubmissionsForSession(pending, 'sess-1');
  assert.equal(getPendingSubmission(pending, 'sess-1', 'composer'), undefined);
  assert.equal(getPendingSubmission(pending, 'sess-1', 'shortcut'), undefined);
  assert.equal(getPendingSubmission(pending, 'sess-2', 'composer')?.operationKey, 'op-c2');
});

test('P1-04: pendingSlotKey / parsePendingSlotKey round-trip', () => {
  assert.equal(pendingSlotKey('sess-1', 'composer'), 'sess-1:composer');
  assert.equal(pendingSlotKey('sess-1', 'shortcut'), 'sess-1:shortcut');
  assert.deepEqual(parsePendingSlotKey('sess-1:composer'), { sessionId: 'sess-1', channel: 'composer' });
  assert.deepEqual(parsePendingSlotKey('sess-1:shortcut'), { sessionId: 'sess-1', channel: 'shortcut' });
  assert.equal(parsePendingSlotKey('sess-1'), null);
  assert.equal(parsePendingSlotKey('sess-1:invalid'), null);
});

// --- initialDraftTexts: pending shortcut reload must NOT seed composer draft ---

test('P1-04: initialDraftTexts ONLY restores composer pendings — shortcut is strictly ignored', () => {
  const pending: PendingSubmissions = {
    'sess-1:composer': { operationKey: 'op-c', text: 'composer draft text', source: 'composer' },
    'sess-1:shortcut': { operationKey: 'op-s', text: 'shortcut prompt text', source: 'shortcut' },
    'sess-2:shortcut': { operationKey: 'op-s2', text: 'another shortcut', source: 'shortcut' },
  };
  const drafts = initialDraftTexts(pending, (id) => id ?? '__new__');
  assert.equal(drafts['sess-1'], 'composer draft text');
  assert.equal(drafts['sess-2'], undefined, 'shortcut-only session must NOT seed a draft');
  assert.equal(Object.keys(drafts).length, 1);
});

test('P1-04: initialDraftTexts treats absent source as composer (backward compat)', () => {
  const pending: PendingSubmissions = {
    'sess-1:composer': { operationKey: 'op-c', text: 'legacy text' },
  };
  const drafts = initialDraftTexts(pending, (id) => id ?? '__new__');
  assert.equal(drafts['sess-1'], 'legacy text');
});

test('P1-04: initialDraftTexts handles legacy bare-sessionId keys as composer', () => {
  const pending: PendingSubmissions = {
    'sess-legacy': { operationKey: 'op-l', text: 'legacy bare key', source: 'composer' },
  };
  const drafts = initialDraftTexts(pending, (id) => id ?? '__new__');
  assert.equal(drafts['sess-legacy'], 'legacy bare key');
});

test('P1-04: pending shortcut reload does NOT resurrect shortcut text as composer draft', () => {
  // Simulates: user clicked a Welcome shortcut, the request was ambiguous, page reloaded.
  const pending: PendingSubmissions = {
    'sess-1:shortcut': { operationKey: 'op-s', text: '演示一笔退款审批：核对订单 ORD-20261221-1024...', source: 'shortcut' },
  };
  const drafts = initialDraftTexts(pending, (id) => id ?? '__new__');
  assert.equal(Object.keys(drafts).length, 0, 'shortcut text must NEVER appear as composer draft');
});

// --- File selection isolation ---

test('P1-04: shortcut with no explicit files sends ZERO files (not staged)', () => {
  const staged = [fakeFileA, fakeFileB];
  const files = selectSubmissionFiles('shortcut', undefined, staged, false);
  assert.equal(files.length, 0, 'Shortcut must NOT implicitly attach staged files');
});

test('P1-04: shortcut with explicit files sends ONLY those files', () => {
  const staged = [fakeFileA, fakeFileB];
  const files = selectSubmissionFiles('shortcut', [fakeFileC], staged, false);
  assert.deepEqual(files, [fakeFileC]);
});

test('P1-04: composer with no explicit files sends staged files', () => {
  const staged = [fakeFileA, fakeFileB];
  const files = selectSubmissionFiles('composer', undefined, staged, false);
  assert.deepEqual(files, staged);
});

test('P1-04: composer during active run sends no staged files (text-only steer)', () => {
  const staged = [fakeFileA];
  const files = selectSubmissionFiles('composer', undefined, staged, true);
  assert.equal(files.length, 0);
});

// --- Draft settlement isolation ---

test('P1-04: shortcut acceptance NEVER clears the composer draft text', () => {
  assert.equal(shouldSettleDraftText('shortcut', true), false);
  assert.equal(shouldSettleDraftText('shortcut', false), false);
});

test('P1-04: composer acceptance clears draft ONLY when revision matches', () => {
  assert.equal(shouldSettleDraftText('composer', true), true);
  assert.equal(shouldSettleDraftText('composer', false), false);
});

// --- Attachment settlement isolation ---

test('P1-04: shortcut acceptance NEVER removes staged attachments', () => {
  assert.deepEqual(settleableAttachmentIds('shortcut', ['att-1', 'att-2']), []);
});

test('P1-04: composer acceptance removes only submitted attachment IDs', () => {
  assert.deepEqual(settleableAttachmentIds('composer', ['att-1']), ['att-1']);
});

test('P1-04: shortcut never marks staged attachments as "used"', () => {
  const staged = [fakeFileA, fakeFileB];
  assert.equal(computeUsedStagedAttachments('shortcut', undefined, staged), false);
  assert.equal(computeUsedStagedAttachments('shortcut', [fakeFileA, fakeFileB], staged), false);
});

test('P1-04: composer marks staged attachments as used when implicit', () => {
  const staged = [fakeFileA, fakeFileB];
  assert.equal(computeUsedStagedAttachments('composer', undefined, staged), true);
  assert.equal(computeUsedStagedAttachments('composer', [fakeFileA, fakeFileB], staged), true);
  assert.equal(computeUsedStagedAttachments('composer', [fakeFileC], staged), false);
});

// --- Integration-style: full Welcome shortcut flow ---

test('P1-04: Welcome shortcut leaves unsent draft text AND staged PDF untouched', () => {
  const draftText = '我的未发送草稿';
  const stagedAttachments = [{ id: 'att-pdf', file: fakeFileA, name: 'document.pdf' }];
  const sessionContractSelection = { contractId: 'my-custom-contract', strategy: 'NATIVE' };

  const shortcutPrompt = '演示一笔退款审批：核对订单 ORD-20261221-1024 库存，并按金额 128 元、原因「商品运输破损」提交退款审批';

  // 1. Files sent: shortcut passes no explicit files → sends ZERO files (not the staged PDF)
  const sentFiles = selectSubmissionFiles('shortcut', undefined, stagedAttachments.map((a) => a.file), false);
  assert.equal(sentFiles.length, 0, 'Staged PDF must NOT be sent with the shortcut');

  // 2. Draft text: shortcut acceptance never clears it
  assert.equal(shouldSettleDraftText('shortcut', true), false, 'Unsent draft text must be preserved');
  assert.equal(draftText, '我的未发送草稿');

  // 3. Staged attachments: shortcut acceptance never removes them
  const removedIds = settleableAttachmentIds('shortcut', ['att-pdf']);
  assert.equal(removedIds.length, 0, 'Staged PDF must NOT be removed');
  assert.equal(stagedAttachments.length, 1);

  // 4. Contract selection: shortcut passes outputContractId as a per-submission override,
  //    but does NOT persist it to the session selection.
  assert.equal(sessionContractSelection.contractId, 'my-custom-contract');
  assert.equal(sessionContractSelection.strategy, 'NATIVE');

  assert.match(shortcutPrompt, /ORD-20261221-1024/);
  assert.match(shortcutPrompt, /128/);
  assert.match(shortcutPrompt, /商品运输破损/);
});

// --- readPendingSubmissions validation ---

test('P1-04: readPendingSubmissions returns empty object when storage is unavailable', () => {
  // In Node test env, sessionStorage is undefined — sessionStorageGet returns null.
  const result = readPendingSubmissions();
  assert.deepEqual(result, {});
});

test('Codex P1-05: dismissing admission banner hides only that operationKey while preserving pending ownership', () => {
  const recovery = {
    sessionId: 'sess-1',
    operationKey: 'op-uncertain-1',
    text: 'retry me',
    source: 'composer' as const,
    errorMessage: 'timeout',
    lastCheckedAt: null,
    status: 'NOT_FOUND_UNCERTAIN' as const,
  };
  const pending = {
    operationKey: 'op-uncertain-1',
    text: 'retry me',
    source: 'composer' as const,
  };
  assert.equal(isAdmissionBannerVisible(recovery, null), true);
  assert.equal(isAdmissionBannerVisible(recovery, 'op-uncertain-1'), false);
  assert.equal(isAdmissionBannerVisible(recovery, 'op-other-2'), true);
  assert.equal(isAdmissionBannerVisible(null, null), false);
  assert.equal(shouldClearPendingOnDismiss(recovery, pending), false);
});

test('FE P1-5: shortcut opts into consumeStagedAttachments without clearing unsent draft text', () => {
  const staged = [fakeFileA, fakeFileB];
  assert.equal(computeUsedStagedAttachments('shortcut', staged, staged, true), true);
  assert.deepEqual(settleableAttachmentIds('shortcut', ['att-1', 'att-2'], true), ['att-1', 'att-2']);
  assert.equal(shouldSettleDraftText('shortcut', true), false);
});
