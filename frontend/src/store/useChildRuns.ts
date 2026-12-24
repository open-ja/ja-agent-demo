/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { api } from '../lib/api';
import {
  listNonTerminalParentRunIds,
  mergeChildRuns,
  replaceParentChildren,
  resolveWaitChildrenTarget,
  upsertChildRun,
  isTerminalChildState,
} from '../lib/childRuns.ts';
import { resolveDelegationParentOrSnapshot } from '../lib/eligibleParentRun.ts';
import { describeCancelOutcome } from '../lib/wireNormalizers.ts';
import type { ChildRun, RunSnapshot, SessionDetail, WaitChildrenResponse } from '../types';

export interface WaitChildrenOptions {
  parentRunId?: string;
  childRunIds?: string[];
}

interface UseChildRunsParams {
  mountedRef: MutableRefObject<boolean>;
  selectedSessionId: string | null;
  selectedSessionIdRef: MutableRefObject<string | null>;
  detailsRef: MutableRefObject<Record<string, SessionDetail>>;
  runSnapshotsRef: MutableRefObject<Record<string, RunSnapshot>>;
  getCurrentRunIds: (sessionId: string) => { active: string | null; suspended: string | null };
  loadSession: (sessionId: string, notify?: boolean, background?: boolean) => Promise<boolean>;
  loadSessions: (notify?: boolean, background?: boolean) => Promise<unknown>;
  refreshRunSnapshot: (sessionId?: string, runId?: string) => Promise<RunSnapshot | null>;
  pushToast: (toast: { variant: 'success' | 'info' | 'error'; title: string; description?: string }) => void;
  notifyError: (error: unknown) => void;
}

/**
 * Owns session-wide child-run collections keyed by `(parentRunId, childRunId)` (P2 #11),
 * explicit target waiting (P2 #13), truthful child cancellation (P2 #15), and polling for
 * every parent run that still owns non-terminal children.
 *
 * @author kongweiguang
 */
export function useChildRuns(params: UseChildRunsParams) {
  const [childrenBySession, setChildrenBySession] = useState<Record<string, ChildRun[]>>({});
  const childrenBySessionRef = useRef<Record<string, ChildRun[]>>({});
  childrenBySessionRef.current = childrenBySession;

  const paramsRef = useRef(params);
  paramsRef.current = params;

  function commitChildren(sessionId: string, updater: (current: ChildRun[]) => ChildRun[]): void {
    const existing = childrenBySessionRef.current[sessionId] ?? [];
    const nextList = updater(existing);
    if (nextList === existing) return;
    const nextMap = { ...childrenBySessionRef.current, [sessionId]: nextList };
    childrenBySessionRef.current = nextMap;
    setChildrenBySession(nextMap);
  }

  /** Merges full session-level children from `SessionDetail` without dropping unrelated parents. */
  function syncChildrenFromDetail(sessionId: string, detailChildren: ChildRun[] | undefined): void {
    if (!Array.isArray(detailChildren) || detailChildren.length === 0) return;
    commitChildren(sessionId, (current) => mergeChildRuns(current, detailChildren));
  }

  /** Merges one parent's authoritative child group without hiding sibling parents (P2 #11). */
  function syncChildrenFromSnapshot(sessionId: string, parentRunId: string, snapshotChildren: ChildRun[] | undefined): void {
    if (!Array.isArray(snapshotChildren)) return;
    commitChildren(sessionId, (current) => replaceParentChildren(current, parentRunId, snapshotChildren));
  }

  function clearChildrenForSession(sessionId: string): void {
    if (!(sessionId in childrenBySessionRef.current)) return;
    const next = { ...childrenBySessionRef.current };
    delete next[sessionId];
    childrenBySessionRef.current = next;
    setChildrenBySession(next);
  }

  async function refreshChildren(sessionIdParam?: string, parentRunIdParam?: string): Promise<void> {
    const p = paramsRef.current;
    const sessionId = sessionIdParam ?? p.selectedSessionIdRef.current;
    if (!sessionId) return;
    await p.loadSession(sessionId, false, true);
    const detail = p.detailsRef.current[sessionId];
    const targetParents = new Set<string>();
    if (parentRunIdParam) {
      targetParents.add(parentRunIdParam);
    } else {
      for (const parentId of listNonTerminalParentRunIds(childrenBySessionRef.current[sessionId] ?? [])) {
        targetParents.add(parentId);
      }
      const fallback = resolveDelegationParentOrSnapshot(detail, p.runSnapshotsRef.current[sessionId]?.runId ?? null);
      if (fallback) targetParents.add(fallback);
    }

    await Promise.all([...targetParents].map(async (parentRunId) => {
      try {
        const remote = await api.listRunChildren(sessionId, parentRunId);
        if (!p.mountedRef.current || !Array.isArray(remote)) return;
        syncChildrenFromSnapshot(sessionId, parentRunId, remote);
      } catch {
        // Retain last known session-wide child projection on transient poll failures.
      }
    }));
    await p.loadSessions(false, true);
  }

  async function spawnChild(
    task: string,
    backgroundSummary?: string,
    inheritContext = true,
    profileId?: string,
    outputContractId?: string,
  ): Promise<ChildRun | undefined> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    const trimmedTask = task.trim();
    if (!sessionId) {
      p.pushToast({ variant: 'info', title: '请先选择会话', description: '选择或创建一个会话后再派生子任务' });
      return undefined;
    }
    if (!trimmedTask) return undefined;
    const detail = p.detailsRef.current[sessionId];
    const parentRunId = resolveDelegationParentOrSnapshot(detail, p.runSnapshotsRef.current[sessionId]?.runId ?? null);
    if (!parentRunId) {
      p.pushToast({ variant: 'info', title: '暂无可派生子任务的运行', description: '请先完成至少一次对话后再委派子任务' });
      return undefined;
    }
    try {
      const child = await api.spawnRunChild(sessionId, parentRunId, {
        task: trimmedTask,
        ...(profileId?.trim() ? { profileId: profileId.trim() } : {}),
        ...(backgroundSummary?.trim() ? { backgroundSummary: backgroundSummary.trim() } : {}),
        ...(outputContractId?.trim() ? { outputContractId: outputContractId.trim() } : {}),
        inheritContext,
      });
      if (!p.mountedRef.current) return child;
      commitChildren(sessionId, (current) => upsertChildRun(current, child));
      await Promise.all([
        p.loadSession(sessionId, false, true),
        p.refreshRunSnapshot(sessionId, parentRunId),
        p.loadSessions(false, true),
      ]);
      p.pushToast({
        variant: 'success',
        title: '子任务已创建',
        description: `${child.title || trimmedTask}${child.childRunId ? ` · ${child.childRunId}` : ''}`,
      });
      return child;
    } catch (error) {
      p.notifyError(error);
      return undefined;
    }
  }

  /**
   * Bounded wait targeting explicit `(parentRunId, childRunIds)` so clicking wait never targets
   * an unrelated newer parent run while an earlier parent's child is still executing (P2 #13).
   */
  async function waitChildren(
    timeoutSeconds = 30,
    requireAll = true,
    options?: WaitChildrenOptions,
  ): Promise<WaitChildrenResponse | null> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return null;
    const detail = p.detailsRef.current[sessionId];
    const runs = p.getCurrentRunIds(sessionId);
    const target = resolveWaitChildrenTarget(childrenBySessionRef.current[sessionId] ?? [], {
      parentRunId: options?.parentRunId,
      childRunIds: options?.childRunIds,
      activeRunId: runs.active,
      suspendedRunId: runs.suspended,
      fallbackParentRunId: resolveDelegationParentOrSnapshot(
        detail,
        p.runSnapshotsRef.current[sessionId]?.runId ?? null,
      ),
    });
    if (!target.parentRunId) return null;
    try {
      const result = await api.waitRunChildren(
        sessionId,
        target.parentRunId,
        timeoutSeconds,
        requireAll,
        target.childRunIds,
      );
      await refreshChildren(sessionId, target.parentRunId);
      const pendingCount = result.outcomes.filter((outcome) => !isTerminalChildState(outcome.state)).length;
      const needsFollowUp = result.timedOut || pendingCount > 0;
      p.pushToast({
        variant: needsFollowUp ? 'info' : 'success',
        title: needsFollowUp ? '子任务仍在运行' : '子任务已完成汇总',
        description: needsFollowUp
          ? `${pendingCount || '部分'} 个子任务尚未结束，可稍后刷新进度或再次等待`
          : `已收到 ${result.outcomes.length} 个子任务结果`,
      });
      return result;
    } catch (error) {
      p.notifyError(error);
      return null;
    }
  }

  /** Sends a persistent cancel request for one running child run with truthful feedback (P2 #15). */
  async function cancelChild(childRunId: string): Promise<boolean> {
    const p = paramsRef.current;
    const sessionId = p.selectedSessionIdRef.current;
    if (!sessionId) return false;
    const detail = p.detailsRef.current[sessionId];
    const sessionChildren = childrenBySessionRef.current[sessionId] ?? [];
    const parentRunId = sessionChildren.find((c) => c.childRunId === childRunId)?.parentRunId
      ?? detail?.children?.find((c) => c.childRunId === childRunId)?.parentRunId
      ?? resolveDelegationParentOrSnapshot(detail, p.runSnapshotsRef.current[sessionId]?.runId ?? null);
    if (!parentRunId) return false;
    try {
      const result = await api.cancelRunChild(sessionId, parentRunId, childRunId);
      await refreshChildren(sessionId, parentRunId);
      const feedback = describeCancelOutcome(result, 'child');
      p.pushToast({
        variant: feedback.variant,
        title: feedback.title,
        description: `${childRunId} · ${feedback.description}`,
      });
      return true;
    } catch (error) {
      p.notifyError(error);
      return false;
    }
  }

  const activeSessionChildren = params.selectedSessionId
    ? (childrenBySession[params.selectedSessionId] ?? [])
    : [];
  const nonTerminalParentsKey = listNonTerminalParentRunIds(activeSessionChildren).sort().join('|');

  // Keep polling every parent run that still owns non-terminal children even after a newer parent starts.
  useEffect(() => {
    if (!params.selectedSessionId || !nonTerminalParentsKey) return;
    const sessionId = params.selectedSessionId;
    const parentIds = nonTerminalParentsKey.split('|').filter(Boolean);
    let cancelled = false;
    let timer: number | null = null;

    const tick = async (): Promise<void> => {
      if (cancelled || !paramsRef.current.mountedRef.current) return;
      await Promise.all(parentIds.map(async (parentRunId) => {
        try {
          const remote = await api.listRunChildren(sessionId, parentRunId);
          if (!cancelled && paramsRef.current.mountedRef.current && Array.isArray(remote)) {
            syncChildrenFromSnapshot(sessionId, parentRunId, remote);
          }
        } catch {
          // Keep polling on transient network hiccups until children settle.
        }
      }));
      if (!cancelled) {
        timer = window.setTimeout(() => { void tick(); }, 5000);
      }
    };
    timer = window.setTimeout(() => { void tick(); }, 5000);
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [params.selectedSessionId, nonTerminalParentsKey]);

  return {
    childrenBySession,
    childrenBySessionRef,
    activeSessionChildren,
    syncChildrenFromDetail,
    syncChildrenFromSnapshot,
    clearChildrenForSession,
    spawnChild,
    waitChildren,
    cancelChild,
    refreshChildren,
  };
}
