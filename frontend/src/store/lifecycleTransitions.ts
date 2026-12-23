/* SPDX-License-Identifier: Apache-2.0 */
import type { ChatMessage, RunSnapshot, StreamState, SuspensionBatch } from '../types.ts';
import { normalizeDualCursor } from '../lib/dualCursor.ts';
import { emptyStream } from '../lib/stream.ts';
import {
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

/**
 * Decides whether `adoptRun` should keep an existing live `RunSnapshot` rather than
 * overwriting it with a synthetic rev-0 placeholder or an older HTTP snapshot.
 */
export function shouldAdoptIncomingSnapshot(
  existing: RunSnapshot | null | undefined,
  incoming: RunSnapshot | null | undefined,
  targetRunId: string,
  action: RunAdoptionAction,
): { acceptIncoming: boolean; force: boolean; preserveExisting: boolean } {
  const sameRun = Boolean(existing && existing.runId === targetRunId);
  if (!incoming) {
    const isSubscribable = action === 'subscribe' || action === 'subscribe_cancel_pending';
    return {
      acceptIncoming: false,
      force: false,
      preserveExisting: sameRun && isSubscribable,
    };
  }
  const force = action !== 'subscribe' && action !== 'subscribe_cancel_pending';
  if (!force && !shouldApplyAuthoritativeSnapshot(existing, incoming, { force: false })) {
    return { acceptIncoming: false, force: false, preserveExisting: sameRun };
  }
  return { acceptIncoming: true, force, preserveExisting: false };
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
      ...(nextEpoch ? { streamEpoch: nextEpoch } : {}),
      ...(nextTransportCursor ? { transportCursor: nextTransportCursor } : {}),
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
 * Gap recovery may clear ephemeral streamed messages and advance the replay cursor ONLY
 * when BOTH the authoritative run snapshot fetch AND session history refresh succeeded.
 */
export function shouldAdvanceGapRecovery(
  snapshotOk: boolean,
  historyOk: boolean,
): boolean {
  return snapshotOk && historyOk;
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
