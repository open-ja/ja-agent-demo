/* SPDX-License-Identifier: Apache-2.0 */
import type { ChatMessage, RunSnapshot, SessionDetail, StreamState, SuspensionBatch } from '../types.ts';
import { normalizeDualCursor } from '../lib/dualCursor.ts';
import { emptyStream } from '../lib/stream.ts';
import {
  isTerminalRunState,
  pickNewerCursor,
  shouldApplyAuthoritativeSnapshot,
} from './snapshotReconciliation.ts';
import type { RunAdoptionAction } from './snapshotReconciliation.ts';

/**
 * Pure state-transition helpers shared by `useRunLifecycle`, `useSuspensionActions`,
 * and Node regression tests so hook orchestration rules stay directly testable without
 * duplicating logic or requiring DOM/React mocks.
 *
 * @author kongweiguang
 */

export interface AdoptStreamMergeInput {
  sessionId: string;
  runId: string;
  streamEpoch: string | null;
  transportCursor: string | null;
  initialMessages?: ChatMessage[];
}

/**
 * Decides whether `adoptRun` may clear transport exhaustion / resume a parked run.
 * Explicit `false` always blocks; explicit `true` (e.g. `manualResync`) always permits;
 * omitted `allowResume` never auto-reopens an already exhausted stream.
 */
export function resolveAdoptRunAllowResume(
  targetAllowResume: boolean | undefined,
  isExhausted: boolean,
): boolean {
  if (targetAllowResume === false) return false;
  if (targetAllowResume === true) return true;
  return !isExhausted;
}

export interface SnapshotAdoptionDecision {
  acceptIncoming: boolean;
  force: boolean;
  preserveExisting: boolean;
  ignoreStale: boolean;
}

export interface SequentialGapRecoveryInput<TSnapshot> {
  fetchSnapshot: () => Promise<TSnapshot | null | undefined>;
  fetchHistory: () => Promise<boolean>;
}

/** Returns the current server-selected run when detail has replaced the recovering run. */
export function replacementRunIdForDetail(
  detail: SessionDetail | null | undefined,
  runId: string,
): string | null {
  if (!detail) return null;
  for (const candidate of [detail.activeRunId, detail.suspendedRunId, detail.latestRunId]) {
    if (candidate && candidate !== runId) return candidate;
  }
  return null;
}

/** Resolves which server-selected run should replace a stale gap-recovery target. */
export function resolveGapRecoveryReplacement(
  detail: SessionDetail | null | undefined,
  recoveringRunId: string,
): {
  runId: string;
  state: string | null;
  streamEpoch: string | null;
  allowResume: boolean;
  hydrateSnapshot: true;
  silent: true;
} | null {
  const runId = replacementRunIdForDetail(detail, recoveringRunId);
  if (!runId || !detail) return null;
  return {
    runId,
    state: detail.runState ?? null,
    streamEpoch: detail.streamEpoch ?? null,
    allowResume: detail.activeRunId === runId && !detail.suspendedRunId,
    hydrateSnapshot: true,
    silent: true,
  };
}

const PRE_CANCEL_ACTIVE: ReadonlySet<string> = new Set(['ACCEPTED', 'RUNNING', 'RESUME_REQUESTED']);
const ACTIVE: ReadonlySet<string> = new Set([...PRE_CANCEL_ACTIVE, 'CANCEL_REQUESTED']);
const PARKED: ReadonlySet<string> = new Set(['SUSPENDED', 'PAUSED', 'OUTCOME_UNKNOWN']);

/** Detects a gap snapshot that conflicts with fresher session history or the current projection. */
export function isGapRecoverySnapshotStale(
  snapshot: RunSnapshot,
  detail: SessionDetail | null | undefined,
  runId: string,
  previousStreamEpoch?: string | null,
  currentRevision?: number,
  currentStreamEpoch?: string | null,
): boolean {
  if (snapshot.runId !== runId) return true;
  if (!detail || replacementRunIdForDetail(detail, runId)) return true;

  const snapshotEpoch = snapshot.streamEpoch?.trim() || null;
  const detailEpoch = detail.streamEpoch?.trim() || null;
  const previousEpoch = previousStreamEpoch?.trim() || null;
  if (detailEpoch && snapshotEpoch && detailEpoch !== snapshotEpoch) return true;
  const epochReset = Boolean(
    previousEpoch && snapshotEpoch && previousEpoch !== snapshotEpoch
    && (!detailEpoch || detailEpoch === snapshotEpoch),
  );
  const retainedEpoch = currentStreamEpoch?.trim() || previousEpoch;
  const revisionEpochReset = Boolean(
    retainedEpoch && snapshotEpoch && retainedEpoch !== snapshotEpoch
    && (!detailEpoch || detailEpoch === snapshotEpoch),
  );
  if (previousEpoch && detailEpoch && previousEpoch !== detailEpoch && !epochReset) return true;
  if (!revisionEpochReset && currentRevision !== undefined && snapshot.revision < currentRevision) return true;

  const snapshotState = snapshot.state.trim().toUpperCase();
  const detailState = (detail.runState ?? '').trim().toUpperCase();
  const snapshotPreCancelActive = PRE_CANCEL_ACTIVE.has(snapshotState);
  const snapshotActive = ACTIVE.has(snapshotState);
  const snapshotParked = PARKED.has(snapshotState);
  const detailPreCancelActive = PRE_CANCEL_ACTIVE.has(detailState);
  const detailActive = ACTIVE.has(detailState);
  const detailParked = PARKED.has(detailState) || detail.suspendedRunId === runId;
  const detailTerminal = isTerminalRunState(detailState);
  const detailActiveRun = detail.activeRunId === runId && !detail.suspendedRunId;

  if (snapshotActive && detailTerminal) return true;
  if (
    snapshotPreCancelActive
    && (detailState === 'CANCEL_REQUESTED' || detailParked || detailTerminal || detail.suspendedRunId === runId)
  ) return true;
  if (snapshotState === 'CANCEL_REQUESTED' && (detailTerminal || detailParked)) return true;
  if (snapshotParked && (detailTerminal || detailActive || detailPreCancelActive || detailActiveRun)) return true;
  return false;
}

/**
 * Detects a direct `refreshRunSnapshot` payload that would regress fresher session detail
 * (terminal detail, `CANCEL_REQUESTED` detail back to pre-cancel active, or unforced parked
 * detail back to pre-cancel active), while preserving `detail=RUNNING -> snapshot=SUSPENDED`
 * or `OUTCOME_UNKNOWN` transitions.
 */
export function isSnapshotStaleAgainstDetail(
  snapshot: RunSnapshot,
  detail: SessionDetail | null | undefined,
  runId: string,
  options?: { force?: boolean },
): boolean {
  if (snapshot.runId !== runId) return true;
  if (!detail) return false;
  if (replacementRunIdForDetail(detail, runId)) return true;

  const snapshotEpoch = snapshot.streamEpoch?.trim() || null;
  const detailEpoch = detail.streamEpoch?.trim() || null;
  if (detailEpoch && snapshotEpoch && detailEpoch !== snapshotEpoch) return true;

  const snapshotState = snapshot.state.trim().toUpperCase();
  const detailState = (detail.runState ?? '').trim().toUpperCase();
  const snapshotPreCancelActive = PRE_CANCEL_ACTIVE.has(snapshotState);
  const detailTerminal = isTerminalRunState(detailState);
  const detailParked = PARKED.has(detailState) || detail.suspendedRunId === runId;

  if (detailTerminal && !isTerminalRunState(snapshotState)) return true;
  if (detailState === 'CANCEL_REQUESTED' && snapshotPreCancelActive) return true;
  if (!options?.force && detailParked && snapshotPreCancelActive) return true;
  return false;
}

function isParkedRunState(state: string | null | undefined): boolean {
  if (typeof state !== 'string') return false;
  const upper = state.trim().toUpperCase();
  return upper === 'SUSPENDED' || upper === 'PAUSED' || upper === 'OUTCOME_UNKNOWN';
}

function isEqualOrLowerRevisionSameEpoch(existing: RunSnapshot, incoming: RunSnapshot): boolean {
  const existingEpoch = typeof existing.streamEpoch === 'string' && existing.streamEpoch.trim()
    ? existing.streamEpoch.trim()
    : null;
  const incomingEpoch = typeof incoming.streamEpoch === 'string' && incoming.streamEpoch.trim()
    ? incoming.streamEpoch.trim()
    : null;
  if (existingEpoch && incomingEpoch && existingEpoch !== incomingEpoch) {
    return false;
  }
  const existingRev = typeof existing.revision === 'number' && Number.isFinite(existing.revision)
    ? existing.revision
    : 0;
  const incomingRev = typeof incoming.revision === 'number' && Number.isFinite(incoming.revision)
    ? incoming.revision
    : 0;
  return incomingRev <= existingRev;
}

/**
 * Decides whether `adoptRun` should keep an existing live `RunSnapshot`, ignore a stale or
 * regressive adoption entirely, or apply an authoritative incoming snapshot.
 */
export function shouldAdoptIncomingSnapshot(
  existing: RunSnapshot | null | undefined,
  incoming: RunSnapshot | null | undefined,
  targetRunId: string,
  action: RunAdoptionAction,
  allowResume?: boolean,
): SnapshotAdoptionDecision {
  const sameRun = Boolean(existing && existing.runId === targetRunId);
  const isSubscribable = action === 'subscribe' || action === 'subscribe_cancel_pending';
  const existingTerminal = sameRun && isTerminalRunState(existing?.state);
  const existingParked = sameRun && isParkedRunState(existing?.state);

  // Never allow a non-terminal adoption to reactivate an already-terminal run snapshot.
  if (existingTerminal && action !== 'finish_terminal') {
    return { acceptIncoming: false, force: false, preserveExisting: true, ignoreStale: true };
  }

  if (!incoming) {
    if (existingParked && isSubscribable && allowResume !== true) {
      return { acceptIncoming: false, force: false, preserveExisting: true, ignoreStale: true };
    }
    return {
      acceptIncoming: false,
      force: false,
      // When explicitly resuming a parked run without a snapshot payload, replace the parked
      // snapshot with a subscribable one so adoptRun does not loop back into park_suspended.
      preserveExisting: sameRun && isSubscribable && !existingParked,
      ignoreStale: false,
    };
  }

  // Only terminal transitions may force-overwrite an existing snapshot; never force RUNNING
  // or SUSPENDED over a terminal or newer-revision snapshot.
  const force = action === 'finish_terminal';
  if (sameRun && !force) {
    if (!shouldApplyAuthoritativeSnapshot(existing, incoming, { force: false })) {
      return { acceptIncoming: false, force: false, preserveExisting: true, ignoreStale: true };
    }
    if (
      existingParked
      && isSubscribable
      && allowResume !== true
      && isEqualOrLowerRevisionSameEpoch(existing!, incoming)
    ) {
      return { acceptIncoming: false, force: false, preserveExisting: true, ignoreStale: true };
    }
  }

  return { acceptIncoming: true, force, preserveExisting: false, ignoreStale: false };
}

/**
 * Merges a subscribable-run adoption into the current `StreamState` WITHOUT clobbering
 * live messages, thinking, tool calls, budget, cursors, or transport exhaustion flags
 * for the same non-terminal `runId`.
 */
export function mergeSubscribableStream(
  existing: StreamState | undefined,
  input: AdoptStreamMergeInput,
): StreamState {
  const normalizedIncomingCursor = normalizeDualCursor(input.transportCursor, input.streamEpoch);
  if (existing && existing.runId === input.runId && !existing.terminal) {
    const nextEpoch = input.streamEpoch ?? existing.streamEpoch ?? null;
    const epochChanged = Boolean(existing.streamEpoch && nextEpoch && existing.streamEpoch !== nextEpoch);
    const nextTransportCursor = pickNewerCursor(
      existing.transportCursor ?? existing.lastCursor,
      normalizedIncomingCursor,
      nextEpoch,
    );
    const shouldSeedMessages = existing.messages.length === 0 && (input.initialMessages?.length ?? 0) > 0;
    return {
      ...existing,
      ...(shouldSeedMessages ? { messages: input.initialMessages ?? [] } : {}),
      ...(existing.suspended ? { suspended: false } : {}),
      ...(existing.paused ? { paused: false } : {}),
      ...(nextEpoch ? { streamEpoch: nextEpoch } : {}),
      ...(epochChanged ? { lastCursor: null, lastSequence: undefined } : {}),
      transportCursor: nextTransportCursor,
    };
  }
  return {
    ...emptyStream(input.sessionId, input.runId),
    messages: input.initialMessages ?? [],
    streamEpoch: input.streamEpoch,
    transportCursor: normalizedIncomingCursor,
  };
}

/**
 * Guards async gap recovery against cross-run state overwrites or deleting a newer run's stream.
 * Checks active, suspended, and latest detail run IDs alongside stream and snapshot run IDs because
 * the backend projects `activeRunId = null` for `SUSPENDED` and `OUTCOME_UNKNOWN` runs.
 */
export function isGapRecoveryRunOwned(
  currentStreamRunId: string | null | undefined,
  currentSnapshotRunId: string | null | undefined,
  currentActiveRunId: string | null | undefined,
  targetRunId: string,
  currentSuspendedRunId?: string | null,
  currentLatestRunId?: string | null,
): boolean {
  const normalizedTarget = targetRunId.trim();
  if (!normalizedTarget) return false;
  for (const candidate of [
    currentStreamRunId,
    currentSnapshotRunId,
    currentActiveRunId,
    currentSuspendedRunId,
    currentLatestRunId,
  ]) {
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim();
    if (normalized && normalized !== normalizedTarget) return false;
  }
  return true;
}

/**
 * Retires a session's React `StreamState` only when it still belongs to `runId`, preventing
 * a superseded run's recovery teardown from deleting a newer replacement run's stream.
 */
export function retireStreamForRun(
  streams: Record<string, StreamState>,
  sessionId: string,
  runId: string,
): Record<string, StreamState> {
  const existing = streams[sessionId];
  if (!existing || existing.runId !== runId) return streams;
  const next = { ...streams };
  delete next[sessionId];
  return next;
}

/**
 * Retires a session's cached `RunSnapshot` only when it still belongs to `runId`, keeping
 * any newer replacement run's snapshot untouched.
 */
export function retireRunSnapshotForRun(
  snapshots: Record<string, RunSnapshot>,
  sessionId: string,
  runId: string,
): Record<string, RunSnapshot> {
  const existing = snapshots[sessionId];
  if (!existing || existing.runId !== runId) return snapshots;
  const next = { ...snapshots };
  delete next[sessionId];
  return next;
}

/**
 * Gap recovery may clear ephemeral streamed messages and advance the replay cursor ONLY
 * when BOTH the authoritative run snapshot fetch AND session history refresh succeeded.
 */
export function shouldAdvanceGapRecovery(
  snapshotOk: boolean,
  historyOk: boolean,
): boolean {
  return snapshotOk && historyOk;
}

/**
 * Runs gap recovery sequentially: fetches the authoritative run snapshot FIRST, and only
 * reloads session history after the snapshot resolves. Eliminates the race where a history
 * read finishes before a terminal snapshot was observed and drops final messages.
 */
export async function runSequentialGapRecovery<TSnapshot>(
  input: SequentialGapRecoveryInput<TSnapshot>,
): Promise<TSnapshot> {
  const snapshot = await input.fetchSnapshot().catch(() => null);
  const snapshotOk = snapshot !== null && snapshot !== undefined;
  if (!snapshotOk) {
    throw new Error('回放缺口同步失败');
  }
  const historyOk = await input.fetchHistory().catch(() => false);
  if (!shouldAdvanceGapRecovery(snapshotOk, historyOk === true)) {
    throw new Error('回放缺口同步失败');
  }
  return snapshot;
}

/** Builds the per-batch cache/lock key shared by `useSuspensionActions`. */
export function suspensionBatchKey(sessionId: string, runId: string, batchId: string): string {
  return `${sessionId}:${runId}:${batchId}`;
}

/**
 * Selects the freshest authoritative `SuspensionBatch` matching `batchId` across cache,
 * run snapshot, and session detail so queued serialized decisions never regress to a
 * stale `expectedRevision` when `runSnapshot` is initially absent.
 */
export function pickLatestSuspensionBatch(
  batchId: string,
  ...candidates: Array<SuspensionBatch | null | undefined>
): SuspensionBatch | null {
  let best: SuspensionBatch | null = null;
  for (const candidate of candidates) {
    if (!candidate || candidate.batchId !== batchId) continue;
    if (!best || candidate.revision >= best.revision) {
      best = candidate;
    }
  }
  return best;
}

/** Monotonically bumps a matching batch's revision without discarding its items. */
export function bumpSuspensionBatchRevision(
  batch: SuspensionBatch | null | undefined,
  batchId: string,
  revision: number,
): SuspensionBatch | null {
  if (!batch || batch.batchId !== batchId || !Number.isFinite(revision)) return batch ?? null;
  return {
    ...batch,
    revision: Math.max(batch.revision, revision),
  };
}
