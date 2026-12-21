import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OUTPUT_SELECTION,
  getSessionOutputSelection,
  removeSessionOutputSelection,
  sessionBucketKey,
  setSessionOutputSelection,
  transferSessionOutputSelection,
} from '../sessionOutputContract.ts';
import type { SessionOutputSelections } from '../sessionOutputContract.ts';

/**
 * P2 + 10.8: Session-scoped output contract isolation tests.
 *
 * These import DIRECTLY from the production module `sessionOutputContract.ts` — zero duplicated
 * logic. The selected outputContractId and outputStrategy must be stored PER SESSION.
 */

test('P2: session A and session B have independent output contract selections', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, 'sess-A', 'incident_report_v1', 'AUTO');
  selections = setSessionOutputSelection(selections, 'sess-B', 'code_review_v1', 'NATIVE');

  assert.equal(getSessionOutputSelection(selections, 'sess-A').contractId, 'incident_report_v1');
  assert.equal(getSessionOutputSelection(selections, 'sess-A').strategy, 'AUTO');
  assert.equal(getSessionOutputSelection(selections, 'sess-B').contractId, 'code_review_v1');
  assert.equal(getSessionOutputSelection(selections, 'sess-B').strategy, 'NATIVE');
});

test('P2: switching from session A to B does NOT leak A\'s template into B', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, 'sess-A', 'incident_report_v1', 'AUTO');
  assert.equal(getSessionOutputSelection(selections, 'sess-B').contractId, null);
  assert.equal(getSessionOutputSelection(selections, 'sess-B').strategy, 'AUTO');
});

test('P2: __new__ bucket is isolated from named sessions', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, null, 'incident_report_v1', 'AUTO');
  selections = setSessionOutputSelection(selections, 'sess-A', 'code_review_v1', 'NATIVE');

  assert.equal(getSessionOutputSelection(selections, null).contractId, 'incident_report_v1');
  assert.equal(getSessionOutputSelection(selections, 'sess-A').contractId, 'code_review_v1');
});

test('P2: transferring selection on session creation moves __new__ → new session', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, null, 'incident_report_v1', 'AUTO');
  selections = transferSessionOutputSelection(selections, null, 'sess-new');

  assert.equal(getSessionOutputSelection(selections, null).contractId, null);
  assert.equal(getSessionOutputSelection(selections, 'sess-new').contractId, 'incident_report_v1');
  assert.equal(getSessionOutputSelection(selections, 'sess-new').strategy, 'AUTO');
});

test('P2: transferring when source has no selection is a no-op', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, 'sess-B', 'code_review_v1', 'NATIVE');
  const after = transferSessionOutputSelection(selections, null, 'sess-B');
  assert.equal(after, selections, 'no-op returns the same reference');
  assert.equal(getSessionOutputSelection(after, 'sess-B').contractId, 'code_review_v1');
});

test('P2: clearing session A selection does not affect session B', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, 'sess-A', 'incident_report_v1', 'AUTO');
  selections = setSessionOutputSelection(selections, 'sess-B', 'code_review_v1', 'NATIVE');
  selections = setSessionOutputSelection(selections, 'sess-A', null, 'AUTO');

  assert.equal(getSessionOutputSelection(selections, 'sess-A').contractId, null);
  assert.equal(getSessionOutputSelection(selections, 'sess-B').contractId, 'code_review_v1');
});

test('P2: removing a deleted session cleans up its selection', () => {
  let selections: SessionOutputSelections = {};
  selections = setSessionOutputSelection(selections, 'sess-A', 'incident_report_v1', 'AUTO');
  selections = setSessionOutputSelection(selections, 'sess-B', 'code_review_v1', 'NATIVE');
  selections = removeSessionOutputSelection(selections, 'sess-A');

  assert.equal(getSessionOutputSelection(selections, 'sess-A').contractId, null);
  assert.equal(getSessionOutputSelection(selections, 'sess-B').contractId, 'code_review_v1');
});

test('P2: default selection for unknown session is null/AUTO', () => {
  const selections: SessionOutputSelections = {};
  const selection = getSessionOutputSelection(selections, 'never-seen-session');
  assert.equal(selection.contractId, null);
  assert.equal(selection.strategy, 'AUTO');
  assert.deepEqual(selection, DEFAULT_OUTPUT_SELECTION);
});

test('P2: sessionBucketKey maps null/undefined to __new__', () => {
  assert.equal(sessionBucketKey(null), '__new__');
  assert.equal(sessionBucketKey(undefined), '__new__');
  assert.equal(sessionBucketKey('sess-1'), 'sess-1');
});

test('P2: setSessionOutputSelection normalizes contractId and strategy', () => {
  let selections: SessionOutputSelections = {};
  // Empty/whitespace contractId → null, strategy → AUTO.
  selections = setSessionOutputSelection(selections, 'sess-1', '  ', 'auto');
  assert.equal(getSessionOutputSelection(selections, 'sess-1').contractId, null);
  assert.equal(getSessionOutputSelection(selections, 'sess-1').strategy, 'AUTO');
  // Trimming and uppercasing.
  selections = setSessionOutputSelection(selections, 'sess-1', '  my-contract  ', 'native');
  assert.equal(getSessionOutputSelection(selections, 'sess-1').contractId, 'my-contract');
  assert.equal(getSessionOutputSelection(selections, 'sess-1').strategy, 'NATIVE');
});
