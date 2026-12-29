/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { api, errorMessage } from '../lib/api';
import { compactionSavedPercent, formatTokensCompact, mergeContextUsagePayload } from '../lib/contextBudget';
import { normalizeDualCursor, parseDualCursor } from '../lib/dualCursor.ts';
import { resolveEligibleParentForDetailUpdate } from '../lib/eligibleParentRun.ts';
import { isSubscribableRunState } from '../lib/runInteractionState.ts';
import { emptyStream, reduceStreamEvent } from '../lib/stream';
import { countOpenSuspensionItems, validateRunSnapshotResponse } from '../lib/wireNormalizers.ts';
import type {
  AgentStreamEvent,
  ApprovalBatch,
  ChatMessage,
  ChildRun,
  ConnectionState,
  RunSnapshot,
  SessionContextUsage,
  SessionDetail,
  SessionSummary,
  StreamState,
  SuspensionBatch,
  TerminalFailure,
} from '../types';
import { SessionGenerationGuard } from './catalogGuards.ts';
import { createAcceptedRunSnapshot, reduceRunEvent } from './runReducer.ts';
import { RunStreamManager } from './runStreamManager';
import type { GapRecoveryResult, TerminalRunInfo } from './runStreamManager';
import {
  classifyRunAdoption,
  isTerminalRunState,
  pickNewerCursor,
  reconcileRecoverySnapshot,
  shouldApplyAuthoritativeSnapshot,
} from './snapshotReconciliation.ts';
import {
  isGapRecoveryRunOwned,
  isGapRecoverySnapshotStale,
  isSnapshotStaleAgainstDetail,
  mergeSubscribableStream,
  replacementRunIdForDetail,
  resolveGapRecoveryReplacement,
  resolveAdoptRunAllowResume,
  retireRunSnapshotForRun,
  retireStreamForRun,
  runSequentialGapRecovery,
  shouldAdoptIncomingSnapshot,
} from './lifecycleTransitions.ts';

export interface AdoptRunTarget {
  runId: string;
  state?: string | null;
  streamEpoch?: string | null;
  cursor?: string | number | null;
  profileId?: string | null;
  snapshot?: RunSnapshot | null;
  initialMessages?: ChatMessage[];
  contractId?: string | null;
  /** True when this target came from a definitive accepted-run response or operation lookup. */
  accepted?: boolean;
  /** True when adoption originates from recovery/duplicate acceptance where state may have moved on. */
  hydrateSnapshot?: boolean;
  /** Suppresses redundant completion toasts when silently restoring historical state. */
  silent?: boolean;
  /**
   * Controls whether adopting a subscribable run may reopen a transport-exhausted or parked stream.
   * Background detail refreshes pass `false`; explicit user resync passes `true`.
   */
  allowResume?: boolean;
}

export interface RunSessionIds {
  active: string | null;
  suspended: string | null;
}

export interface ApplySnapshotOptions {
  syncStreamState?: boolean;
  force?: boolean;
  /** Only advance projected `stream.lastCursor` when full history was also reloaded (e.g. gap recovery). */
  rebuildCursor?: boolean;
}

interface UseRunLifecycleParams {
  mountedRef: MutableRefObject<boolean>;
  selectedSessionIdRef: MutableRefObject<string | null>;
  sessionsRef: MutableRefObject<SessionSummary[]>;
  detailsRef: MutableRefObject<Record<string, SessionDetail>>;
  contextUsagesRef: MutableRefObject<Record<string, SessionContextUsage>>;
  setSessions: (updater: (current: SessionSummary[]) => SessionSummary[]) => void;
  setDetails: (updater: (current: Record<string, SessionDetail>) => Record<string, SessionDetail>) => void;
  /** Records authoritative acceptance before any follow-up session history read begins. */
  advanceLifecycleGeneration: (sessionId: string) => number;
  currentLifecycleGeneration: (sessionId: string) => number;
  isLifecycleGenerationCurrent: (sessionId: string, generation: number) => boolean;
  loadSession: (
    sessionId: string,
    notify?: boolean,
    background?: boolean,
    options?: { skipActiveAdopt?: boolean },
  ) => Promise<boolean>;
  loadSessions: (notify?: boolean, background?: boolean) => Promise<unknown>;
  loadTree: (sessionId: string, notify?: boolean, background?: boolean) => Promise<boolean>;
  loadContextUsage: (sessionId: string, background?: boolean) => Promise<SessionContextUsage | undefined>;
  applyContextUsageUpdate: (sessionId: string, usage: SessionContextUsage) => void;
  syncChildrenFromSnapshotRef: MutableRefObject<(sessionId: string, parentRunId: string, children: ChildRun[] | undefined) => void>;
  refreshSessionApprovalsRef: MutableRefObject<(sessionId: string, notify?: boolean) => Promise<void>>;
  pushToast: (toast: { variant: 'success' | 'info' | 'error'; title: string; description?: string }) => void;
}

function countPendingApprovals(batch: ApprovalBatch | null | undefined): number {
  if (!batch || !Array.isArray(batch.approvals)) return 0;
  return batch.approvals.filter((item) => item.status === 'PENDING').length;
}

function hasOpenBlockingSuspension(suspension: SuspensionBatch | null | undefined): boolean {
  return countOpenSuspensionItems(suspension) > 0;
}

/**
 * Owns SSE lifecycle, monotonic RunSnapshot reconciliation (P1 #5), bounded awaited gap
 * recovery (P1 #2), transport-exhaustion isolation (P1 #3), visibility reconciliation (P2 #21),
 * and the single `adoptRun()` dispatcher shared across all run-entry paths (P1 #4).
 *
 * @author kongweiguang
 */
export function useRunLifecycle(params: UseRunLifecycleParams) {
  const [streams, setStreamsState] = useState<Record<string, StreamState>>({});
  const streamsRef = useRef<Record<string, StreamState>>(streams);
  const [runSnapshots, setRunSnapshotsState] = useState<Record<string, RunSnapshot>>({});
  const runSnapshotsRef = useRef<Record<string, RunSnapshot>>(runSnapshots);
  const [terminalFailures, setTerminalFailuresState] = useState<Record<string, TerminalFailure>>({});
  const terminalFailuresRef = useRef<Record<string, TerminalFailure>>(terminalFailures);
  const [streamContentRevision, setStreamContentRevision] = useState(0);

  const managerRef = useRef<RunStreamManager | null>(null);
  const runContractsRef = useRef<Record<string, string>>({});
  const runSnapshotGuardRef = useRef(new SessionGenerationGuard());
  const gapRecoveryInFlightRef = useRef(new Map<string, Promise<GapRecoveryResult>>());
  const paramsRef = useRef(params);
  paramsRef.current = params;

  function bumpContentRevision(): void {
    setStreamContentRevision((rev) => rev + 1);
  }

  function commitStreams(update: (current: Record<string, StreamState>) => Record<string, StreamState>): void {
    const next = update(streamsRef.current);
    if (next === streamsRef.current) return;
    streamsRef.current = next;
    setStreamsState(next);
  }

  function commitRunSnapshots(update: (current: Record<string, RunSnapshot>) => Record<string, RunSnapshot>): void {
    const next = update(runSnapshotsRef.current);
    if (next === runSnapshotsRef.current) return;
    runSnapshotsRef.current = next;
    setRunSnapshotsState(next);
  }

  function setTerminalFailure(sessionId: string, failure: TerminalFailure | null): void {
    const current = terminalFailuresRef.current[sessionId];
    if (!failure && !current) return;
    if (
      failure
      && current
      && current.runId === failure.runId
      && current.errorCode === failure.errorCode
      && current.errorMessage === failure.errorMessage
    ) {
      return;
    }
    const next = { ...terminalFailuresRef.current };
    if (failure) next[sessionId] = failure;
    else delete next[sessionId];
    terminalFailuresRef.current = next;
    setTerminalFailuresState(next);
  }

  function dismissTerminalFailure(sessionId?: string): void {
    const target = sessionId ?? paramsRef.current.selectedSessionIdRef.current;
    if (!target) return;
    setTerminalFailure(target, null);
  }

  function updateStreamConnection(sessionId: string, runId: string, connection: ConnectionState): void {
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      const nextExhausted = connection === 'connected' ? false : stream.transportExhausted;
      if (stream.connection === connection && stream.transportExhausted === nextExhausted) return current;
      return {
        ...current,
        [sessionId]: {
          ...stream,
          connection,
          ...(nextExhausted !== stream.transportExhausted ? { transportExhausted: nextExhausted } : {}),
        },
      };
    });
  }

  function clearSessionStream(sessionId: string): void {
    commitStreams((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  /** Stops a run's manager connection and retires only its matching stream and snapshot. */
  function retireRun(sessionId: string, oldRunId: string): void {
    managerRef.current?.stopRun(sessionId, oldRunId);
    commitStreams((current) => retireStreamForRun(current, sessionId, oldRunId));
    commitRunSnapshots((current) => retireRunSnapshotForRun(current, sessionId, oldRunId));
  }

  /**
   * Retires a superseded run and hydrates/adopts the authoritative replacement selected by `detail`,
   * checking for further run switches immediately after each fetch so no superseded run escapes
   * retirement or loses its live SSE subscription.
   */
  async function retireAndAdoptReplacement(
    sessionId: string,
    previousRunId: string,
    initialDetail: SessionDetail | undefined,
  ): Promise<void> {
    const p = paramsRef.current;
    retireRun(sessionId, previousRunId);
    let currentDetail = initialDetail;
    let currentPreviousId = previousRunId;
    const fetchHistory = (): Promise<boolean> => p.loadSession(
      sessionId,
      false,
      true,
      { skipActiveAdopt: true },
    );
    const ensureFromDetailIfSubscribable = (
      detail: SessionDetail | undefined,
      targetRunId: string,
      gen: number,
    ): void => {
      if (!detail || !p.mountedRef.current || !p.isLifecycleGenerationCurrent(sessionId, gen)) return;
      const detailState = (detail.runState ?? '').trim().toUpperCase();
      if (detail.activeRunId !== targetRunId || detail.suspendedRunId || !isSubscribableRunState(detailState)) {
        return;
      }
      const detailEpoch = detail.streamEpoch ?? null;
      const existingStream = streamsRef.current[sessionId];
      const existingSnapshot = runSnapshotsRef.current[sessionId];
      const cursor = pickNewerCursor(
        existingStream?.runId === targetRunId ? (existingStream.transportCursor ?? existingStream.lastCursor) : null,
        existingSnapshot?.runId === targetRunId ? normalizeDualCursor(existingSnapshot.lastCursor, detailEpoch) : null,
        detailEpoch,
      );
      ensureStream(sessionId, targetRunId, {
        streamEpoch: detailEpoch,
        afterCursor: cursor,
        allowResume: true,
      });
    };

    for (let hop = 0; hop < 3; hop += 1) {
      const replacement = resolveGapRecoveryReplacement(currentDetail, currentPreviousId);
      if (!replacement) return;
      // Capture generation per hop so a catalog-driven transition B -> C (which legitimately
      // advances lifecycleGeneration in loadSession) does not abort adopting C.
      const hopGen = p.currentLifecycleGeneration(sessionId);
      const fetchReplacementSnapshot = async (): Promise<RunSnapshot> => validateRunSnapshotResponse(
        await api.getRun(sessionId, replacement.runId),
        replacement.runId,
      );
      let nextSnapshot: RunSnapshot;
      try {
        nextSnapshot = await runSequentialGapRecovery({
          fetchSnapshot: fetchReplacementSnapshot,
          fetchHistory,
        });
      } catch {
        currentDetail = p.detailsRef.current[sessionId];
        if (replacementRunIdForDetail(currentDetail, replacement.runId) !== null) {
          retireRun(sessionId, replacement.runId);
          currentPreviousId = replacement.runId;
          continue;
        }
        ensureFromDetailIfSubscribable(currentDetail, replacement.runId, hopGen);
        return;
      }
      currentDetail = p.detailsRef.current[sessionId];
      let expectedEpoch = currentDetail?.streamEpoch ?? replacement.streamEpoch ?? null;

      if (replacementRunIdForDetail(currentDetail, replacement.runId) !== null) {
        retireRun(sessionId, replacement.runId);
        currentPreviousId = replacement.runId;
        continue;
      }

      let switched = false;
      let retryFailed = false;
      for (let attempt = 0; attempt < 2 && isGapRecoverySnapshotStale(
        nextSnapshot,
        currentDetail,
        replacement.runId,
        expectedEpoch,
      ); attempt += 1) {
        if (!p.mountedRef.current || !p.isLifecycleGenerationCurrent(sessionId, hopGen)) return;
        try {
          nextSnapshot = await runSequentialGapRecovery({
            fetchSnapshot: fetchReplacementSnapshot,
            fetchHistory,
          });
        } catch {
          retryFailed = true;
          break;
        }
        currentDetail = p.detailsRef.current[sessionId];
        if (replacementRunIdForDetail(currentDetail, replacement.runId) !== null) {
          retireRun(sessionId, replacement.runId);
          currentPreviousId = replacement.runId;
          switched = true;
          break;
        }
        expectedEpoch = currentDetail?.streamEpoch ?? expectedEpoch;
      }
      if (switched) continue;

      currentDetail = p.detailsRef.current[sessionId];
      if (replacementRunIdForDetail(currentDetail, replacement.runId) !== null) {
        retireRun(sessionId, replacement.runId);
        currentPreviousId = replacement.runId;
        continue;
      }
      if (retryFailed) {
        ensureFromDetailIfSubscribable(currentDetail, replacement.runId, hopGen);
        return;
      }
      if (!p.mountedRef.current || !p.isLifecycleGenerationCurrent(sessionId, hopGen)) return;
      if (isGapRecoverySnapshotStale(nextSnapshot, currentDetail, replacement.runId, expectedEpoch)) {
        ensureFromDetailIfSubscribable(currentDetail, replacement.runId, hopGen);
        return;
      }
      await adoptRun(sessionId, {
        ...replacement,
        snapshot: nextSnapshot,
        hydrateSnapshot: false,
        silent: true,
      });
      return;
    }

    // If rapid run switching exceeded the 3-hop budget, still connect the latest subscribable run
    // directly from authoritative detail so it is never stranded without SSE.
    const latestDetail = p.detailsRef.current[sessionId];
    const finalReplacement = resolveGapRecoveryReplacement(latestDetail, currentPreviousId);
    if (finalReplacement) {
      ensureFromDetailIfSubscribable(
        latestDetail,
        finalReplacement.runId,
        p.currentLifecycleGeneration(sessionId),
      );
    }
  }

  function currentRunIdsForSession(sessionId: string): RunSessionIds {
    const stream = streamsRef.current[sessionId];
    const detail = paramsRef.current.detailsRef.current[sessionId];
    const summary = paramsRef.current.sessionsRef.current.find((session) => session.sessionId === sessionId);
    const detailActive = detail ? detail.activeRunId ?? null : summary?.activeRunId ?? null;
    const detailSuspended = detail ? detail.suspendedRunId ?? null : summary?.suspendedRunId ?? null;
    if (stream && !stream.terminal) {
      if (stream.suspended) return { active: null, suspended: stream.runId };
      return { active: stream.runId, suspended: detailSuspended };
    }
    return { active: detailActive, suspended: detailSuspended };
  }

  /** Reports whether a different run currently owns the session lifecycle projection. */
  function isRunSuperseded(sessionId: string, runId: string): boolean {
    const detail = paramsRef.current.detailsRef.current[sessionId];
    const stream = streamsRef.current[sessionId];
    const snapshotRunId = runSnapshotsRef.current[sessionId]?.runId;
    const detailMatchesRun = Boolean(
      detail && (
        detail.activeRunId === runId
        || detail.suspendedRunId === runId
        || detail.latestRunId === runId
      ),
    );
    const activeStreamDiffers = Boolean(stream && !stream.terminal && stream.runId !== runId);
    const snapshotDiffers = Boolean(snapshotRunId && snapshotRunId !== runId && !detailMatchesRun);
    return Boolean(replacementRunIdForDetail(detail, runId) || activeStreamDiffers || snapshotDiffers);
  }

  function blockingRunForSession(sessionId: string): string | null {
    const runs = currentRunIdsForSession(sessionId);
    return runs.active ?? runs.suspended;
  }

  /** Clears ephemeral streamed messages once durable history has been refreshed for a parked/recovered run. */
  function clearParkedStreamMessages(sessionId: string, runId: string, force = false): void {
    const persistedCount = paramsRef.current.detailsRef.current[sessionId]?.messages?.length ?? 0;
    if (persistedCount === 0 && !force) return;
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId || (!stream.messages?.length && !stream.currentMessageId)) return current;
      const snapState = (runSnapshotsRef.current[sessionId]?.state ?? '').trim().toUpperCase();
      const parked = stream.suspended || snapState === 'SUSPENDED' || snapState === 'PAUSED' || snapState === 'OUTCOME_UNKNOWN';
      if (!force && !parked) return current;
      return {
        ...current,
        [sessionId]: {
          ...stream,
          messages: [],
          currentMessageId: null,
        },
      };
    });
    bumpContentRevision();
  }

  function getRunManager(): RunStreamManager {
    if (!managerRef.current) {
      managerRef.current = new RunStreamManager({
        onConnection: updateStreamConnection,
        onEvent: applyStreamEvent,
        onTerminal: (info, eventName, event) => { void completeRun(info, eventName, event); },
        onDisconnect: () => {
          // Transient reconnecting state is displayed inline rather than noisy toasts.
        },
        onReconnected: (info) => {
          commitStreams((current) => {
            const stream = current[info.sessionId];
            if (!stream || stream.runId !== info.runId) return current;
            if (!stream.streamGap && !stream.transportExhausted) return current;
            return {
              ...current,
              [info.sessionId]: { ...stream, streamGap: false, transportExhausted: false, error: null },
            };
          });
          void refreshRunSnapshot(info.sessionId, info.runId);
        },
        onUnrecoverable: (info, error) => { void handleUnrecoverable(info, error); },
        onSuspended: (sessionId, runId) => { void handleRunSuspended(sessionId, runId); },
        onPaused: (sessionId, runId) => { void handleRunPaused(sessionId, runId); },
        onOutcomeUnknown: (sessionId, runId) => { void handleRunOutcomeUnknown(sessionId, runId); },
        onEpochChange: (info) => {
          void refreshSessionSnapshot(info.sessionId);
          void refreshRunSnapshot(info.sessionId, info.runId, { force: true, rebuildCursor: true });
        },
        onGapRecover: (info, event) => handleGapRecover(info, event),
      });
    }
    return managerRef.current;
  }

  function isTransportExhausted(runId: string): boolean {
    if (managerRef.current?.isTransportExhausted(runId)) return true;
    return Object.values(streamsRef.current).some((stream) => stream.runId === runId && Boolean(stream.transportExhausted));
  }

  function ensureStream(
    sessionId: string,
    runId: string,
    options?: { streamEpoch?: string | null; allowResume?: boolean; afterCursor?: string | null },
  ): void {
    const knownSnapshot = runSnapshotsRef.current[sessionId];
    const knownDetail = paramsRef.current.detailsRef.current[sessionId];
    const detailAuthoritativelySubscribable = knownDetail?.activeRunId === runId
      && !knownDetail.suspendedRunId
      && isSubscribableRunState(knownDetail.runState);
    if (
      knownSnapshot?.runId === runId
      && !isSubscribableRunState(knownSnapshot.state)
      && !detailAuthoritativelySubscribable
    ) {
      return;
    }
    if (
      knownDetail?.latestRunId === runId
      && knownDetail.runState
      && !isSubscribableRunState(knownDetail.runState)
    ) {
      return;
    }
    const existing = streamsRef.current[sessionId];
    if (existing?.runId === runId && existing.terminal) return;
    const exhausted = Boolean(
      managerRef.current?.isTransportExhausted(runId)
      || (existing?.runId === runId && existing.transportExhausted),
    );
    const allowResume = resolveAdoptRunAllowResume(options?.allowResume, exhausted);
    // Never clear transport exhaustion or reopen an exhausted SSE loop unless explicitly requested.
    if (exhausted && !allowResume) return;
    if (existing && !existing.terminal && existing.runId === runId && !existing.suspended) {
      const targetEpoch = options?.streamEpoch ?? existing.streamEpoch ?? null;
      const epochChanged = Boolean(existing.streamEpoch && targetEpoch && existing.streamEpoch !== targetEpoch);
      const safeAfterCursor = pickNewerCursor(
        existing.transportCursor ?? existing.lastCursor,
        options?.afterCursor ?? null,
        targetEpoch,
      );
      if (epochChanged) {
        commitStreams((current) => {
          const cur = current[sessionId];
          if (!cur || cur.runId !== runId || cur.terminal) return current;
          return {
            ...current,
            [sessionId]: {
              ...cur,
              streamEpoch: targetEpoch!,
              lastCursor: null,
              lastSequence: undefined,
              transportCursor: safeAfterCursor,
            },
          };
        });
      }
      getRunManager().ensure(sessionId, runId, {
        streamEpoch: targetEpoch,
        afterCursor: safeAfterCursor,
        allowResume,
      });
      return;
    }
    if (existing && !existing.terminal && existing.runId !== runId && !existing.suspended) return;
    const base = existing?.runId === runId ? existing : emptyStream(sessionId, runId);
    const targetEpoch = options?.streamEpoch ?? base.streamEpoch ?? null;
    const epochChanged = Boolean(base.streamEpoch && targetEpoch && base.streamEpoch !== targetEpoch);
    const safeAfterCursor = pickNewerCursor(
      base.transportCursor ?? base.lastCursor,
      options?.afterCursor ?? null,
      targetEpoch,
    );
    const next: StreamState = {
      ...base,
      connection: 'connecting',
      terminal: false,
      transportExhausted: false,
      suspended: false,
      error: null,
      ...(targetEpoch ? { streamEpoch: targetEpoch } : {}),
      ...(epochChanged ? { lastCursor: null, lastSequence: undefined } : {}),
      transportCursor: safeAfterCursor,
    };
    commitStreams((current) => ({ ...current, [sessionId]: next }));
    getRunManager().ensure(sessionId, runId, {
      streamEpoch: targetEpoch,
      afterCursor: safeAfterCursor,
      allowResume,
    });
  }

  /** Marks a resumed run active only while it still owns every current projection. */
  function markRunResumed(sessionId: string, runId: string, state: string, streamEpoch?: string | null): boolean {
    const p = paramsRef.current;
    const existing = streamsRef.current[sessionId];
    const existingSnapshot = runSnapshotsRef.current[sessionId];
    const detail = p.detailsRef.current[sessionId];
    if (isRunSuperseded(sessionId, runId)) return false;
    if (existing && existing.runId !== runId && !existing.terminal) return false;
    if (existingSnapshot && (existingSnapshot.runId !== runId || isTerminalRunState(existingSnapshot.state))) return false;
    if (detail) {
      const differentActiveRun = Boolean(detail.activeRunId && detail.activeRunId !== runId);
      const differentSuspendedRun = Boolean(detail.suspendedRunId && detail.suspendedRunId !== runId);
      const noCurrentRun = !detail.activeRunId && !detail.suspendedRunId;
      const differentLatestRun = noCurrentRun && Boolean(detail.latestRunId && detail.latestRunId !== runId);
      const terminalForRun = isTerminalRunState(detail.runState) && (
        detail.activeRunId === runId || detail.suspendedRunId === runId || detail.latestRunId === runId
      );
      if (differentActiveRun || differentSuspendedRun || differentLatestRun || terminalForRun) return false;
    }
    const base = existing && existing.runId === runId ? existing : emptyStream(sessionId, runId);
    commitStreams((current) => ({
      ...current,
      [sessionId]: {
        ...base,
        connection: 'connecting',
        terminal: false,
        transportExhausted: false,
        suspended: false,
        streamGap: false,
        pendingApproval: null,
        error: null,
      },
    }));
    paramsRef.current.setDetails((current) => {
      const detail = current[sessionId];
      return detail
        ? {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: runId,
            suspendedRunId: null,
            pendingApproval: null,
            suspension: null,
            runState: state,
            eligibleParentRunId: resolveEligibleParentForDetailUpdate(detail, runId, state),
          },
        }
        : current;
    });
    paramsRef.current.setSessions((current) => current.map((session) => session.sessionId === sessionId
      ? {
        ...session,
        activeRunId: runId,
        suspendedRunId: null,
        pendingSuspensionCount: 0,
        pendingApprovalCount: 0,
        runState: state,
        updatedAt: new Date().toISOString(),
      }
      : session));
    getRunManager().resume(sessionId, runId, streamEpoch ?? null, base.transportCursor ?? base.lastCursor ?? null);
    return true;
  }

  /**
   * Single authoritative reconciliation entry point for RunSnapshot updates coming from REST.
   * Guarded monotonically by `(runId, epoch, revision, cursor)` so slow HTTP responses never
   * overwrite newer SSE state, and separates `transportCursor` from projected `lastCursor` (P1 #5).
   */
  function applyAuthoritativeSnapshot(
    sessionId: string,
    snapshot: RunSnapshot,
    options?: ApplySnapshotOptions,
  ): RunSnapshot {
    const normalizedCursor = normalizeDualCursor(snapshot.lastCursor, snapshot.streamEpoch);
    const normalizedSnapshot: RunSnapshot = {
      ...snapshot,
      isSynthetic: false,
      lastCursor: normalizedCursor,
      unknownOutcomes: Array.isArray(snapshot.unknownOutcomes) ? snapshot.unknownOutcomes : [],
      loopGuardNotices: Array.isArray(snapshot.loopGuardNotices) ? snapshot.loopGuardNotices : [],
      guardrailNotices: Array.isArray(snapshot.guardrailNotices) ? snapshot.guardrailNotices : [],
      forwardedSubRunEvents: Array.isArray(snapshot.forwardedSubRunEvents) ? snapshot.forwardedSubRunEvents : [],
      children: Array.isArray(snapshot.children) ? snapshot.children : [],
    };
    const existing = runSnapshotsRef.current[sessionId];
    if (!shouldApplyAuthoritativeSnapshot(existing, normalizedSnapshot, { force: options?.force })) {
      return existing!;
    }

    const stateUpper = (normalizedSnapshot.state ?? '').trim().toUpperCase();
    const isTerminalState = isTerminalRunState(stateUpper);
    const isOutcomeUnknown = stateUpper === 'OUTCOME_UNKNOWN';
    const isSuspended = stateUpper === 'SUSPENDED';
    const isPausedState = stateUpper === 'PAUSED';
    const isParkedState = isOutcomeUnknown || isSuspended || isPausedState;
    const isCancelRequested = stateUpper === 'CANCEL_REQUESTED';
    const isRunningState = stateUpper === 'RUNNING'
      || stateUpper === 'ACCEPTED'
      || stateUpper === 'RESUME_REQUESTED'
      || isCancelRequested;

    commitRunSnapshots((current) => ({ ...current, [sessionId]: normalizedSnapshot }));

    // Merge ONLY this parent's child group into the session-wide collection (P2 #11).
    paramsRef.current.syncChildrenFromSnapshotRef.current(
      sessionId,
      normalizedSnapshot.runId,
      normalizedSnapshot.children,
    );

    if (stateUpper === 'FAILED') {
      setTerminalFailure(sessionId, {
        runId: normalizedSnapshot.runId,
        errorCode: normalizedSnapshot.errorCode ?? null,
        errorMessage: normalizedSnapshot.errorMessage?.trim() || '本次运行未成功完成，请检查配置或工具返回后重试',
        at: normalizedSnapshot.completedAt ?? normalizedSnapshot.updatedAt ?? new Date().toISOString(),
      });
    } else if (isRunningState && terminalFailuresRef.current[sessionId]?.runId !== normalizedSnapshot.runId) {
      setTerminalFailure(sessionId, null);
    }

    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== normalizedSnapshot.runId) return current;
      const nextConnection: ConnectionState = isTerminalState || isParkedState
        ? 'closed'
        : isRunningState && options?.syncStreamState
          ? 'connecting'
          : stream.connection;
      const epochChanged = Boolean(
        stream.streamEpoch
        && normalizedSnapshot.streamEpoch
        && stream.streamEpoch !== normalizedSnapshot.streamEpoch,
      );
      const nextTransportCursor = pickNewerCursor(
        stream.transportCursor ?? stream.lastCursor,
        normalizedCursor,
        normalizedSnapshot.streamEpoch ?? stream.streamEpoch,
      );
      return {
        ...current,
        [sessionId]: {
          ...stream,
          streamGap: options?.rebuildCursor ? false : stream.streamGap,
          // Keep projected `lastCursor` intact unless history was rebuilt or epoch changed.
          transportCursor: nextTransportCursor,
          ...(epochChanged ? { lastCursor: null, lastSequence: undefined } : {}),
          ...(options?.rebuildCursor && normalizedCursor ? { lastCursor: normalizedCursor } : {}),
          ...(normalizedSnapshot.streamEpoch ? { streamEpoch: normalizedSnapshot.streamEpoch } : {}),
          budget: normalizedSnapshot.budget ?? null,
          suspension: isTerminalState ? null : (normalizedSnapshot.suspension ?? null),
          unknownOutcomes: normalizedSnapshot.unknownOutcomes,
          loopGuardNotices: normalizedSnapshot.loopGuardNotices,
          guardrailNotices: normalizedSnapshot.guardrailNotices,
          forwardedSubRunEvents: normalizedSnapshot.forwardedSubRunEvents,
          phase: normalizedSnapshot.phase ?? stream.phase ?? null,
          activeTurn: normalizedSnapshot.activeTurn ?? stream.activeTurn ?? 0,
          revision: normalizedSnapshot.revision ?? stream.revision ?? 0,
          ...(options?.syncStreamState ? {
            terminal: isTerminalState,
            transportExhausted: isTerminalState || isParkedState ? false : stream.transportExhausted,
            suspended: isParkedState,
            connection: nextConnection,
            ...(isRunningState ? { error: null } : {}),
          } : {}),
        },
      };
    });

    if (normalizedSnapshot.contextUsage) {
      paramsRef.current.applyContextUsageUpdate(sessionId, normalizedSnapshot.contextUsage);
    }

    if (options?.syncStreamState) {
      const nextActiveRunId = isRunningState ? normalizedSnapshot.runId : null;
      const nextSuspendedRunId = (isSuspended || isOutcomeUnknown) ? normalizedSnapshot.runId : null;
      const openPendingCount = countOpenSuspensionItems(normalizedSnapshot.suspension);
      paramsRef.current.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail) return current;
        return {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: nextActiveRunId,
            suspendedRunId: nextSuspendedRunId,
            latestRunId: normalizedSnapshot.runId,
            runState: normalizedSnapshot.state,
            suspension: isTerminalState ? null : normalizedSnapshot.suspension,
            ...(isTerminalState || isRunningState ? { pendingApproval: null } : {}),
          },
        };
      });
      paramsRef.current.setSessions((current) => current.map((session) => session.sessionId === sessionId
        ? {
          ...session,
          activeRunId: nextActiveRunId,
          suspendedRunId: nextSuspendedRunId,
          runState: normalizedSnapshot.state,
          pendingSuspensionCount: isTerminalState || isRunningState ? 0 : openPendingCount,
          pendingApprovalCount: isTerminalState || isRunningState ? 0 : openPendingCount,
        }
        : session));

      if (isTerminalState) {
        getRunManager().closeRun(normalizedSnapshot.runId);
      } else if (isParkedState) {
        getRunManager().parkRun(sessionId, normalizedSnapshot.runId);
      } else if (isRunningState && !hasOpenBlockingSuspension(normalizedSnapshot.suspension)) {
        markRunResumed(sessionId, normalizedSnapshot.runId, normalizedSnapshot.state, normalizedSnapshot.streamEpoch ?? null);
      }
    }

    return normalizedSnapshot;
  }

  /**
   * Applies a verified recovery snapshot and reconciles equal-revision authoritative business
   * state even when the REST cursor trails the live SSE cursor in the same epoch.
   */
  function applyRecoveredAuthoritativeSnapshot(sessionId: string, snapshot: RunSnapshot): RunSnapshot {
    const rawApplied = applyAuthoritativeSnapshot(sessionId, snapshot, {
      syncStreamState: true,
      force: true,
      rebuildCursor: true,
    });
    const reconciled = reconcileRecoverySnapshot(rawApplied, snapshot);
    if (reconciled === rawApplied) {
      commitStreams((current) => {
        const stream = current[sessionId];
        if (!stream || stream.runId !== rawApplied.runId || !stream.streamGap) return current;
        return { ...current, [sessionId]: { ...stream, streamGap: false } };
      });
      return rawApplied;
    }
    const stateUpper = (reconciled.state ?? '').trim().toUpperCase();
    const isTerminal = isTerminalRunState(stateUpper);
    const isParked = stateUpper === 'SUSPENDED' || stateUpper === 'PAUSED' || stateUpper === 'OUTCOME_UNKNOWN';
    const isSuspendedOrUnknown = stateUpper === 'SUSPENDED' || stateUpper === 'OUTCOME_UNKNOWN';
    const isActive = stateUpper === 'ACCEPTED'
      || stateUpper === 'RUNNING'
      || stateUpper === 'RESUME_REQUESTED'
      || stateUpper === 'CANCEL_REQUESTED';
    commitRunSnapshots((current) => {
      const cur = current[sessionId];
      return cur && cur.runId === reconciled.runId ? { ...current, [sessionId]: reconciled } : current;
    });
    paramsRef.current.syncChildrenFromSnapshotRef.current(
      sessionId,
      reconciled.runId,
      reconciled.children,
    );
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== reconciled.runId) return current;
      const nextConnection: ConnectionState = isTerminal || isParked
        ? 'closed'
        : isActive
          ? 'connecting'
          : stream.connection;
      const targetEpoch = reconciled.streamEpoch ?? stream.streamEpoch ?? null;
      const nextTransportCursor = pickNewerCursor(
        stream.transportCursor ?? stream.lastCursor,
        normalizeDualCursor(reconciled.lastCursor, targetEpoch),
        targetEpoch,
      );
      return {
        ...current,
        [sessionId]: {
          ...stream,
          streamGap: false,
          transportCursor: nextTransportCursor,
          ...(nextTransportCursor ? { lastCursor: nextTransportCursor } : {}),
          ...(targetEpoch ? { streamEpoch: targetEpoch } : {}),
          budget: reconciled.budget ?? stream.budget ?? null,
          suspension: isTerminal ? null : (reconciled.suspension ?? null),
          unknownOutcomes: reconciled.unknownOutcomes,
          loopGuardNotices: reconciled.loopGuardNotices,
          phase: reconciled.phase ?? stream.phase ?? null,
          activeTurn: reconciled.activeTurn ?? stream.activeTurn ?? 0,
          revision: reconciled.revision ?? stream.revision ?? 0,
          terminal: isTerminal,
          transportExhausted: isTerminal || isParked ? false : stream.transportExhausted,
          suspended: isParked,
          connection: nextConnection,
          ...(isActive ? { error: null } : {}),
        },
      };
    });
    if (stateUpper === 'FAILED') {
      setTerminalFailure(sessionId, {
        runId: reconciled.runId,
        errorCode: reconciled.errorCode ?? null,
        errorMessage: reconciled.errorMessage?.trim() || '本次运行未成功完成，请检查配置或工具返回后重试',
        at: reconciled.completedAt ?? reconciled.updatedAt ?? new Date().toISOString(),
      });
    } else if (isActive && terminalFailuresRef.current[sessionId]?.runId !== reconciled.runId) {
      setTerminalFailure(sessionId, null);
    }
    const nextActiveRunId = isActive ? reconciled.runId : null;
    const nextSuspendedRunId = isSuspendedOrUnknown ? reconciled.runId : null;
    const openPendingCount = countOpenSuspensionItems(reconciled.suspension);
    paramsRef.current.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      return {
        ...current,
        [sessionId]: {
          ...detail,
          activeRunId: nextActiveRunId,
          suspendedRunId: nextSuspendedRunId,
          latestRunId: reconciled.runId,
          runState: reconciled.state,
          suspension: isTerminal ? null : reconciled.suspension,
          ...(isTerminal || isActive ? { pendingApproval: null } : {}),
        },
      };
    });
    paramsRef.current.setSessions((current) => current.map((session) => session.sessionId === sessionId
      ? {
        ...session,
        activeRunId: nextActiveRunId,
        suspendedRunId: nextSuspendedRunId,
        runState: reconciled.state,
        pendingSuspensionCount: isTerminal || isActive ? 0 : openPendingCount,
        pendingApprovalCount: isTerminal || isActive ? 0 : openPendingCount,
      }
      : session));
    if (isTerminal) {
      getRunManager().closeRun(reconciled.runId);
    } else if (isParked) {
      getRunManager().parkRun(sessionId, reconciled.runId);
    }
    return reconciled;
  }

  /** Fetches the authoritative Ja 1.0.0 RunSnapshot with per-session generation & runId guards. */
  async function refreshRunSnapshot(
    sessionIdParam?: string,
    runIdParam?: string,
    options?: ApplySnapshotOptions,
  ): Promise<RunSnapshot | null> {
    const p = paramsRef.current;
    const sessionId = sessionIdParam ?? p.selectedSessionIdRef.current;
    if (!sessionId) return null;
    const detail = p.detailsRef.current[sessionId];
    const runs = currentRunIdsForSession(sessionId);
    const runId = runIdParam
      ?? runs.active
      ?? runs.suspended
      ?? detail?.latestRunId
      ?? runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!runId) return null;
    const lifecycleGeneration = p.currentLifecycleGeneration(sessionId);
    const seq = runSnapshotGuardRef.current.begin(sessionId);
    try {
      const raw = await api.getRun(sessionId, runId);
      const snapshot = validateRunSnapshotResponse(raw, runId);
      if (!p.mountedRef.current || runSnapshotGuardRef.current.isStale(sessionId, seq)) return null;
      const currentTarget = p.detailsRef.current[sessionId]?.activeRunId
        ?? p.detailsRef.current[sessionId]?.suspendedRunId
        ?? p.detailsRef.current[sessionId]?.latestRunId
        ?? null;
      if (
        !p.isLifecycleGenerationCurrent(sessionId, lifecycleGeneration)
        || isRunSuperseded(sessionId, runId)
        || (currentTarget !== null && currentTarget !== runId)
      ) return null;
      if (isSnapshotStaleAgainstDetail(snapshot, p.detailsRef.current[sessionId], runId, options)) return null;
      return applyAuthoritativeSnapshot(sessionId, snapshot, options);
    } catch {
      return null;
    }
  }

  /** Detach or resume a stale suspended stream once authoritative detail says the wait ended. */
  function reconcileStreamWithDetail(sessionId: string, detail: SessionDetail | undefined): void {
    if (!detail) return;
    const stream = streamsRef.current[sessionId];
    if (!stream || stream.terminal || !stream.suspended) return;
    const detailEpoch = detail.streamEpoch ?? null;
    if (detailEpoch && stream.streamEpoch && detailEpoch !== stream.streamEpoch) {
      ensureStream(sessionId, stream.runId, { streamEpoch: detailEpoch, allowResume: true });
      return;
    }
    const activeMatch = detail.activeRunId === stream.runId;
    const suspendedMatch = detail.suspendedRunId === stream.runId;
    if (activeMatch && !detail.suspendedRunId && isSubscribableRunState(detail.runState)) {
      ensureStream(sessionId, stream.runId, {
        streamEpoch: detailEpoch ?? stream.streamEpoch,
        allowResume: true,
      });
    } else if (!activeMatch && !suspendedMatch && !detail.suspension && !detail.pendingApproval) {
      clearSessionStream(sessionId);
    }
  }

  async function refreshSessionSnapshot(sessionId: string): Promise<void> {
    const p = paramsRef.current;
    await p.loadSession(sessionId, false, true);
    await p.refreshSessionApprovalsRef.current(sessionId);
    await Promise.all([
      p.loadSessions(false, true),
      p.loadTree(sessionId, false, true),
      p.loadContextUsage(sessionId, true),
    ]);
    reconcileStreamWithDetail(sessionId, p.detailsRef.current[sessionId]);
  }

  /**
   * SINGLE shared run-adoption dispatcher (P1 #4) used across normal HTTP 202 acceptance,
   * idempotent duplicate acceptance, operation lookup recovery, and page restoration.
   */
  async function adoptRun(sessionId: string, target: AdoptRunTarget): Promise<RunSnapshot | null> {
    const p = paramsRef.current;
    const lifecycleGeneration = target.accepted
      ? p.advanceLifecycleGeneration(sessionId)
      : p.currentLifecycleGeneration(sessionId);
    if (target.contractId) runContractsRef.current[target.runId] = target.contractId;

    let snapshot = target.snapshot ?? null;
    const initialAction = classifyRunAdoption(snapshot?.state ?? target.state);
    const shouldHydrate = Boolean(
      !snapshot && (
        target.hydrateSnapshot
        || initialAction === 'park_suspended'
        || initialAction === 'park_paused'
        || initialAction === 'park_outcome_unknown'
        || initialAction === 'finish_terminal'
      ),
    );

    if (shouldHydrate) {
      try {
        snapshot = validateRunSnapshotResponse(await api.getRun(sessionId, target.runId), target.runId);
      } catch {
        // Fall back to target metadata when transient snapshot fetch fails.
      }
      if (
        !p.mountedRef.current
        || !p.isLifecycleGenerationCurrent(sessionId, lifecycleGeneration)
      ) return runSnapshotsRef.current[sessionId] ?? snapshot;
    }

    const incomingState = (snapshot?.state ?? target.state ?? 'ACCEPTED').trim().toUpperCase();
    const incomingAction = classifyRunAdoption(incomingState);
    if (!target.accepted && replacementRunIdForDetail(p.detailsRef.current[sessionId], target.runId)) {
      return runSnapshotsRef.current[sessionId] ?? snapshot;
    }

    const existingSnapshot = runSnapshotsRef.current[sessionId];
    const snapshotDecision = shouldAdoptIncomingSnapshot(
      existingSnapshot,
      snapshot,
      target.runId,
      incomingAction,
      target.allowResume,
    );
    if (snapshotDecision.ignoreStale && existingSnapshot) {
      const existingAction = classifyRunAdoption(existingSnapshot.state);
      const detailForRun = p.detailsRef.current[sessionId];
      const detailSubscribable = detailForRun?.activeRunId === target.runId
        && !detailForRun.suspendedRunId
        && isSubscribableRunState(detailForRun.runState);
      const existingSubscribable = existingSnapshot.runId === target.runId
        && (existingAction === 'subscribe' || existingAction === 'subscribe_cancel_pending' || detailSubscribable);
      if (existingSubscribable && p.mountedRef.current) {
        const existingStream = streamsRef.current[sessionId];
        const exhausted = Boolean(
          managerRef.current?.isTransportExhausted(target.runId)
          || (existingStream?.runId === target.runId && existingStream.transportExhausted),
        );
        const allowResume = resolveAdoptRunAllowResume(target.allowResume, exhausted);
        if (!exhausted || allowResume) {
          const existingEpochForStream = (detailSubscribable ? detailForRun?.streamEpoch : null)
            ?? existingSnapshot.streamEpoch
            ?? target.streamEpoch
            ?? null;
          const existingCursorForStream = existingStream?.runId === target.runId
            ? pickNewerCursor(
              existingStream.transportCursor ?? existingStream.lastCursor,
              normalizeDualCursor(existingSnapshot.lastCursor, existingEpochForStream),
              existingEpochForStream,
            )
            : normalizeDualCursor(existingSnapshot.lastCursor, existingEpochForStream);
          ensureStream(sessionId, target.runId, {
            streamEpoch: existingEpochForStream,
            afterCursor: existingCursorForStream,
            allowResume,
          });
        }
      }
      if (detailSubscribable && existingSnapshot.runId === target.runId && (existingAction === 'park_suspended' || existingAction === 'park_paused')) {
        const detailState = (detailForRun?.runState ?? 'RUNNING').trim().toUpperCase();
        const reconciledSnapshot: RunSnapshot = {
          ...existingSnapshot,
          state: detailState,
          phase: detailState,
          suspension: null,
        };
        commitRunSnapshots((current) => {
          const cur = current[sessionId];
          return cur && cur.runId === target.runId ? { ...current, [sessionId]: reconciledSnapshot } : current;
        });
        return reconciledSnapshot;
      }
      return existingSnapshot;
    }

    const incomingEpoch = snapshot?.streamEpoch ?? target.streamEpoch ?? null;
    const incomingCursor = normalizeDualCursor(snapshot?.lastCursor ?? target.cursor, incomingEpoch);
    const existingEpoch = existingSnapshot?.streamEpoch?.trim() || null;
    const sameEpochOrUnknown = !existingEpoch || !incomingEpoch || existingEpoch === incomingEpoch;
    let authoritativeSnapshot = snapshot
      ? (snapshotDecision.acceptIncoming
        ? applyAuthoritativeSnapshot(sessionId, snapshot, {
          syncStreamState: false,
          force: snapshotDecision.force,
        })
        : existingSnapshot!)
      : snapshotDecision.preserveExisting
        ? existingSnapshot!
        : (() => {
          const created = createAcceptedRunSnapshot({
            sessionId,
            runId: target.runId,
            state: incomingState,
            streamEpoch: incomingEpoch,
            cursor: incomingCursor,
            profileId: target.profileId ?? null,
          });
          // Preserve monotonic revision when synthesizing a subscribable snapshot on resume
          // within the same epoch so revision never regresses to 0.
          return existingSnapshot?.runId === target.runId && sameEpochOrUnknown
            ? { ...created, revision: existingSnapshot.revision }
            : created;
        })();

    if (!snapshot && !snapshotDecision.preserveExisting) {
      commitRunSnapshots((current) => ({ ...current, [sessionId]: authoritativeSnapshot }));
    }

    let effectiveState = (authoritativeSnapshot.state ?? 'ACCEPTED').trim().toUpperCase();
    const targetState = target.state?.trim().toUpperCase();
    if (
      targetState === 'CANCEL_REQUESTED'
      && (effectiveState === 'ACCEPTED' || effectiveState === 'RUNNING')
      && existingSnapshot?.runId === target.runId
      && sameEpochOrUnknown
    ) {
      effectiveState = 'CANCEL_REQUESTED';
      authoritativeSnapshot = { ...authoritativeSnapshot, state: effectiveState };
      commitRunSnapshots((current) => {
        const currentSnapshot = current[sessionId];
        if (!currentSnapshot || currentSnapshot.runId !== target.runId) return current;
        return { ...current, [sessionId]: { ...currentSnapshot, state: 'CANCEL_REQUESTED' } };
      });
    }
    const action = classifyRunAdoption(effectiveState);
    if (
      !target.accepted
      && action !== 'subscribe'
      && action !== 'subscribe_cancel_pending'
      && isRunSuperseded(sessionId, target.runId)
    ) {
      return runSnapshotsRef.current[sessionId] ?? null;
    }
    const effectiveEpoch = (!snapshot && target.streamEpoch)
      ? target.streamEpoch
      : (authoritativeSnapshot.streamEpoch ?? target.streamEpoch ?? null);
    const effectiveCursor = pickNewerCursor(
      normalizeDualCursor(authoritativeSnapshot.lastCursor, effectiveEpoch),
      incomingCursor,
      effectiveEpoch,
    );

    if (action === 'finish_terminal') {
      getRunManager().closeRun(target.runId);
      p.setSessions((current) => current.map((session) => session.sessionId === sessionId
        ? {
          ...session,
          activeRunId: session.activeRunId === target.runId ? null : session.activeRunId,
          suspendedRunId: session.suspendedRunId === target.runId ? null : session.suspendedRunId,
          pendingSuspensionCount: 0,
          pendingApprovalCount: 0,
          runState: effectiveState,
          updatedAt: new Date().toISOString(),
        }
        : session));
      p.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail) return current;
        return {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: detail.activeRunId === target.runId ? null : detail.activeRunId,
            suspendedRunId: detail.suspendedRunId === target.runId ? null : detail.suspendedRunId,
            latestRunId: target.runId,
            runState: effectiveState,
            suspension: null,
            pendingApproval: null,
          },
        };
      });
      if (effectiveState === 'FAILED') {
        setTerminalFailure(sessionId, {
          runId: target.runId,
          errorCode: authoritativeSnapshot.errorCode ?? null,
          errorMessage: authoritativeSnapshot.errorMessage?.trim() || '本次运行未成功完成，请检查错误详情后重试',
          at: authoritativeSnapshot.completedAt ?? authoritativeSnapshot.updatedAt ?? new Date().toISOString(),
        });
      }
      const loaded = await p.loadSession(sessionId, false, true);
      await Promise.all([
        p.loadTree(sessionId, false, true),
        p.loadSessions(false, true),
        p.loadContextUsage(sessionId, true),
      ]);
      if (!p.mountedRef.current || isRunSuperseded(sessionId, target.runId)) return authoritativeSnapshot;
      if (loaded) {
        commitStreams((current) => retireStreamForRun(current, sessionId, target.runId));
      } else {
        commitStreams((current) => {
          const stream = current[sessionId];
          if (!stream || stream.runId !== target.runId) return current;
          return {
            ...current,
            [sessionId]: {
              ...stream,
              terminal: true,
              connection: 'closed',
              transportExhausted: false,
              suspended: false,
            },
          };
        });
      }
      bumpContentRevision();
      return authoritativeSnapshot;
    }

    if (action === 'park_outcome_unknown') {
      setTerminalFailure(sessionId, null);
      getRunManager().parkRun(sessionId, target.runId);
      p.setSessions((current) => current.map((session) => session.sessionId === sessionId
        ? {
          ...session,
          activeRunId: null,
          suspendedRunId: target.runId,
          runState: 'OUTCOME_UNKNOWN',
          updatedAt: new Date().toISOString(),
        }
        : session));
      p.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail) return current;
        return {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: null,
            suspendedRunId: target.runId,
            latestRunId: target.runId,
            runState: 'OUTCOME_UNKNOWN',
          },
        };
      });
      commitStreams((current) => ({
        ...current,
        [sessionId]: {
          ...emptyStream(sessionId, target.runId, 'closed'),
          messages: target.initialMessages ?? [],
          suspended: true,
          terminal: false,
          transportExhausted: false,
          streamEpoch: effectiveEpoch,
          transportCursor: effectiveCursor,
          unknownOutcomes: authoritativeSnapshot.unknownOutcomes,
        },
      }));
      // Ensure reconciliation records are freshly hydrated alongside session history.
      const [, outcomesResult] = await Promise.allSettled([
        p.loadSession(sessionId, false, true),
        api.getUnknownOutcomes(sessionId, target.runId),
      ]);
      if (
        p.mountedRef.current
        && !isRunSuperseded(sessionId, target.runId)
        && outcomesResult.status === 'fulfilled'
        && Array.isArray(outcomesResult.value)
      ) {
        commitRunSnapshots((current) => {
          const existing = current[sessionId];
          if (!existing || existing.runId !== target.runId) return current;
          return { ...current, [sessionId]: { ...existing, unknownOutcomes: outcomesResult.value } };
        });
      }
      if (!p.mountedRef.current || isRunSuperseded(sessionId, target.runId)) return authoritativeSnapshot;
      clearParkedStreamMessages(sessionId, target.runId);
      await p.loadSessions(false, true);
      if (!p.mountedRef.current || isRunSuperseded(sessionId, target.runId)) return authoritativeSnapshot;
      return runSnapshotsRef.current[sessionId] ?? authoritativeSnapshot;
    }

    if (action === 'park_suspended') {
      setTerminalFailure(sessionId, null);
      getRunManager().parkRun(sessionId, target.runId);
      const openCount = countOpenSuspensionItems(authoritativeSnapshot.suspension);
      p.setSessions((current) => current.map((session) => session.sessionId === sessionId
        ? {
          ...session,
          activeRunId: null,
          suspendedRunId: target.runId,
          pendingSuspensionCount: openCount,
          pendingApprovalCount: openCount,
          runState: 'SUSPENDED',
          updatedAt: new Date().toISOString(),
        }
        : session));
      p.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail) return current;
        return {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: null,
            suspendedRunId: target.runId,
            latestRunId: target.runId,
            runState: 'SUSPENDED',
            suspension: authoritativeSnapshot.suspension,
            eligibleParentRunId: resolveEligibleParentForDetailUpdate(
              detail,
              target.runId,
              'SUSPENDED',
            ),
          },
        };
      });
      commitStreams((current) => ({
        ...current,
        [sessionId]: {
          ...emptyStream(sessionId, target.runId, 'closed'),
          messages: target.initialMessages ?? [],
          suspended: true,
          terminal: false,
          transportExhausted: false,
          streamEpoch: effectiveEpoch,
          transportCursor: effectiveCursor,
          suspension: authoritativeSnapshot.suspension,
        },
      }));
      await refreshSessionSnapshot(sessionId);
      if (
        !p.mountedRef.current
        || !p.isLifecycleGenerationCurrent(sessionId, lifecycleGeneration)
        || isRunSuperseded(sessionId, target.runId)
      ) return authoritativeSnapshot;
      clearParkedStreamMessages(sessionId, target.runId);
      return runSnapshotsRef.current[sessionId] ?? authoritativeSnapshot;
    }

    if (action === 'park_paused') {
      setTerminalFailure(sessionId, null);
      getRunManager().parkRun(sessionId, target.runId);
      p.setSessions((current) => current.map((session) => session.sessionId === sessionId
        ? {
          ...session,
          activeRunId: null,
          suspendedRunId: null,
          pendingSuspensionCount: 0,
          pendingApprovalCount: 0,
          runState: 'PAUSED',
          updatedAt: new Date().toISOString(),
        }
        : session));
      p.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail) return current;
        return {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: null,
            suspendedRunId: null,
            latestRunId: target.runId,
            runState: 'PAUSED',
            suspension: null,
            pendingApproval: null,
            eligibleParentRunId: resolveEligibleParentForDetailUpdate(
              detail,
              target.runId,
              'PAUSED',
            ),
          },
        };
      });
      commitStreams((current) => ({
        ...current,
        [sessionId]: {
          ...emptyStream(sessionId, target.runId, 'closed'),
          messages: target.initialMessages ?? [],
          suspended: true,
          terminal: false,
          transportExhausted: false,
          streamEpoch: effectiveEpoch,
          transportCursor: effectiveCursor,
        },
      }));
      await refreshSessionSnapshot(sessionId);
      if (
        !p.mountedRef.current
        || !p.isLifecycleGenerationCurrent(sessionId, lifecycleGeneration)
        || isRunSuperseded(sessionId, target.runId)
      ) return authoritativeSnapshot;
      clearParkedStreamMessages(sessionId, target.runId);
      return runSnapshotsRef.current[sessionId] ?? authoritativeSnapshot;
    }

    // Subscribable states: ACCEPTED / RUNNING / RESUME_REQUESTED / CANCEL_REQUESTED.
    setTerminalFailure(sessionId, null);
    p.setSessions((current) => current.map((session) => session.sessionId === sessionId
      ? {
        ...session,
        activeRunId: target.runId,
        suspendedRunId: null,
        pendingSuspensionCount: 0,
        pendingApprovalCount: 0,
        runState: effectiveState,
        updatedAt: new Date().toISOString(),
      }
      : session));
    p.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      return {
        ...current,
        [sessionId]: {
          ...detail,
          activeRunId: target.runId,
          suspendedRunId: null,
          latestRunId: target.runId,
          runState: effectiveState,
          suspension: null,
          pendingApproval: null,
          eligibleParentRunId: resolveEligibleParentForDetailUpdate(
            detail,
            target.runId,
            effectiveState,
          ),
        },
      };
    });
    const existingStream = streamsRef.current[sessionId];
    const exhausted = Boolean(
      managerRef.current?.isTransportExhausted(target.runId)
      || (existingStream?.runId === target.runId && existingStream.transportExhausted),
    );
    const allowResume = resolveAdoptRunAllowResume(target.allowResume, exhausted);
    const streamCursorForEnsure = existingStream?.runId === target.runId && !existingStream.terminal
      ? pickNewerCursor(
        existingStream.transportCursor ?? existingStream.lastCursor,
        effectiveCursor,
        effectiveEpoch,
      )
      : effectiveCursor;
    commitStreams((current) => {
      const currentStream = current[sessionId];
      const merged = mergeSubscribableStream(currentStream, {
        sessionId,
        runId: target.runId,
        streamEpoch: effectiveEpoch,
        transportCursor: effectiveCursor,
        initialMessages: target.initialMessages,
      });
      if (merged === currentStream) return current;
      return { ...current, [sessionId]: merged };
    });
    bumpContentRevision();
    if (!exhausted || allowResume) {
      ensureStream(sessionId, target.runId, {
        streamEpoch: effectiveEpoch,
        afterCursor: streamCursorForEnsure,
        allowResume,
      });
    }
    return authoritativeSnapshot;
  }

  /**
   * Single-flight awaited replay-gap recovery owned by RunStreamManager (P1 #2).
   * Fetches authoritative snapshot + history ONCE, rebuilds cursor, and instructs the manager
   * whether to reconnect, park, or close.
   */
  async function handleGapRecover(info: TerminalRunInfo, _event: AgentStreamEvent): Promise<GapRecoveryResult> {
    const key = `${info.sessionId}:${info.runId}`;
    const existing = gapRecoveryInFlightRef.current.get(key);
    if (existing) return existing;

    const promise = (async (): Promise<GapRecoveryResult> => {
      const p = paramsRef.current;
      const detailBeforeRecovery = p.detailsRef.current[info.sessionId];
      const previousEpoch = detailBeforeRecovery?.streamEpoch ?? null;
      const isRunOwned = (): boolean => {
        const detail = p.detailsRef.current[info.sessionId];
        return isGapRecoveryRunOwned(
          streamsRef.current[info.sessionId]?.runId ?? null,
          runSnapshotsRef.current[info.sessionId]?.runId ?? null,
          detail?.activeRunId ?? null,
          info.runId,
          detail?.suspendedRunId ?? null,
          detail?.latestRunId ?? null,
        );
      };
      const fetchSnapshot = async (): Promise<RunSnapshot> => validateRunSnapshotResponse(
        await api.getRun(info.sessionId, info.runId),
        info.runId,
      );
      const fetchHistory = (): Promise<boolean> => p.loadSession(
        info.sessionId,
        false,
        true,
        { skipActiveAdopt: true },
      );
      let snapshot = await runSequentialGapRecovery({ fetchSnapshot, fetchHistory });
      let currentDetail = p.detailsRef.current[info.sessionId];
      if (!isRunOwned()) {
        await retireAndAdoptReplacement(info.sessionId, info.runId, currentDetail);
        return { action: 'close' };
      }

      const existingSnapshot = runSnapshotsRef.current[info.sessionId];
      let expectedEpoch = previousEpoch;
      for (let attempt = 0; attempt < 2 && isGapRecoverySnapshotStale(
        snapshot,
        currentDetail,
        info.runId,
        expectedEpoch,
        existingSnapshot?.runId === info.runId ? existingSnapshot.revision : undefined,
        existingSnapshot?.runId === info.runId ? existingSnapshot.streamEpoch : null,
      ); attempt += 1) {
        if (!isRunOwned() || replacementRunIdForDetail(currentDetail, info.runId) !== null) {
          await retireAndAdoptReplacement(info.sessionId, info.runId, currentDetail);
          return { action: 'close' };
        }
        snapshot = await runSequentialGapRecovery({ fetchSnapshot, fetchHistory });
        currentDetail = p.detailsRef.current[info.sessionId];
        expectedEpoch = currentDetail?.streamEpoch ?? expectedEpoch;
        if (!isRunOwned() || replacementRunIdForDetail(currentDetail, info.runId) !== null) {
          await retireAndAdoptReplacement(info.sessionId, info.runId, currentDetail);
          return { action: 'close' };
        }
      }

      if (!isRunOwned() || replacementRunIdForDetail(currentDetail, info.runId) !== null) {
        await retireAndAdoptReplacement(info.sessionId, info.runId, currentDetail);
        return { action: 'close' };
      }

      const currentSnapshot = runSnapshotsRef.current[info.sessionId];
      const snapshotStillStale = isGapRecoverySnapshotStale(
        snapshot,
        currentDetail,
        info.runId,
        expectedEpoch,
        currentSnapshot?.runId === info.runId ? currentSnapshot.revision : undefined,
        currentSnapshot?.runId === info.runId ? currentSnapshot.streamEpoch : null,
      );
      if (snapshotStillStale) {
        const detailState = (currentDetail?.runState ?? '').trim().toUpperCase();
        if (currentDetail?.activeRunId === info.runId && isSubscribableRunState(detailState)) {
          const stream = streamsRef.current[info.sessionId];
          const targetEpoch = currentDetail.streamEpoch ?? stream?.streamEpoch ?? null;
          const cursor = pickNewerCursor(
            stream?.transportCursor ?? stream?.lastCursor ?? null,
            currentSnapshot?.runId === info.runId
              ? normalizeDualCursor(currentSnapshot.lastCursor, targetEpoch)
              : null,
            targetEpoch,
          );
          const parsed = parseDualCursor(cursor);
          return {
            action: 'reconnect',
            streamEpoch: currentDetail.streamEpoch ?? stream?.streamEpoch ?? null,
            afterCursor: cursor,
            afterSequence: parsed?.liveSeq ?? 0,
          };
        }
        throw new Error('运行状态在同步期间发生变化，请稍后重新同步');
      }

      const applied = applyRecoveredAuthoritativeSnapshot(info.sessionId, snapshot);
      clearParkedStreamMessages(info.sessionId, info.runId, true);
      const action = classifyRunAdoption(applied.state);
      if (action === 'finish_terminal') {
        await Promise.all([
          p.loadTree(info.sessionId, false, true),
          p.loadSessions(false, true),
          p.loadContextUsage(info.sessionId, true),
        ]);
        if (!isRunSuperseded(info.sessionId, info.runId)) {
          commitStreams((current) => retireStreamForRun(current, info.sessionId, info.runId));
        }
        return { action: 'close' };
      }
      if (action === 'park_suspended' || action === 'park_paused' || action === 'park_outcome_unknown') {
        return { action: 'park' };
      }
      const existingStreamForReconnect = streamsRef.current[info.sessionId];
      const recoveredEpoch = applied.streamEpoch ?? null;
      const recoveredCursor = pickNewerCursor(
        existingStreamForReconnect?.runId === info.runId
          ? (existingStreamForReconnect.transportCursor ?? existingStreamForReconnect.lastCursor)
          : null,
        normalizeDualCursor(applied.lastCursor, recoveredEpoch),
        recoveredEpoch,
      );
      const parsed = parseDualCursor(recoveredCursor);
      return {
        action: 'reconnect',
        streamEpoch: recoveredEpoch,
        afterCursor: recoveredCursor,
        afterSequence: parsed?.liveSeq ?? 0,
      };
    })();

    gapRecoveryInFlightRef.current.set(key, promise);
    try {
      return await promise;
    } finally {
      if (gapRecoveryInFlightRef.current.get(key) === promise) {
        gapRecoveryInFlightRef.current.delete(key);
      }
    }
  }

  /** Applies an SSE event only while that run still owns the session stream projection. */
  function applyStreamEvent(sessionId: string, runId: string, eventName: string, event: AgentStreamEvent): void {
    if (streamsRef.current[sessionId]?.runId !== runId) return;
    const p = paramsRef.current;
    let nextStream: StreamState | null = null;
    let messagesChanged = false;
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      const reduced = reduceStreamEvent(stream, eventName, event);
      if (reduced === stream) return current;
      if (reduced.messages !== stream.messages) messagesChanged = true;
      nextStream = reduced;
      return { ...current, [sessionId]: reduced };
    });
    if (messagesChanged) bumpContentRevision();

    commitRunSnapshots((current) => {
      const existing = current[sessionId];
      const detailState = p.detailsRef.current[sessionId]?.latestRunId === runId
        ? (p.detailsRef.current[sessionId]?.runState ?? undefined)
        : undefined;
      const base = existing && existing.runId === runId
        ? existing
        : createAcceptedRunSnapshot({
          sessionId,
          runId,
          state: detailState,
          streamEpoch: event.streamEpoch ?? null,
        });
      const reduced = reduceRunEvent(base, event, eventName);
      if (reduced === base && existing?.runId === runId) return current;
      return { ...current, [sessionId]: reduced };
    });

    const normalizedEvent = eventName.trim().toLowerCase();
    if (nextStream) {
      const reduced: StreamState = nextStream;
      if (normalizedEvent === 'suspension.opened' && event.deliveryMode !== 'REPLAY') {
        const count = reduced.suspension
          ? countOpenSuspensionItems(reduced.suspension)
          : countPendingApprovals(reduced.pendingApproval);
        p.setSessions((current) => current.map((session) =>
          session.sessionId === sessionId
            ? { ...session, pendingSuspensionCount: count, pendingApprovalCount: count }
            : session));
      } else if (
        (normalizedEvent === 'suspension.item_submitted'
          || normalizedEvent === 'suspension.item_resolved'
          || normalizedEvent === 'suspension.resolved')
        && event.deliveryMode !== 'REPLAY'
      ) {
        if (reduced.suspension) {
          const count = countOpenSuspensionItems(reduced.suspension);
          p.setSessions((current) => current.map((session) =>
            session.sessionId === sessionId
              ? { ...session, pendingSuspensionCount: count, pendingApprovalCount: count }
              : session));
        } else {
          void p.refreshSessionApprovalsRef.current(sessionId);
        }
      } else if (normalizedEvent === 'run.suspended' && event.deliveryMode !== 'REPLAY') {
        const suspendedState = event.state ?? 'SUSPENDED';
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: detail.activeRunId === runId ? null : detail.activeRunId,
              suspendedRunId: runId,
              runState: suspendedState,
            },
          };
        });
        p.setSessions((current) => current.map((session) => {
          if (session.sessionId !== sessionId) return session;
          return {
            ...session,
            activeRunId: session.activeRunId === runId ? null : session.activeRunId,
            suspendedRunId: runId,
            runState: suspendedState,
          };
        }));
      } else if (normalizedEvent === 'run.paused' && event.deliveryMode !== 'REPLAY') {
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: detail.activeRunId === runId ? null : detail.activeRunId,
              suspendedRunId: null,
              runState: 'PAUSED',
            },
          };
        });
        p.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? {
            ...session,
            activeRunId: session.activeRunId === runId ? null : session.activeRunId,
            suspendedRunId: null,
            runState: 'PAUSED',
          }
          : session));
      } else if (normalizedEvent === 'run.cancel_requested') {
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return { ...current, [sessionId]: { ...detail, activeRunId: runId, runState: 'CANCEL_REQUESTED' } };
        });
        p.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? { ...session, activeRunId: runId, runState: 'CANCEL_REQUESTED' }
          : session));
      } else if (normalizedEvent === 'run.resumed' && event.deliveryMode !== 'REPLAY') {
        const nextState = event.state ?? 'RUNNING';
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: runId,
              suspendedRunId: null,
              suspension: null,
              pendingApproval: null,
              runState: nextState,
            },
          };
        });
        p.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? {
            ...session,
            activeRunId: runId,
            suspendedRunId: null,
            pendingSuspensionCount: 0,
            pendingApprovalCount: 0,
            runState: nextState,
          }
          : session));
      } else if (
        normalizedEvent === 'run.completed'
        || normalizedEvent === 'run.failed'
        || normalizedEvent === 'run.cancelled'
      ) {
        const nextState = normalizedEvent === 'run.completed'
          ? 'COMPLETED'
          : normalizedEvent === 'run.cancelled'
            ? 'CANCELLED'
            : 'FAILED';
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: detail.activeRunId === runId ? null : detail.activeRunId,
              suspendedRunId: detail.suspendedRunId === runId ? null : detail.suspendedRunId,
              suspension: null,
              pendingApproval: null,
              runState: nextState,
            },
          };
        });
        p.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? {
            ...session,
            activeRunId: session.activeRunId === runId ? null : session.activeRunId,
            suspendedRunId: session.suspendedRunId === runId ? null : session.suspendedRunId,
            pendingSuspensionCount: 0,
            pendingApprovalCount: 0,
            runState: nextState,
          }
          : session));
      }
    }

    if (
      normalizedEvent === 'outcome.unknown'
      || normalizedEvent === 'outcome.resolved'
      || normalizedEvent === 'tool.outcome_unknown'
      || normalizedEvent === 'tool.outcome_resolved'
      || normalizedEvent === 'run.outcome_unknown'
    ) {
      void refreshRunSnapshot(sessionId, runId);
      void p.loadSession(sessionId, false, true);
    } else if (event.requiresSnapshotResync && normalizedEvent !== 'stream.gap') {
      void refreshRunSnapshot(sessionId, runId);
    }
    if (normalizedEvent === 'context.usage_updated') {
      const nextUsage = mergeContextUsagePayload(event, p.contextUsagesRef.current[sessionId]);
      p.applyContextUsageUpdate(sessionId, nextUsage);
    }
    if (
      normalizedEvent === 'context.compacted'
      || normalizedEvent === 'context.compaction_ended'
      || normalizedEvent === 'context.compaction_skipped'
      || normalizedEvent === 'context.compaction_failed'
      || normalizedEvent === 'context.compaction_cancelled'
    ) {
      const rawStatus = typeof event.outcome === 'string' && event.outcome.trim()
        ? event.outcome.trim().toUpperCase()
        : normalizedEvent === 'context.compaction_skipped'
          ? 'SKIPPED'
          : normalizedEvent === 'context.compaction_failed'
            ? 'FAILED'
            : normalizedEvent === 'context.compaction_cancelled'
              ? 'CANCELLED'
              : 'APPLIED';
      const reason = typeof event.reason === 'string' && event.reason.trim() ? event.reason.trim() : '';
      if (rawStatus === 'APPLIED') {
        const before = Number(event.tokensBefore ?? 0);
        const after = Number(event.tokensAfter ?? 0);
        const savedPct = compactionSavedPercent(before, after);
        const delta = before > 0 ? `${formatTokensCompact(before)} → ${formatTokensCompact(after)} tokens` : '';
        const pct = savedPct > 0 ? `（节省 ${savedPct}%）` : '';
        p.pushToast({
          variant: 'success',
          title: '上下文已自动压缩',
          description: delta ? `${delta}${pct}` : '已保留关键上下文与近期对话',
        });
        void p.loadContextUsage(sessionId, true);
        void p.loadTree(sessionId, false, true);
      } else if (rawStatus === 'SKIPPED') {
        p.pushToast({
          variant: 'info',
          title: '已跳过上下文压缩',
          description: reason || '当前上下文无需压缩，将继续沿用现有历史',
        });
      } else if (rawStatus === 'CANCELLED') {
        p.pushToast({
          variant: 'info',
          title: '上下文压缩已取消',
          description: reason || '本次压缩在完成前已取消，将沿用当前历史继续执行',
        });
      } else if (rawStatus === 'FAILED') {
        p.pushToast({
          variant: 'error',
          title: '上下文压缩失败',
          description: reason || '摘要生成失败，将沿用当前历史继续执行',
        });
      }
    }
    if (
      normalizedEvent === 'child.started'
      || normalizedEvent === 'child.completed'
      || normalizedEvent === 'child.failed'
      || normalizedEvent === 'child.cancelled'
      || normalizedEvent === 'sub_run.ended'
    ) {
      void p.loadSession(sessionId, false, true);
    }
    if (normalizedEvent === 'message.delta' && event.deltaType === 'error') {
      p.pushToast({
        variant: 'error',
        title: '模型响应中断',
        description: event.error ?? event.errorMessage ?? event.text ?? '请查看运行状态后重试',
      });
    }
    // Note: `stream.gap` recovery is exclusively owned by RunStreamManager.onGapRecover (P1 #2).
  }

  async function handleRunSuspended(sessionId: string, runId: string): Promise<void> {
    const p = paramsRef.current;
    if (isRunSuperseded(sessionId, runId)) return;
    p.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextActive = detail.activeRunId === runId ? null : detail.activeRunId;
      if (detail.suspendedRunId === runId && detail.activeRunId === nextActive && detail.runState === 'SUSPENDED') return current;
      return {
        ...current,
        [sessionId]: { ...detail, activeRunId: nextActive, suspendedRunId: runId, runState: 'SUSPENDED' },
      };
    });
    p.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextActive = session.activeRunId === runId ? null : session.activeRunId;
      if (session.suspendedRunId === runId && session.activeRunId === nextActive && session.runState === 'SUSPENDED') return session;
      return { ...session, activeRunId: nextActive, suspendedRunId: runId, runState: 'SUSPENDED' };
    }));
    await Promise.all([
      refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
      refreshSessionSnapshot(sessionId),
    ]);
    if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
    clearParkedStreamMessages(sessionId, runId);
    const snap = runSnapshotsRef.current[sessionId];
    if (snap?.suspension && countOpenSuspensionItems(snap.suspension) > 0) {
      p.pushToast({ variant: 'info', title: '等待你的处理', description: '运行已暂停，请在消息流的待办卡片中处理' });
    }
  }

  async function handleRunPaused(sessionId: string, runId: string): Promise<void> {
    const p = paramsRef.current;
    if (isRunSuperseded(sessionId, runId)) return;
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      return {
        ...current,
        [sessionId]: {
          ...stream,
          connection: 'closed',
          suspended: true,
          transportExhausted: false,
          error: null,
        },
      };
    });
    p.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextActive = detail.activeRunId === runId ? null : detail.activeRunId;
      return {
        ...current,
        [sessionId]: { ...detail, activeRunId: nextActive, suspendedRunId: null, runState: 'PAUSED' },
      };
    });
    p.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextActive = session.activeRunId === runId ? null : session.activeRunId;
      return { ...session, activeRunId: nextActive, suspendedRunId: null, runState: 'PAUSED' };
    }));
    await Promise.all([
      refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
      refreshSessionSnapshot(sessionId),
    ]);
    if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
    clearParkedStreamMessages(sessionId, runId);
  }

  async function handleRunOutcomeUnknown(sessionId: string, runId: string): Promise<void> {
    const p = paramsRef.current;
    if (isRunSuperseded(sessionId, runId)) return;
    p.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextActive = detail.activeRunId === runId ? null : detail.activeRunId;
      return {
        ...current,
        [sessionId]: { ...detail, activeRunId: nextActive, suspendedRunId: runId, runState: 'OUTCOME_UNKNOWN' },
      };
    });
    p.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextActive = session.activeRunId === runId ? null : session.activeRunId;
      return { ...session, activeRunId: nextActive, suspendedRunId: runId, runState: 'OUTCOME_UNKNOWN' };
    }));
    const [firstSnapshot] = await Promise.all([
      refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
      p.loadSession(sessionId, false, true),
    ]);
    if (p.mountedRef.current && !isRunSuperseded(sessionId, runId)) clearParkedStreamMessages(sessionId, runId);
    let snapshot = firstSnapshot;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
      const stateUpper = (snapshot?.state ?? '').trim().toUpperCase();
      if (!snapshot || stateUpper !== 'RUNNING') break;
      await new Promise<void>((resolve) => { window.setTimeout(resolve, 250); });
      if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
      const [retried] = await Promise.all([
        refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
        p.loadSession(sessionId, false, true),
      ]);
      if (p.mountedRef.current && !isRunSuperseded(sessionId, runId)) clearParkedStreamMessages(sessionId, runId);
      snapshot = retried;
    }
  }

  async function completeRun(info: TerminalRunInfo, eventName: string, event: AgentStreamEvent): Promise<void> {
    const p = paramsRef.current;
    const { sessionId, runId, abortRequested } = info;
    const requestedContract = runContractsRef.current[runId];
    delete runContractsRef.current[runId];
    p.setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    p.setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    const loaded = await p.loadSession(sessionId, false, true);
    if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
    const snapshotTargetRunId = p.detailsRef.current[sessionId]?.activeRunId
      ?? p.detailsRef.current[sessionId]?.suspendedRunId
      ?? p.detailsRef.current[sessionId]?.latestRunId
      ?? runId;
    const isCompletedEvent = eventName === 'run.completed';
    const isFailedEvent = eventName === 'run.failed';
    if (isFailedEvent) {
      setTerminalFailure(sessionId, {
        runId,
        errorCode: event.errorCode ?? null,
        errorMessage: event.errorMessage ?? event.error ?? event.text ?? '运行失败，请查看详情后重试',
        at: event.timestamp ?? new Date().toISOString(),
      });
    }
    if (loaded && requestedContract && isCompletedEvent && p.mountedRef.current) {
      const detail = p.detailsRef.current[sessionId];
      const alreadyProjected = detail?.messages.some((m) => m.structuredOutput?.runId === runId) ?? false;
      if (!alreadyProjected) {
        try {
          const output = await api.getRunOutput(sessionId, runId);
          if (p.mountedRef.current && !isRunSuperseded(sessionId, runId) && output) {
            p.setDetails((current) => {
              const currentDetail = current[sessionId];
              if (!currentDetail) return current;
              if (currentDetail.messages.some((message) => message.structuredOutput?.runId === runId)) return current;
              const finalEntryId = output.finalEntryId;
              if (!finalEntryId) return current;
              const targetIndex = currentDetail.messages.findIndex((m) => m.entryId === finalEntryId);
              if (targetIndex < 0) return current;
              const messages = [...currentDetail.messages];
              messages[targetIndex] = { ...messages[targetIndex], structuredOutput: output };
              return { ...current, [sessionId]: { ...currentDetail, messages } };
            });
          }
        } catch {
          // SessionDetail.messages remains the authoritative structured output projection.
        }
      }
    }
    await Promise.all([
      p.loadTree(sessionId, false, true),
      p.loadSessions(false, true),
      p.loadContextUsage(sessionId, true),
      p.refreshSessionApprovalsRef.current(sessionId),
      refreshRunSnapshot(sessionId, snapshotTargetRunId),
    ]);
    if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
    p.setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    p.setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      if (loaded) return retireStreamForRun(current, sessionId, runId);
      return { ...current, [sessionId]: { ...stream, terminal: true, transportExhausted: false, connection: 'error' } };
    });
    bumpContentRevision();
    if (isCompletedEvent) {
      p.pushToast({ variant: 'success', title: '回复完成', description: '本次运行已保存到会话' });
    } else if (abortRequested || event.state?.toUpperCase().includes('ABORT') || event.state?.toUpperCase().includes('CANCEL')) {
      p.pushToast({ variant: 'info', title: '已停止当前运行', description: '输入区已恢复，可以继续发送或从历史节点分叉' });
    } else {
      p.pushToast({ variant: 'error', title: '运行失败', description: event.error ?? event.errorMessage ?? event.text ?? '请查看会话中的错误详情' });
    }
  }

  /**
   * Transport exhaustion handler (P1 #3): keeps `activeRunId`, cursor, and controls intact
   * while the backend run may still be active. Only closes the run if the server confirms a
   * business terminal state.
   */
  async function handleUnrecoverable(info: TerminalRunInfo, error: unknown): Promise<void> {
    const p = paramsRef.current;
    const { sessionId, runId } = info;
    const msg = errorMessage(error);
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      return {
        ...current,
        [sessionId]: {
          ...stream,
          connection: 'error',
          transportExhausted: true,
          error: msg,
        },
      };
    });
    p.pushToast({
      variant: 'error',
      title: '事件流连接已中断',
      description: `${msg}；运行可能仍在后台继续，可点击“重新同步”恢复`,
    });
    // Probe authoritative run state without advancing cursors while history remains unsynced.
    let snapshot: RunSnapshot | null = null;
    try {
      const raw = await api.getRun(sessionId, runId);
      snapshot = validateRunSnapshotResponse(raw, runId);
    } catch {
      snapshot = null;
    }
    if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;
    if (snapshot && !isSnapshotStaleAgainstDetail(snapshot, p.detailsRef.current[sessionId], runId)) {
      const action = classifyRunAdoption(snapshot.state);
      if (action === 'finish_terminal' || action === 'park_suspended' || action === 'park_paused' || action === 'park_outcome_unknown') {
        await adoptRun(sessionId, { runId, snapshot, hydrateSnapshot: false, silent: true });
        return;
      }
    }
    // Backend is still running or unreachable: keep active run ID, cursor, and controls controllable.
    await Promise.allSettled([
      p.loadSession(sessionId, false, true),
      p.loadSessions(false, true),
    ]);
  }

  /** One-click manual resync commits a cursor only after both snapshot and history reads succeed. */
  async function manualResync(): Promise<void> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return;
    const detailBefore = p.detailsRef.current[sessionId];
    const runsBefore = currentRunIdsForSession(sessionId);
    const runId = runsBefore.active
      ?? runsBefore.suspended
      ?? detailBefore?.activeRunId
      ?? detailBefore?.suspendedRunId
      ?? detailBefore?.latestRunId
      ?? runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!runId) return;

    try {
      let expectedEpoch = detailBefore?.streamEpoch ?? null;
      const fetchSnapshot = async (): Promise<RunSnapshot> => validateRunSnapshotResponse(
        await api.getRun(sessionId, runId!),
        runId!,
      );
      const fetchHistory = (): Promise<boolean> => p.loadSession(
        sessionId,
        false,
        true,
        { skipActiveAdopt: true },
      );
      let snapshot = await runSequentialGapRecovery({ fetchSnapshot, fetchHistory });
      let detail = p.detailsRef.current[sessionId];
      if (replacementRunIdForDetail(detail, runId)) {
        await retireAndAdoptReplacement(sessionId, runId, detail);
        return;
      }


      for (let attempt = 0; attempt < 2; attempt += 1) {
        const existing = runSnapshotsRef.current[sessionId];
        const stale = isGapRecoverySnapshotStale(
          snapshot,
          detail,
          runId,
          expectedEpoch,
          existing?.runId === runId ? existing.revision : undefined,
          existing?.runId === runId ? existing.streamEpoch : null,
        );
        if (!stale) break;
        snapshot = await runSequentialGapRecovery({ fetchSnapshot, fetchHistory });
        detail = p.detailsRef.current[sessionId];
        if (replacementRunIdForDetail(detail, runId)) {
          await retireAndAdoptReplacement(sessionId, runId, detail);
          return;
        }
        expectedEpoch = detail?.streamEpoch ?? expectedEpoch;
      }
      if (replacementRunIdForDetail(detail, runId)) {
        await retireAndAdoptReplacement(sessionId, runId, detail);
        return;
      }
      const existing = runSnapshotsRef.current[sessionId];
      if (isGapRecoverySnapshotStale(
        snapshot,
        detail,
        runId,
        expectedEpoch,
        existing?.runId === runId ? existing.revision : undefined,
        existing?.runId === runId ? existing.streamEpoch : null,
      )) {
        throw new Error('运行快照仍与会话历史冲突');
      }

      const applied = applyRecoveredAuthoritativeSnapshot(sessionId, snapshot);
      if (applied.runId !== runId) throw new Error('运行快照已被更新状态取代');
      clearParkedStreamMessages(sessionId, runId, true);
      const mergedState = (applied.state ?? '').trim().toUpperCase();
      const appliedAction = classifyRunAdoption(mergedState);
      if (
        (appliedAction === 'subscribe' || appliedAction === 'subscribe_cancel_pending')
        && (mergedState === 'RUNNING' || mergedState === 'CANCEL_REQUESTED' || !hasOpenBlockingSuspension(applied.suspension))
      ) {
        markRunResumed(sessionId, applied.runId, mergedState, applied.streamEpoch ?? null);
      }
      if (appliedAction === 'park_suspended' || appliedAction === 'park_paused' || appliedAction === 'park_outcome_unknown') {
        const streamToPark = streamsRef.current[sessionId];
        if (streamToPark && !streamToPark.terminal && streamToPark.runId !== applied.runId) {
          managerRef.current?.stopRun(sessionId, streamToPark.runId);
        }
        managerRef.current?.parkRun(sessionId, applied.runId);
        commitStreams((current) => {
          const stream = current[sessionId];
          if (!stream || stream.terminal) return current;
          if (stream.runId !== applied.runId) {
            return retireStreamForRun(current, sessionId, stream.runId);
          }
          return {
            ...current,
            [sessionId]: {
              ...stream,
              suspended: true,
              connection: 'closed',
              transportExhausted: false,
              streamGap: false,
              suspension: applied.suspension ?? null,
              unknownOutcomes: applied.unknownOutcomes,
            },
          };
        });
      }
      await Promise.allSettled([
        p.loadTree(sessionId, false, true),
        p.loadSessions(false, true),
        p.loadContextUsage(sessionId, true),
        p.refreshSessionApprovalsRef.current(sessionId),
      ]);
      if (!p.mountedRef.current || isRunSuperseded(sessionId, runId)) return;

      if (appliedAction === 'finish_terminal') {
        commitStreams((current) => retireStreamForRun(current, sessionId, runId));
      }
    } catch (error) {
      p.pushToast({
        variant: 'error',
        title: '重新同步失败',
        description: `${errorMessage(error)}；当前事件游标和连接状态已保留，请稍后重试`,
      });
    }
  }

  function handleDeletedSession(sessionId: string): void {
    managerRef.current?.abortSession(sessionId);
    clearSessionStream(sessionId);
    setTerminalFailure(sessionId, null);
    runSnapshotGuardRef.current.invalidate(sessionId);
    commitRunSnapshots((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  // Reconcile parked or transport-exhausted runs whenever the browser tab regains visibility (P2 #21).
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== 'visible') return;
      const sessionId = paramsRef.current.selectedSessionIdRef.current;
      if (!sessionId) return;
      const stream = streamsRef.current[sessionId];
      const runs = currentRunIdsForSession(sessionId);
      if (stream?.transportExhausted) {
        void manualResync();
      } else if (runs.suspended) {
        void Promise.all([
          refreshRunSnapshot(sessionId, runs.suspended ?? runs.active ?? undefined, { syncStreamState: true }),
          refreshSessionSnapshot(sessionId),
        ]);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => { document.removeEventListener('visibilitychange', onVisibilityChange); };
  }, []);

  useEffect(() => () => {
    managerRef.current?.abortAll();
    runContractsRef.current = {};
  }, []);

  return {
    streams,
    streamsRef,
    runSnapshots,
    runSnapshotsRef,
    terminalFailures,
    streamContentRevision,
    bumpContentRevision,
    commitStreams,
    commitRunSnapshots,
    clearSessionStream,
    clearParkedStreamMessages,
    currentRunIdsForSession,
    blockingRunForSession,
    getRunManager,
    isTransportExhausted,
    ensureStream,
    markRunResumed,
    adoptRun,
    applyAuthoritativeSnapshot,
    refreshRunSnapshot,
    refreshSessionSnapshot,
    manualResync,
    handleDeletedSession,
    dismissTerminalFailure,
    runSnapshotGuardRef,
  };
}
