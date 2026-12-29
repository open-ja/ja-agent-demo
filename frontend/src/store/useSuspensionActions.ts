/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { ApiError, api, errorMessage } from '../lib/api';
import { APPROVAL_EXPIRED_MESSAGE } from '../lib/errorCodes.ts';
import { DecisionOperationKeyCache, resolveEffectiveBatchRevision } from '../lib/suspensionDecision.ts';
import { countOpenSuspensionItems, validateRunSnapshotResponse } from '../lib/wireNormalizers.ts';
import type {
  OutcomeDispositionRequest,
  RunSnapshot,
  SessionDetail,
  SuspensionBatch,
  SuspensionSubmitRequest,
} from '../types';
import { BatchDecisionLocks } from './batchDecisionLock.ts';
import { SessionGenerationGuard } from './catalogGuards.ts';
import { isTerminalRunState } from './snapshotReconciliation.ts';
import {
  bumpSuspensionBatchRevision,
  pickLatestSuspensionBatch,
  suspensionBatchKey,
} from './lifecycleTransitions.ts';

export interface SuspensionActionOutcome {
  ok: boolean;
  conflict?: boolean;
  expired?: boolean;
  message?: string;
}

interface UseSuspensionActionsParams {
  mountedRef: MutableRefObject<boolean>;
  selectedSessionId: string | null;
  selectedSessionIdRef: MutableRefObject<string | null>;
  suspendedRunId: string | null;
  suspension: SuspensionBatch | null;
  interactionKind: string;
  detailsRef: MutableRefObject<Record<string, SessionDetail>>;
  setDetails: (updater: (current: Record<string, SessionDetail>) => Record<string, SessionDetail>) => void;
  runSnapshotsRef: MutableRefObject<Record<string, RunSnapshot>>;
  getCurrentRunIds: (sessionId: string) => { active: string | null; suspended: string | null; paused?: string | null };
  commitRunSnapshots: (updater: (current: Record<string, RunSnapshot>) => Record<string, RunSnapshot>) => void;
  applyAuthoritativeSnapshot: (
    sessionId: string,
    snapshot: RunSnapshot,
    options?: { syncStreamState?: boolean; force?: boolean; rebuildCursor?: boolean },
  ) => RunSnapshot;
  clearParkedStreamMessages: (sessionId: string, runId: string, force?: boolean) => void;
  markRunResumed: (sessionId: string, runId: string, state: string, streamEpoch?: string | null) => boolean | void;
  refreshRunSnapshot: (
    sessionId?: string,
    runId?: string,
    options?: { syncStreamState?: boolean; force?: boolean },
  ) => Promise<RunSnapshot | null>;
  refreshSessionSnapshot: (sessionId: string) => Promise<void>;
  loadSession: (sessionId: string, notify?: boolean, background?: boolean) => Promise<boolean>;
  loadTree: (sessionId: string, notify?: boolean, background?: boolean) => Promise<boolean>;
  loadSessions: (notify?: boolean, background?: boolean) => Promise<unknown>;
  runSnapshotGuardRef: MutableRefObject<SessionGenerationGuard>;
  pushToast: (toast: { variant: 'success' | 'info' | 'error'; title: string; description?: string }) => void;
  notifyError: (error: unknown) => void;
}

function hasExpiredOpenItem(batch: SuspensionBatch | null): boolean {
  if (!batch?.items?.length) return false;
  const serverNow = Date.parse(batch.serverTime || '');
  const now = Number.isFinite(serverNow) ? serverNow : Date.now();
  return batch.items.some((item) => {
    const state = (item.state ?? '').trim().toUpperCase();
    if (state !== 'PENDING' && state !== 'WAITING' && state !== 'OPEN') return false;
    if (!item.expiresAt) return false;
    const expiresAt = Date.parse(item.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt <= now;
  });
}

/**
 * Decides whether bounded reconciliation polling should run for a parked session.
 * Cooperatively `paused` runs MUST NEVER trigger suspension polling.
 *
 * @author kongweiguang
 */
export function shouldPollSuspendedRun(input: {
  selectedSessionId: string | null;
  suspendedRunId: string | null;
  interactionKind: string;
  suspension: SuspensionBatch | null;
  batchExpired: boolean;
}): boolean {
  if (!input.selectedSessionId || !input.suspendedRunId) return false;
  if (input.interactionKind === 'paused') return false;
  const isReconciliation = input.interactionKind === 'awaiting_reconciliation';
  return (
    input.interactionKind === 'waiting_children'
    || input.batchExpired
    || (!input.suspension && !isReconciliation)
    || isReconciliation
  );
}

/**
 * Owns unified suspension decisions serialized per `(sessionId, runId, batchId)` via
 * `BatchDecisionLocks` (P1 #7), payload-bound `operationKey` binding, mandatory HTTP 410 expiry
 * reconciliation (P2 #21), unknown-outcome resolution, and parked-run convergence polling.
 *
 * @author kongweiguang
 */
export function useSuspensionActions(params: UseSuspensionActionsParams) {
  const approvalGuardRef = useRef(new SessionGenerationGuard());
  const batchLocksRef = useRef(new BatchDecisionLocks());
  const batchCacheRef = useRef<Map<string, SuspensionBatch>>(new Map());
  const decisionKeyCacheRef = useRef(new DecisionOperationKeyCache());
  const paramsRef = useRef(params);
  paramsRef.current = params;

  function invalidateApprovalReads(sessionId: string): void {
    approvalGuardRef.current.invalidate(sessionId);
  }

  function clearSuspensionStateForSession(sessionId: string): void {
    decisionKeyCacheRef.current.clearSession(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of batchCacheRef.current.keys()) {
      if (key.startsWith(prefix)) batchCacheRef.current.delete(key);
    }
  }

  /** Tests whether a delayed suspension response still belongs to the session's current run. */
  function isRunStillOwned(sessionId: string, runId: string): boolean {
    const p = paramsRef.current;
    const snapshot = p.runSnapshotsRef.current[sessionId];
    if (snapshot && (snapshot.runId !== runId || isTerminalRunState(snapshot.state))) return false;
    const detail = p.detailsRef.current[sessionId];
    if (!detail) return true;
    if (detail.activeRunId && detail.activeRunId !== runId) return false;
    if (detail.suspendedRunId && detail.suspendedRunId !== runId) return false;
    if (!detail.activeRunId && !detail.suspendedRunId && detail.latestRunId && detail.latestRunId !== runId) return false;
    if (
      isTerminalRunState(detail.runState)
      && (detail.activeRunId === runId || detail.suspendedRunId === runId || detail.latestRunId === runId)
    ) return false;
    return true;
  }

  /** Rechecks the exact run identity inside deferred detail state updaters. */
  function detailStillReferencesRun(detail: SessionDetail, runId: string): boolean {
    return detail.suspendedRunId === runId
      || detail.activeRunId === runId
      || (!detail.activeRunId && !detail.suspendedRunId && detail.latestRunId === runId);
  }

  async function refreshSessionApprovals(sessionId: string, notify = false): Promise<void> {
    const p = paramsRef.current;
    const seq = approvalGuardRef.current.begin(sessionId);
    const detail = p.detailsRef.current[sessionId];
    const runId = p.getCurrentRunIds(sessionId).suspended
      ?? detail?.suspendedRunId
      ?? p.runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!runId) {
      if (!approvalGuardRef.current.isStale(sessionId, seq)) {
        p.commitRunSnapshots((current) => {
          const existing = current[sessionId];
          if (!existing || !existing.suspension) return current;
          return { ...current, [sessionId]: { ...existing, suspension: null } };
        });
      }
      return;
    }
    try {
      const status = await api.getSuspension(sessionId, runId);
      if (
        !p.mountedRef.current
        || approvalGuardRef.current.isStale(sessionId, seq)
        || !isRunStillOwned(sessionId, runId)
      ) return;
      const batch = status && typeof status === 'object' ? status.batch ?? null : null;
      if (batch) {
        batchCacheRef.current.set(suspensionBatchKey(sessionId, runId, batch.batchId), batch);
      } else {
        const prefix = `${sessionId}:${runId}:`;
        for (const key of batchCacheRef.current.keys()) {
          if (key.startsWith(prefix)) batchCacheRef.current.delete(key);
        }
      }
      p.commitRunSnapshots((current) => {
        const existing = current[sessionId];
        if (!existing || existing.runId !== runId) return current;
        return { ...current, [sessionId]: { ...existing, suspension: batch } };
      });
      p.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail || !detailStillReferencesRun(detail, runId)) return current;
        return { ...current, [sessionId]: { ...detail, suspension: batch } };
      });
    } catch (error) {
      if (
        !p.mountedRef.current
        || approvalGuardRef.current.isStale(sessionId, seq)
        || !isRunStillOwned(sessionId, runId)
      ) return;
      if (notify) p.notifyError(error);
    }
  }

  async function refreshApprovals(): Promise<void> {
    const sessionId = paramsRef.current.selectedSessionIdRef.current;
    if (!sessionId) return;
    await paramsRef.current.refreshSessionSnapshot(sessionId);
  }

  /**
   * Serializes suspension decisions per `(sessionId, runId, batchId)` so rapid multi-item
   * approvals advance `expectedRevision` cleanly without avoidable HTTP 409 conflicts (P1 #7).
   * Treats HTTP 410 as mandatory reconciliation clearing the stale batch (P2 #21).
   */
  async function submitSuspensionItem(
    itemId: string,
    request: SuspensionSubmitRequest,
  ): Promise<SuspensionActionOutcome> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return { ok: false, message: '未选择会话' };
    const runs = p.getCurrentRunIds(sessionId);
    const runId = runs.suspended ?? runs.active ?? p.runSnapshotsRef.current[sessionId]?.runId ?? null;
    if (!runId) return { ok: false, message: '未找到关联运行' };

    const lockKey = suspensionBatchKey(sessionId, runId, request.batchId);
    return batchLocksRef.current.run(lockKey, async (): Promise<SuspensionActionOutcome> => {
      const latestSnap = p.runSnapshotsRef.current[sessionId];
      const latestDetail = p.detailsRef.current[sessionId];
      const latestBatch = pickLatestSuspensionBatch(
        request.batchId,
        batchCacheRef.current.get(lockKey),
        latestSnap?.runId === runId ? latestSnap.suspension : null,
        latestDetail?.suspension,
      );
      const effectiveRevision = resolveEffectiveBatchRevision(
        request.expectedRevision,
        latestBatch,
        request.batchId,
      );
      // Bind operationKey to the immutable payload; editing decision/reason/values/external payload regenerates it.
      const boundOperationKey = decisionKeyCacheRef.current.resolve(
        sessionId,
        runId,
        {
          batchId: request.batchId,
          itemId,
          decision: request.decision,
          reason: request.reason,
          values: request.values,
          externalContent: request.externalContent,
          externalIsError: request.externalIsError,
          externalDetails: request.externalDetails,
        },
        request.operationKey,
      );
      const effectiveRequest: SuspensionSubmitRequest = {
        ...request,
        expectedRevision: effectiveRevision,
        operationKey: boundOperationKey,
      };
      try {
        invalidateApprovalReads(sessionId);
        const response = await api.submitSuspensionItem(sessionId, runId, itemId, effectiveRequest);
        if (!p.mountedRef.current) return { ok: true };
        if (!isRunStillOwned(sessionId, runId)) {
          decisionKeyCacheRef.current.clear(sessionId, runId, request.batchId, itemId);
          return { ok: true };
        }
        decisionKeyCacheRef.current.clear(sessionId, runId, request.batchId, itemId);

        // Apply returned authoritative batch/snapshot IMMEDIATELY into batch cache, snapshot,
        // AND session detail so the next queued decision observes the bumped revision even when
        // `runSnapshot` was initially null (restored from `detail.suspension`, P1 #7).
        if (response.snapshot) {
          if (response.snapshot.suspension) {
            batchCacheRef.current.set(
              suspensionBatchKey(sessionId, runId, response.snapshot.suspension.batchId),
              response.snapshot.suspension,
            );
          } else {
            batchCacheRef.current.delete(lockKey);
          }
          p.runSnapshotGuardRef.current.invalidate(sessionId);
          p.applyAuthoritativeSnapshot(sessionId, response.snapshot, { syncStreamState: true, force: true });
        } else if (response.batch) {
          const nextBatch = response.batch;
          batchCacheRef.current.set(
            suspensionBatchKey(sessionId, runId, nextBatch.batchId),
            nextBatch,
          );
          p.commitRunSnapshots((current) => {
            const existing = current[sessionId];
            if (!existing || existing.runId !== runId) return current;
            return { ...current, [sessionId]: { ...existing, suspension: nextBatch } };
          });
          p.setDetails((current) => {
            const detail = current[sessionId];
            if (!detail || !detailStillReferencesRun(detail, runId)) return current;
            return { ...current, [sessionId]: { ...detail, suspension: nextBatch } };
          });
        } else if (typeof response.revision === 'number' && Number.isFinite(response.revision)) {
          const nextRevision = response.revision;
          const cached = batchCacheRef.current.get(lockKey);
          const bumpedCached = bumpSuspensionBatchRevision(cached, request.batchId, nextRevision);
          if (bumpedCached) batchCacheRef.current.set(lockKey, bumpedCached);
          p.commitRunSnapshots((current) => {
            const existing = current[sessionId];
            if (!existing || existing.runId !== runId || !existing.suspension) return current;
            if (existing.suspension.batchId !== request.batchId) return current;
            return {
              ...current,
              [sessionId]: {
                ...existing,
                suspension: bumpSuspensionBatchRevision(existing.suspension, request.batchId, nextRevision),
              },
            };
          });
          p.setDetails((current) => {
            const detail = current[sessionId];
            if (!detail || !detailStillReferencesRun(detail, runId) || !detail.suspension) return current;
            if (detail.suspension.batchId !== request.batchId) return current;
            return {
              ...current,
              [sessionId]: {
                ...detail,
                suspension: bumpSuspensionBatchRevision(detail.suspension, request.batchId, nextRevision),
              },
            };
          });
        }

        if (response.resumed || response.becameReady) {
          batchCacheRef.current.delete(lockKey);
          p.clearParkedStreamMessages(sessionId, runId, true);
          const resumed = p.markRunResumed(sessionId, runId, response.state ?? 'RUNNING', response.streamEpoch ?? null);
          if (resumed === false) return { ok: true };
          p.pushToast({ variant: 'success', title: '已处理并继续执行', description: `运行 ${runId} 已恢复` });
        } else if (!response.snapshot && !response.batch) {
          await p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true });
          if (!p.mountedRef.current || !isRunStillOwned(sessionId, runId)) return { ok: true };
        }

        // Only kick off full session refresh after the lock advances (or non-blocking when more items are queued).
        void p.refreshSessionSnapshot(sessionId).then(() => {
          if (
            p.mountedRef.current
            && isRunStillOwned(sessionId, runId)
            && !(response.resumed || response.becameReady)
          ) {
            p.clearParkedStreamMessages(sessionId, runId);
          }
        });
        return { ok: true };
      } catch (error) {
        if (!p.mountedRef.current || !isRunStillOwned(sessionId, runId)) return { ok: false };
        if (error instanceof ApiError && error.status === 410) {
          // Mandatory expiry reconciliation (P2 #21): clear stale batch immediately and resync.
          batchCacheRef.current.delete(lockKey);
          decisionKeyCacheRef.current.clear(sessionId, runId, request.batchId, itemId);
          p.commitRunSnapshots((current) => {
            const existing = current[sessionId];
            if (!existing || existing.runId !== runId) return current;
            return { ...current, [sessionId]: { ...existing, suspension: null } };
          });
          p.setDetails((current) => {
            const detail = current[sessionId];
            if (!detail || detail.suspension?.batchId !== request.batchId) return current;
            return { ...current, [sessionId]: { ...detail, suspension: null } };
          });
          await Promise.all([
            p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true }),
            p.refreshSessionSnapshot(sessionId),
          ]);
          if (!p.mountedRef.current || !isRunStillOwned(sessionId, runId)) return { ok: false };
          p.pushToast({ variant: 'info', title: '待处理项已失效', description: APPROVAL_EXPIRED_MESSAGE });
          return {
            ok: false,
            conflict: true,
            expired: true,
            message: error.message || APPROVAL_EXPIRED_MESSAGE,
          };
        }
        if (error instanceof ApiError && error.status === 409) {
          decisionKeyCacheRef.current.clear(sessionId, runId, request.batchId, itemId);
          await Promise.all([
            p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true }),
            p.refreshSessionSnapshot(sessionId),
          ]);
          return {
            ok: false,
            conflict: true,
            message: error.message || '挂起批次版本已变化，已同步最新状态并保留你的草稿',
          };
        }
        p.notifyError(error);
        return { ok: false, message: errorMessage(error) };
      }
    });
  }

  /** Validates the response run identity before it can invalidate guards or update live state. */
  async function resolveUnknownOutcome(
    intentId: string,
    request: OutcomeDispositionRequest,
  ): Promise<SuspensionActionOutcome> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return { ok: false, message: '未选择会话' };
    const runs = p.getCurrentRunIds(sessionId);
    const runId = runs.suspended ?? runs.active ?? p.runSnapshotsRef.current[sessionId]?.runId ?? null;
    if (!runId) return { ok: false, message: '未找到关联运行' };
    try {
      const updated = validateRunSnapshotResponse(
        await api.resolveUnknownOutcome(sessionId, runId, intentId, request),
        runId,
      );
      if (!p.mountedRef.current || !isRunStillOwned(sessionId, runId)) return { ok: true };
      p.runSnapshotGuardRef.current.invalidate(sessionId);
      const applied = p.applyAuthoritativeSnapshot(sessionId, updated, { syncStreamState: true, force: true });
      const stateUpper = (applied.state ?? '').trim().toUpperCase();
      if (stateUpper === 'COMPLETED' || stateUpper === 'FAILED' || stateUpper === 'CANCELLED') {
        await Promise.all([
          p.loadSession(sessionId, false, true),
          p.loadTree(sessionId, false, true),
          p.loadSessions(false, true),
        ]);
      } else {
        await p.refreshSessionSnapshot(sessionId);
      }
      p.pushToast({ variant: 'success', title: '已记录人工核对结果', description: `处置方式：${request.disposition}` });
      return { ok: true };
    } catch (error) {
      if (!p.mountedRef.current || !isRunStillOwned(sessionId, runId)) return { ok: false };
      if (error instanceof ApiError && error.status === 409) {
        await Promise.all([
          p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true }),
          p.refreshSessionSnapshot(sessionId),
        ]);
        return {
          ok: false,
          conflict: true,
          message: error.message || '异常记录版本已更新，已同步最新状态并保留你填写的说明',
        };
      }
      p.notifyError(error);
      return { ok: false, message: errorMessage(error) };
    }
  }

  // Bounded reconciliation polling for system-managed CHILD_WAIT, missing suspension batches,
  // expired approval batches, and externally resolved OUTCOME_UNKNOWN runs (P2 #21).
  const batchExpired = hasExpiredOpenItem(params.suspension);
  useEffect(() => {
    const isReconciliation = params.interactionKind === 'awaiting_reconciliation';
    const shouldPollSuspended = shouldPollSuspendedRun({
      selectedSessionId: params.selectedSessionId,
      suspendedRunId: params.suspendedRunId,
      interactionKind: params.interactionKind,
      suspension: params.suspension,
      batchExpired,
    });
    if (!shouldPollSuspended || !params.selectedSessionId || !params.suspendedRunId) return;
    let cancelled = false;
    let timer: number | null = null;
    const watchedBatchId = params.suspension?.batchId ?? null;
    const watchedBatchRev = params.suspension?.revision ?? -1;
    const watchedRunId = params.suspendedRunId;
    const watchedSessionId = params.selectedSessionId;
    const intervalMs = isReconciliation ? 4000 : (batchExpired ? 1500 : 700);
    const maxAttempts = isReconciliation ? 30 : 60;
    let attempts = 0;

    const tick = async (): Promise<void> => {
      if (cancelled || !paramsRef.current.mountedRef.current) return;
      attempts += 1;
      const p = paramsRef.current;
      const seq = p.runSnapshotGuardRef.current.begin(watchedSessionId);
      let stopPolling = false;
      try {
        const rawSnapshot = await api.getRun(watchedSessionId, watchedRunId);
        const snapshot = validateRunSnapshotResponse(rawSnapshot, watchedRunId);
        if (cancelled || !p.mountedRef.current || !snapshot) return;
        if (
          p.runSnapshotGuardRef.current.isStale(watchedSessionId, seq)
          || !isRunStillOwned(watchedSessionId, watchedRunId)
        ) {
          stopPolling = true;
          return;
        }
        const nextBatchId = snapshot.suspension?.batchId ?? null;
        const nextBatchRev = snapshot.suspension?.revision ?? -1;
        const nextState = (snapshot.state ?? '').trim().toUpperCase();
        const transitioned = (isReconciliation ? nextState !== 'OUTCOME_UNKNOWN' : nextState !== 'SUSPENDED')
          || nextBatchId !== watchedBatchId
          || (watchedBatchRev >= 0 && nextBatchRev > watchedBatchRev);
        if (transitioned) {
          stopPolling = true;
          p.applyAuthoritativeSnapshot(watchedSessionId, snapshot, { syncStreamState: true, force: true });
          void p.refreshSessionSnapshot(watchedSessionId).then(() => {
            if (p.mountedRef.current && !cancelled) p.clearParkedStreamMessages(watchedSessionId, watchedRunId);
          });
          return;
        }
        p.applyAuthoritativeSnapshot(watchedSessionId, snapshot);
        if (snapshot.suspension && countOpenSuspensionItems(snapshot.suspension) === 0 && !isReconciliation) {
          stopPolling = true;
          return;
        }
      } catch {
        // Transient read errors keep polling until bounded attempts elapse.
      } finally {
        if (!cancelled && p.mountedRef.current && !stopPolling) {
          if (attempts < maxAttempts) {
            timer = window.setTimeout(() => { void tick(); }, intervalMs);
          } else {
            const latest = p.runSnapshotsRef.current[watchedSessionId];
            const latestState = (latest?.state ?? '').trim().toUpperCase();
            const stillWaiting = !latest || (latest.runId === watchedRunId && (
              isReconciliation
                ? latestState === 'OUTCOME_UNKNOWN'
                : latestState === 'SUSPENDED'
                  && (!latest.suspension || countOpenSuspensionItems(latest.suspension) > 0)
            ));
            if (stillWaiting) {
              p.pushToast({
                variant: 'info',
                title: isReconciliation ? '运行核查仍未完成' : '待办状态尚未更新',
                description: '可以手动刷新会话状态，或稍后再次打开本会话查看',
              });
            }
          }
        }
      }
    };
    timer = window.setTimeout(() => { void tick(); }, isReconciliation ? 4000 : 500);
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [params.selectedSessionId, params.suspendedRunId, params.interactionKind, params.suspension?.batchId, params.suspension?.revision, batchExpired]);

  return {
    refreshSessionApprovals,
    invalidateApprovalReads,
    clearSuspensionStateForSession,
    refreshApprovals,
    submitSuspensionItem,
    resolveUnknownOutcome,
  };
}
