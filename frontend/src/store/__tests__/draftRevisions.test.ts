import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bumpDraftRevision,
  currentDraftRevision,
  draftStorageKey,
  shouldClearDraftText,
  transferDraftRevision,
} from '../draftRevisions.ts';

/**
 * P1-05: revision-guarded text draft settlement. These tests exercise the REAL helpers used by
 * StudioProvider (no mirrored re-implementation), covering the "submit A, type B while waiting,
 * A succeeds" race that previously destroyed B.
 */

test('P1-05: every draft edit bumps a monotonic per-session revision', () => {
  const revisions: Record<string, number> = {};
  assert.equal(currentDraftRevision(revisions, 'sess-1'), 0);
  assert.equal(bumpDraftRevision(revisions, 'sess-1'), 1);
  assert.equal(bumpDraftRevision(revisions, 'sess-1'), 2);
  assert.equal(bumpDraftRevision(revisions, 'sess-1'), 3);
  assert.equal(currentDraftRevision(revisions, 'sess-1'), 3);
});

test('P1-05: revisions are isolated per session (including the __new__ bucket)', () => {
  const revisions: Record<string, number> = {};
  bumpDraftRevision(revisions, 'sess-A');
  bumpDraftRevision(revisions, 'sess-A');
  bumpDraftRevision(revisions, 'sess-B');
  bumpDraftRevision(revisions, null);
  assert.equal(currentDraftRevision(revisions, 'sess-A'), 2);
  assert.equal(currentDraftRevision(revisions, 'sess-B'), 1);
  assert.equal(currentDraftRevision(revisions, null), 1);
  assert.equal(draftStorageKey(null), '__new__');
  assert.equal(draftStorageKey('sess-A'), 'sess-A');
});

test('P1-05: acceptance clears the draft when the submitted revision is still current', () => {
  const revisions: Record<string, number> = {};
  bumpDraftRevision(revisions, 'sess-1'); // user typed message A
  const submittedRevision = currentDraftRevision(revisions, 'sess-1'); // captured BEFORE await
  // No further edits while the request was in flight.
  assert.equal(shouldClearDraftText(revisions, 'sess-1', submittedRevision), true);
});

test('P1-05: text typed while the submission was in flight is NOT cleared', () => {
  const revisions: Record<string, number> = {};
  bumpDraftRevision(revisions, 'sess-1'); // message A
  const submittedRevision = currentDraftRevision(revisions, 'sess-1'); // = 1, captured pre-await
  bumpDraftRevision(revisions, 'sess-1'); // user typed message B while waiting
  bumpDraftRevision(revisions, 'sess-1'); // and kept typing
  // A succeeds now: settlement must preserve B.
  assert.equal(shouldClearDraftText(revisions, 'sess-1', submittedRevision), false);
  assert.equal(currentDraftRevision(revisions, 'sess-1'), 3);
});

test('P1-05: edits during await createSession remain newer after draft revision mapping', () => {
  const revisions: Record<string, number> = {};
  bumpDraftRevision(revisions, null); // message A in the __new__ bucket
  const submittedRevision = currentDraftRevision(revisions, null); // captured BEFORE createSession await
  bumpDraftRevision(revisions, null); // user types message B while createSession is in flight

  const mappedRevision = transferDraftRevision(revisions, null, 'sess-new');
  assert.equal(mappedRevision, submittedRevision + 1);
  assert.equal(currentDraftRevision(revisions, null), 0);
  assert.equal(
    shouldClearDraftText(revisions, 'sess-new', submittedRevision),
    false,
    'accepting A must not clear B typed during initial session creation',
  );

  // Control: with no edit during createSession, the mapped revision still permits settlement.
  const clean: Record<string, number> = {};
  bumpDraftRevision(clean, null);
  const cleanSubmittedRevision = currentDraftRevision(clean, null);
  transferDraftRevision(clean, null, 'sess-clean');
  assert.equal(shouldClearDraftText(clean, 'sess-clean', cleanSubmittedRevision), true);
});

test('P1-05: a newer edit in ANOTHER session does not block settlement', () => {
  const revisions: Record<string, number> = {};
  bumpDraftRevision(revisions, 'sess-A');
  const submittedRevision = currentDraftRevision(revisions, 'sess-A');
  bumpDraftRevision(revisions, 'sess-B');
  bumpDraftRevision(revisions, 'sess-B');
  assert.equal(shouldClearDraftText(revisions, 'sess-A', submittedRevision), true);
});
