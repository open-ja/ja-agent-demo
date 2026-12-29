/* SPDX-License-Identifier: Apache-2.0 */
import { useRef } from 'react';
import type { MutableRefObject } from 'react';
import { api } from '../lib/api';
import { createOperationKey } from '../lib/utils';
import { describeCancelOutcome } from '../lib/wireNormalizers.ts';
import type { RunSnapshot, SessionDetail } from '../types';
import type { RunStreamManager } from './runStreamManager';

interface UseRunActionsParams {
  selectedSessionIdRef: MutableRefObject<string | null>;
  detailsRef: MutableRefObject<Record<string, SessionDetail>>;
  runSnapshotsRef: MutableRefObject<Record<string, RunSnapshot>>;
  setDetails: (updater: (current: Record<string, SessionDetail>) => Record<string, SessionDetail>) => void;
  getCurrentRunIds: (sessionId: string) => { active: string | null; suspended: string | null; paused?: string | null };
  getCanCancel: (sessionId: string) => boolean;
  getManager: () => RunStreamManager;
  refreshRunSnapshot: (sessionId?: string, runId?: string, options?: { syncStreamState?: boolean; force?: boolean }) => Promise<RunSnapshot | null>;
  refreshSessionSnapshot: (sessionId: string) => Promise<void>;
  pushToast: (toast: { variant: 'success' | 'info' | 'error'; title: string; description?: string }) => void;
  notifyError: (error: unknown) => void;
}

/**
 * Owns cooperative run cancellation with truthful `CancelResult` feedback and speculative
 * abort-intent rollback on command failure (P2 #15).
 *
 * @author kongweiguang
 */
export function useRunActions(params: UseRunActionsParams) {
  const paramsRef = useRef(params);
  paramsRef.current = params;

  async function abortRun(): Promise<void> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return;
    const runs = p.getCurrentRunIds(sessionId);
    const currentSnapshot = p.runSnapshotsRef.current[sessionId];
    const currentDetail = p.detailsRef.current[sessionId];
    const detailPausedRunId = (currentDetail?.runState ?? '').trim().toUpperCase() === 'PAUSED'
      ? currentDetail?.latestRunId ?? null
      : null;
    const runId = runs.active ?? runs.suspended ?? runs.paused ?? detailPausedRunId;
    if (!runId) return;
    const snapshotMatchesTarget = Boolean(currentSnapshot && currentSnapshot.runId === runId);
    const targetRunState = (snapshotMatchesTarget
      ? currentSnapshot!.state
      : currentDetail?.runState ?? ''
    ).trim().toUpperCase();
    const targetHasUnknownOutcomes = snapshotMatchesTarget && (currentSnapshot!.unknownOutcomes?.length ?? 0) > 0;
    if (
      !p.getCanCancel(sessionId)
      || targetRunState === 'OUTCOME_UNKNOWN'
      || targetRunState === 'CANCEL_REQUESTED'
      || targetHasUnknownOutcomes
    ) {
      return;
    }
    const manager = p.getManager();
    manager.markAbortRequested(runId);
    try {
      const commandResult = await api.sendRunCommand(sessionId, runId, {
        type: 'CANCEL',
        reason: '用户在 Agent Studio 中主动停止',
        operationKey: createOperationKey(),
      });
      // Immediately drop optimistic eligibleParentRunId only if the run actually entered cancel/cancelled.
      const confirmedState = (commandResult?.state ?? '').trim().toUpperCase();
      if (confirmedState === 'CANCEL_REQUESTED' || confirmedState === 'CANCELLED') {
        p.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail || detail.eligibleParentRunId !== runId) return current;
          return { ...current, [sessionId]: { ...detail, eligibleParentRunId: null } };
        });
      }
      if (commandResult?.terminal && confirmedState !== 'CANCELLED') {
        manager.clearAbortRequested(runId);
      }
      await Promise.all([
        p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true }),
        p.refreshSessionSnapshot(sessionId),
      ]);
      const feedback = describeCancelOutcome(commandResult ?? {}, 'run');
      p.pushToast(feedback);
    } catch (error) {
      // Clear speculative abort intent so a later run failure is never misreported as user-cancelled.
      manager.clearAbortRequested(runId);
      p.notifyError(error);
    }
  }

  async function pauseRun(reason?: string): Promise<boolean> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return false;
    const runs = p.getCurrentRunIds(sessionId);
    const currentSnapshot = p.runSnapshotsRef.current[sessionId];
    const currentDetail = p.detailsRef.current[sessionId];
    const runId = runs.active ?? currentSnapshot?.runId ?? currentDetail?.activeRunId ?? null;
    if (!runId) return false;
    try {
      const commandResult = await api.pauseRun(sessionId, runId, reason);
      const [refreshed] = await Promise.all([
        p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true }),
        p.refreshSessionSnapshot(sessionId),
      ]);
      const confirmedState = (commandResult?.state || refreshed?.state || '').trim().toUpperCase();
      if (confirmedState === 'PAUSED') {
        p.pushToast({ variant: 'info', title: '运行已暂停', description: '可点击「继续」恢复执行或停止本次运行' });
      } else {
        p.pushToast({ variant: 'info', title: '已请求暂停，将在当前步骤完成后暂停', description: '到达安全边界后会自动暂停' });
      }
      return true;
    } catch (error) {
      p.notifyError(error);
      return false;
    }
  }

  async function resumeRun(reason?: string): Promise<boolean> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return false;
    const runs = p.getCurrentRunIds(sessionId);
    const currentSnapshot = p.runSnapshotsRef.current[sessionId];
    const currentDetail = p.detailsRef.current[sessionId];
    const runId = runs.paused ?? runs.active ?? runs.suspended ?? currentSnapshot?.runId ?? currentDetail?.latestRunId ?? null;
    if (!runId) return false;
    try {
      await api.resumeRun(sessionId, runId, reason);
      await Promise.all([
        p.refreshRunSnapshot(sessionId, runId, { syncStreamState: true, force: true }),
        p.refreshSessionSnapshot(sessionId),
      ]);
      p.pushToast({ variant: 'success', title: '运行已恢复', description: 'Agent 正在继续执行' });
      return true;
    } catch (error) {
      p.notifyError(error);
      return false;
    }
  }

  return { abortRun, pauseRun, resumeRun };
}
