/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { api, errorMessage } from '../lib/api';
import { compactionSavedPercent, formatTokensCompact, mergeContextUsagePayload } from '../lib/contextBudget';
import { normalizeDualCursor, parseDualCursor } from '../lib/dualCursor.ts';
import { resolveOptimisticEligibleParentRunId } from '../lib/eligibleParentRun.ts';
import { isSubscribableRunState } from '../lib/runInteractionState.ts';
import { emptyStream, reduceStreamEvent } from '../lib/stream';
import { countOpenSuspensionItems } from '../lib/wireNormalizers.ts';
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
  shouldApplyAuthoritativeSnapshot,
} from './snapshotReconciliation.ts';
import {
  isGapRecoveryRunOwned,
  mergeSubscribableStream,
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
  loadSession: (sessionId: string, notify?: boolean, background?: boolean) => Promise<boolean>;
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
      if (!stream || stream.runId !== runId || stream.messages.length === 0) return current;
      const snapState = (runSnapshotsRef.current[sessionId]?.state ?? '').trim().toUpperCase();
      const parked = stream.suspended || snapState === 'SUSPENDED' || snapState === 'OUTCOME_UNKNOWN';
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
    if (knownSnapshot?.runId === runId && !isSubscribableRunState(knownSnapshot.state)) return;
    const knownDetail = paramsRef.current.detailsRef.current[sessionId];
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
      getRunManager().ensure(sessionId, runId, {
        streamEpoch: options?.streamEpoch ?? existing.streamEpoch ?? null,
        afterCursor: options?.afterCursor ?? existing.transportCursor ?? null,
        allowResume,
      });
      return;
    }
    if (existing && !existing.terminal && existing.runId !== runId && !existing.suspended) return;
    const base = existing?.runId === runId ? existing : emptyStream(sessionId, runId);
    const next: StreamState = {
      ...base,
      connection: 'connecting',
      terminal: false,
      transportExhausted: false,
      suspended: false,
      error: null,
      ...(options?.streamEpoch ? { streamEpoch: options.streamEpoch } : {}),
      ...(options?.afterCursor ? { transportCursor: options.afterCursor } : {}),
    };
    commitStreams((current) => ({ ...current, [sessionId]: next }));
    getRunManager().ensure(sessionId, runId, {
      streamEpoch: options?.streamEpoch ?? null,
      afterCursor: options?.afterCursor ?? next.transportCursor ?? null,
      allowResume,
    });
  }

  /** Marks a resumed run active and reconnects SSE on the same runId, preserving epoch rules. */
  function markRunResumed(sessionId: string, runId: string, state: string, streamEpoch?: string | null): void {
    const existing = streamsRef.current[sessionId];
    const base = existing && existing.runId === runId ? existing : emptyStream(sessionId, runId);
    commitStreams((current) => ({
      ...current,
      [sessionId]: {
        ...base,
        connection: 'connecting',
        terminal: false,
        transportExhausted: false,
        suspended: false,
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
            eligibleParentRunId: resolveOptimisticEligibleParentRunId(
              detail.eligibleParentRunId,
              runId,
              state,
            ),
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
      lastCursor: normalizedCursor,
      unknownOutcomes: Array.isArray(snapshot.unknownOutcomes) ? snapshot.unknownOutcomes : [],
      loopGuardNotices: Array.isArray(snapshot.loopGuardNotices) ? snapshot.loopGuardNotices : [],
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
      const nextConnection: ConnectionState = isTerminalState || isOutcomeUnknown || isSuspended
        ? 'closed'
        : isRunningState && options?.syncStreamState
          ? 'connecting'
          : stream.connection;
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
          // Keep projected `lastCursor` intact unless history was rebuilt; always advance `transportCursor`.
          ...(nextTransportCursor ? { transportCursor: nextTransportCursor } : {}),
          ...(options?.rebuildCursor && normalizedCursor ? { lastCursor: normalizedCursor } : {}),
          ...(normalizedSnapshot.streamEpoch ? { streamEpoch: normalizedSnapshot.streamEpoch } : {}),
          budget: normalizedSnapshot.budget ?? null,
          suspension: isTerminalState ? null : (normalizedSnapshot.suspension ?? null),
          unknownOutcomes: normalizedSnapshot.unknownOutcomes,
          loopGuardNotices: normalizedSnapshot.loopGuardNotices,
          phase: normalizedSnapshot.phase ?? stream.phase ?? null,
          activeTurn: normalizedSnapshot.activeTurn ?? stream.activeTurn ?? 0,
          revision: normalizedSnapshot.revision ?? stream.revision ?? 0,
          ...(options?.syncStreamState ? {
            terminal: isTerminalState,
            transportExhausted: isTerminalState || isOutcomeUnknown || isSuspended ? false : stream.transportExhausted,
            suspended: isOutcomeUnknown || isSuspended,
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
      } else if (isOutcomeUnknown || isSuspended) {
        getRunManager().parkRun(sessionId, normalizedSnapshot.runId);
      } else if (isRunningState && normalizedSnapshot.unknownOutcomes.length === 0 && !hasOpenBlockingSuspension(normalizedSnapshot.suspension)) {
        markRunResumed(sessionId, normalizedSnapshot.runId, normalizedSnapshot.state, normalizedSnapshot.streamEpoch ?? null);
      }
    }

    return normalizedSnapshot;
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
    const seq = runSnapshotGuardRef.current.begin(sessionId);
    try {
      const snapshot = await api.getRun(sessionId, runId);
      if (!p.mountedRef.current || !snapshot) return null;
      if (runSnapshotGuardRef.current.isStale(sessionId, seq)) return null;
      const currentTarget = p.detailsRef.current[sessionId]?.activeRunId
        ?? p.detailsRef.current[sessionId]?.suspendedRunId
        ?? p.detailsRef.current[sessionId]?.latestRunId
        ?? null;
      if (currentTarget && runIdParam && currentTarget !== runId && runSnapshotsRef.current[sessionId]?.runId === currentTarget) {
        return null;
      }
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
    if (target.contractId) runContractsRef.current[target.runId] = target.contractId;

    let snapshot = target.snapshot ?? null;
    const initialAction = classifyRunAdoption(snapshot?.state ?? target.state);
    const shouldHydrate = Boolean(
      !snapshot && (
        target.hydrateSnapshot
        || initialAction === 'park_suspended'
        || initialAction === 'park_outcome_unknown'
        || initialAction === 'finish_terminal'
      ),
    );

    if (shouldHydrate) {
      try {
        snapshot = await api.getRun(sessionId, target.runId);
      } catch {
        // Fall back to target metadata when transient snapshot fetch fails.
      }
      if (!p.mountedRef.current) return snapshot;
    }

    const incomingState = (snapshot?.state ?? target.state ?? 'ACCEPTED').trim().toUpperCase();
    const incomingAction = classifyRunAdoption(incomingState);

    const existingSnapshot = runSnapshotsRef.current[sessionId];
    const snapshotDecision = shouldAdoptIncomingSnapshot(
      existingSnapshot,
      snapshot,
      target.runId,
      incomingAction,
      target.allowResume,
    );
    if (snapshotDecision.ignoreStale && existingSnapshot) {
      return existingSnapshot;
    }

    const incomingEpoch = snapshot?.streamEpoch ?? target.streamEpoch ?? null;
    const incomingCursor = normalizeDualCursor(snapshot?.lastCursor ?? target.cursor, incomingEpoch);
    const existingEpoch = existingSnapshot?.streamEpoch?.trim() || null;
    const sameEpochOrUnknown = !existingEpoch || !incomingEpoch || existingEpoch === incomingEpoch;
    const authoritativeSnapshot = snapshot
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

    const effectiveState = (authoritativeSnapshot.state ?? 'ACCEPTED').trim().toUpperCase();
    const action = classifyRunAdoption(effectiveState);
    const effectiveEpoch = authoritativeSnapshot.streamEpoch ?? target.streamEpoch ?? null;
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
      if (loaded) clearSessionStream(sessionId);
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
      if (p.mountedRef.current && outcomesResult.status === 'fulfilled' && Array.isArray(outcomesResult.value)) {
        commitRunSnapshots((current) => {
          const existing = current[sessionId];
          if (!existing || existing.runId !== target.runId) return current;
          return { ...current, [sessionId]: { ...existing, unknownOutcomes: outcomesResult.value } };
        });
      }
      clearParkedStreamMessages(sessionId, target.runId);
      await p.loadSessions(false, true);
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
            eligibleParentRunId: resolveOptimisticEligibleParentRunId(
              detail.eligibleParentRunId,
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
          eligibleParentRunId: resolveOptimisticEligibleParentRunId(
            detail.eligibleParentRunId,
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
        afterCursor: effectiveCursor,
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
      const snapshot = await runSequentialGapRecovery({
        fetchSnapshot: () => api.getRun(info.sessionId, info.runId),
        fetchHistory: () => p.loadSession(info.sessionId, false, true),
      });
      if (!isRunOwned()) {
        // Retire only Run A's stale React state so StudioProvider immediately exposes Run B
        // (and hydrate Run B's detail state when it is now parked/active) without touching B's stream.
        commitStreams((current) => retireStreamForRun(current, info.sessionId, info.runId));
        commitRunSnapshots((current) => retireRunSnapshotForRun(current, info.sessionId, info.runId));
        const currentDetail = p.detailsRef.current[info.sessionId];
        if (currentDetail && (
          (currentDetail.activeRunId && currentDetail.activeRunId !== info.runId)
          || (currentDetail.suspendedRunId && currentDetail.suspendedRunId !== info.runId)
        )) {
          reconcileStreamWithDetail(info.sessionId, currentDetail);
        }
        return { action: 'close' };
      }
      const applied = applyAuthoritativeSnapshot(info.sessionId, snapshot, {
        syncStreamState: true,
        force: true,
        rebuildCursor: true,
      });
      clearParkedStreamMessages(info.sessionId, info.runId, true);
      const action = classifyRunAdoption(applied.state);
      if (action === 'finish_terminal') {
        await Promise.all([
          p.loadTree(info.sessionId, false, true),
          p.loadSessions(false, true),
          p.loadContextUsage(info.sessionId, true),
        ]);
        if (isRunOwned()) {
          commitStreams((current) => retireStreamForRun(current, info.sessionId, info.runId));
        }
        return { action: 'close' };
      }
      if (action === 'park_suspended' || action === 'park_outcome_unknown') {
        return { action: 'park' };
      }
      const recoveredCursor = normalizeDualCursor(applied.lastCursor, applied.streamEpoch);
      const parsed = parseDualCursor(recoveredCursor);
      return {
        action: 'reconnect',
        streamEpoch: applied.streamEpoch ?? null,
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

  function applyStreamEvent(sessionId: string, runId: string, eventName: string, event: AgentStreamEvent): void {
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
      const base = existing && existing.runId === runId
        ? existing
        : createAcceptedRunSnapshot({ sessionId, runId, streamEpoch: event.streamEpoch ?? null });
      const reduced = reduceRunEvent(base, event, eventName);
      if (reduced === base && existing?.runId === runId) return current;
      return { ...current, [sessionId]: reduced };
    });

    const normalizedEvent = eventName.trim().toLowerCase();
    if (nextStream) {
      const reduced: StreamState = nextStream;
      if (normalizedEvent === 'suspension.opened') {
        const count = reduced.suspension
          ? countOpenSuspensionItems(reduced.suspension)
          : countPendingApprovals(reduced.pendingApproval);
        p.setSessions((current) => current.map((session) =>
          session.sessionId === sessionId
            ? { ...session, pendingSuspensionCount: count, pendingApprovalCount: count }
            : session));
      } else if (
        normalizedEvent === 'suspension.item_submitted'
        || normalizedEvent === 'suspension.item_resolved'
        || normalizedEvent === 'suspension.resolved'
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
      } else if (normalizedEvent === 'run.cancel_requested') {
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return { ...current, [sessionId]: { ...detail, activeRunId: runId, runState: 'CANCEL_REQUESTED' } };
        });
        p.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? { ...session, activeRunId: runId, runState: 'CANCEL_REQUESTED' }
          : session));
      } else if (normalizedEvent === 'run.resumed') {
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
    } else if (event.requiresSnapshotResync) {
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
    if (!p.mountedRef.current) return;
    clearParkedStreamMessages(sessionId, runId);
    const snap = runSnapshotsRef.current[sessionId];
    if (snap?.suspension && countOpenSuspensionItems(snap.suspension) > 0) {
      p.pushToast({ variant: 'info', title: '等待你的处理', description: '运行已暂停，请在消息流的待办卡片中处理' });
    }
  }

  async function handleRunOutcomeUnknown(sessionId: string, runId: string): Promise<void> {
    const p = paramsRef.current;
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
    if (p.mountedRef.current) clearParkedStreamMessages(sessionId, runId);
    let snapshot = firstSnapshot;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!p.mountedRef.current) return;
      const stateUpper = (snapshot?.state ?? '').trim().toUpperCase();
      if (!snapshot || stateUpper !== 'RUNNING') break;
      await new Promise<void>((resolve) => { window.setTimeout(resolve, 250); });
      if (!p.mountedRef.current) return;
      const [retried] = await Promise.all([
        refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
        p.loadSession(sessionId, false, true),
      ]);
      if (p.mountedRef.current) clearParkedStreamMessages(sessionId, runId);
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
          if (p.mountedRef.current && output) {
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
    if (!p.mountedRef.current) return;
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
      if (loaded) {
        const next = { ...current };
        delete next[sessionId];
        return next;
      }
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
    // Probe authoritative run state without assuming business completion.
    const snapshot = await refreshRunSnapshot(sessionId, runId, { syncStreamState: false });
    if (!p.mountedRef.current) return;
    if (snapshot) {
      const action = classifyRunAdoption(snapshot.state);
      if (action === 'finish_terminal' || action === 'park_suspended' || action === 'park_outcome_unknown') {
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

  /** One-click manual resync triggered from the reconnect or transport-exhausted banner. */
  async function manualResync(): Promise<void> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return;
    await Promise.all([
      refreshSessionSnapshot(sessionId),
      refreshRunSnapshot(sessionId, undefined, { force: true, rebuildCursor: true }),
    ]);
    const runs = currentRunIdsForSession(sessionId);
    const snap = runSnapshotsRef.current[sessionId];
    const activeRunId = runs.active;
    const activeState = snap?.runId === activeRunId
      ? snap.state
      : (p.detailsRef.current[sessionId]?.runState ?? p.sessionsRef.current.find((s) => s.sessionId === sessionId)?.runState);
    if (activeRunId && !runs.suspended && isSubscribableRunState(activeState)) {
      commitStreams((current) => {
        const stream = current[sessionId];
        if (!stream || stream.runId !== activeRunId) return current;
        return {
          ...current,
          [sessionId]: { ...stream, streamGap: false, transportExhausted: false, error: null, connection: 'connecting' },
        };
      });
      getRunManager().resume(
        sessionId,
        activeRunId,
        snap?.streamEpoch ?? streamsRef.current[sessionId]?.streamEpoch ?? null,
        normalizeDualCursor(snap?.lastCursor, snap?.streamEpoch)
          ?? streamsRef.current[sessionId]?.transportCursor
          ?? streamsRef.current[sessionId]?.lastCursor
          ?? null,
      );
    } else if (snap && activeRunId) {
      await adoptRun(sessionId, { runId: activeRunId, snapshot: snap, hydrateSnapshot: false, silent: true });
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
      if (runs.suspended || stream?.transportExhausted) {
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
