import { useEffect, useRef, useState } from 'react';
import type { SetStateAction } from 'react';
import { api, errorMessage, errorTitle } from '../lib/api';
import {
  compactionSavedPercent,
  compactionSkipMessage,
  formatTokensCompact,
} from '../lib/contextBudget';
import { isSubscribableRunState } from '../lib/runInteractionState.ts';
import { createOperationKey, storageGet, storageSet } from '../lib/utils';
import type { SessionContextUsage, SessionDetail, SessionSummary, SessionTree } from '../types';
import { useToast } from '../components/ui/ToastProvider';
import { GenerationGuard, mergeDetailIntoSummary } from './catalogGuards.ts';

interface CatalogOptions {
  /** streamEpoch and runState are forwarded so recovery guards epoch and non-subscribable states. */
  onActiveRun: (sessionId: string, runId: string, streamEpoch?: string | null, runState?: string | null) => void;
  getActiveRun: (sessionId: string) => string | null;
  onClearStream: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

function normalizeSummary(summary: SessionSummary): SessionSummary {
  return {
    ...summary,
    activeRunId: summary.activeRunId ?? null,
    suspendedRunId: summary.suspendedRunId ?? null,
    runState: summary.runState ?? null,
    pendingApprovalCount: summary.pendingApprovalCount ?? 0,
  };
}

function normalizeDetail(detail: SessionDetail): SessionDetail {
  return {
    ...detail,
    activeRunId: detail.activeRunId ?? null,
    suspendedRunId: detail.suspendedRunId ?? null,
    latestRunId: detail.latestRunId ?? null,
    runState: detail.runState ?? null,
    pendingApproval: detail.pendingApproval ?? null,
    streamEpoch: detail.streamEpoch ?? null,
    eligibleParentRunId: detail.eligibleParentRunId ?? null,
    hasRuns: detail.hasRuns ?? false,
    messages: Array.isArray(detail.messages) ? detail.messages : [],
    children: Array.isArray(detail.children) ? detail.children : [],
  };
}

/** Session catalog owns history, selection and branch/compact commands, not ephemeral SSE frames. */
export function useSessionCatalog(options: CatalogOptions) {
  const { pushToast } = useToast();
  const optionsRef = useRef(options);
  const mountedRef = useRef(true);
  const [sessions, setSessionsState] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionIdState] = useState<string | null>(() => storageGet('ja-studio-session') || null);
  const [details, setDetailsState] = useState<Record<string, SessionDetail>>({});
  const [trees, setTrees] = useState<Record<string, SessionTree>>({});
  const [contextUsages, setContextUsages] = useState<Record<string, SessionContextUsage>>({});
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [contextUsageLoading, setContextUsageLoading] = useState<Record<string, boolean>>({});
  const [compactingBySessionId, setCompactingBySessionId] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const sessionsRef = useRef(sessions);
  const detailsRef = useRef(details);
  const contextUsagesRef = useRef(contextUsages);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const loadSequenceRef = useRef<Record<string, number>>({});
  const appliedSequenceRef = useRef<Record<string, number>>({});
  const contextSequenceRef = useRef<Record<string, number>>({});
  const compactingRef = useRef<Record<string, boolean>>({});
  /** Monotonic generation for catalog-wide loads; stale responses are dropped (P1-06). */
  const catalogGuardRef = useRef(new GenerationGuard());
  optionsRef.current = options;
  selectedSessionIdRef.current = selectedSessionId;
  contextUsagesRef.current = contextUsages;

  /** Sync wrapper keeps refs current immediately for event handlers issued before the next render. */
  function setSessions(update: SetStateAction<SessionSummary[]>): void {
    const next = typeof update === 'function'
      ? (update as (current: SessionSummary[]) => SessionSummary[])(sessionsRef.current)
      : update;
    if (next === sessionsRef.current) return;
    sessionsRef.current = next;
    setSessionsState(next);
  }

  function setDetails(update: SetStateAction<Record<string, SessionDetail>>): void {
    const next = typeof update === 'function'
      ? (update as (current: Record<string, SessionDetail>) => Record<string, SessionDetail>)(detailsRef.current)
      : update;
    if (next === detailsRef.current) return;
    detailsRef.current = next;
    setDetailsState(next);
  }

  function setSelectedSessionId(next: string | null): void {
    if (selectedSessionIdRef.current === next) return;
    selectedSessionIdRef.current = next;
    setSelectedSessionIdState(next);
  }

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
  }

  /** Invalidates any in-flight catalog load so a stale response cannot overwrite newer state. */
  function invalidateCatalog(): void {
    catalogGuardRef.current.invalidate();
  }

  async function loadSessions(notify = false, background = false): Promise<SessionSummary[] | undefined> {
    const seq = catalogGuardRef.current.begin();
    if (!background) setSessionsLoading(true);
    try {
      const result = await api.getSessions();
      if (!mountedRef.current) return result;
      // Drop stale responses: a newer loadSessions or a mutation has already been applied.
      if (catalogGuardRef.current.isStale(seq)) return undefined;
      const normalized = (Array.isArray(result) ? result : []).map(normalizeSummary);
      setSessions(() => normalized);
      setSessionsError(null);
      const currentSelected = selectedSessionIdRef.current;
      if (!currentSelected || !normalized.some((session) => session.sessionId === currentSelected)) {
        setSelectedSessionId(normalized[0]?.sessionId ?? null);
      }
      return normalized;
    } catch (error) {
      if (mountedRef.current && !catalogGuardRef.current.isStale(seq)) {
        if (!background) setSessionsError(errorMessage(error));
        if (notify) notifyError(error);
      }
      return undefined;
    } finally {
      if (mountedRef.current && !background && !catalogGuardRef.current.isStale(seq)) setSessionsLoading(false);
    }
  }

  async function loadSession(sessionId: string, notify = false, background = false): Promise<boolean> {
    const sequence = (loadSequenceRef.current[sessionId] ?? 0) + 1;
    loadSequenceRef.current[sessionId] = sequence;
    if (!background) setDetailLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getSession(sessionId);
      if (!mountedRef.current) return false;
      // A newer request already applied detail; do not overwrite it with this older snapshot.
      if (sequence < (appliedSequenceRef.current[sessionId] ?? 0)) return true;
      appliedSequenceRef.current[sessionId] = sequence;
      const normalized = normalizeDetail(result);
      setDetails((current) => ({ ...current, [sessionId]: normalized }));
      setDetailErrors((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      setSessions((current) => {
        let changed = false;
        const next = current.map((session) => {
          if (session.sessionId !== sessionId) return session;
          const merged = mergeDetailIntoSummary(session, normalized);
          if (merged !== session) changed = true;
          return merged;
        });
        return changed ? next : current;
      });
      // Only genuinely subscribable active runs may auto-open SSE; OUTCOME_UNKNOWN/SUSPENDED stay parked.
      if (
        normalized.activeRunId
        && !normalized.suspendedRunId
        && isSubscribableRunState(normalized.runState)
      ) {
        // P1-03: forward detail.streamEpoch — dropping it would reuse a stale-epoch cursor.
        optionsRef.current.onActiveRun(
          sessionId,
          normalized.activeRunId,
          normalized.streamEpoch ?? null,
          normalized.runState ?? null,
        );
      }
      return true;
    } catch (error) {
      if (mountedRef.current) {
        if (loadSequenceRef.current[sessionId] === sequence && !background) {
          setDetailErrors((current) => ({ ...current, [sessionId]: errorMessage(error) }));
        }
        if (notify) notifyError(error);
      }
      return false;
    } finally {
      if (mountedRef.current && !background) setDetailLoading((current) => ({ ...current, [sessionId]: false }));
    }
  }

  async function loadTree(sessionId: string, notify = false, background = false): Promise<boolean> {
    if (!background) setTreeLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getTree(sessionId);
      if (!mountedRef.current) return false;
      setTrees((current) => ({ ...current, [sessionId]: result }));
      setTreeErrors((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      return true;
    } catch (error) {
      if (mountedRef.current) {
        if (!background) setTreeErrors((current) => ({ ...current, [sessionId]: errorMessage(error) }));
        if (notify) notifyError(error);
      }
      return false;
    } finally {
      if (mountedRef.current && !background) setTreeLoading((current) => ({ ...current, [sessionId]: false }));
    }
  }

  /**
   * Fetches context token usage for one session using a monotonic per-session sequence guard so
   * stale HTTP snapshots never overwrite fresher `context_usage_updated` SSE pushes.
   */
  async function loadContextUsage(sessionId: string, background = false): Promise<SessionContextUsage | undefined> {
    const seq = (contextSequenceRef.current[sessionId] ?? 0) + 1;
    contextSequenceRef.current[sessionId] = seq;
    if (!background) setContextUsageLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getSessionContext(sessionId);
      if (!mountedRef.current || contextSequenceRef.current[sessionId] !== seq) return undefined;
      setContextUsages((current) => ({ ...current, [sessionId]: result }));
      return result;
    } catch {
      return undefined;
    } finally {
      if (mountedRef.current && !background && contextSequenceRef.current[sessionId] === seq) {
        setContextUsageLoading((current) => ({ ...current, [sessionId]: false }));
      }
    }
  }

  /** Applies a live SSE context update while bumping the guard to reject older in-flight GETs. */
  function applyContextUsageUpdate(sessionId: string, usage: SessionContextUsage): void {
    contextSequenceRef.current[sessionId] = (contextSequenceRef.current[sessionId] ?? 0) + 1;
    const next = { ...contextUsagesRef.current, [sessionId]: usage };
    contextUsagesRef.current = next;
    setContextUsages(next);
  }

  async function createSession(title?: string): Promise<SessionSummary | undefined> {
    try {
      const created = normalizeSummary(await api.createSession(title));
      // Invalidate outstanding catalog reads before applying the mutation (P1-06).
      invalidateCatalog();
      setSessions((current) => [created, ...current.filter((session) => session.sessionId !== created.sessionId)]);
      setDetails((current) => ({
        ...current,
        [created.sessionId]: {
          sessionId: created.sessionId,
          title: created.title,
          version: created.version,
          tipEntryId: created.tipEntryId,
          activeRunId: null,
          suspendedRunId: null,
          runState: null,
          pendingApproval: null,
          messages: [],
          children: [],
        },
      }));
      setTrees((current) => ({ ...current, [created.sessionId]: { sessionId: created.sessionId, tipEntryId: null, nodes: [] } }));
      setSelectedSessionId(created.sessionId);
      return created;
    } catch (error) {
      notifyError(error);
      return undefined;
    }
  }

  async function renameSession(sessionId: string, title: string): Promise<boolean> {
    const normalized = title.trim();
    if (!normalized) return false;
    try {
      const updated = normalizeSummary(await api.renameSession(sessionId, normalized));
      invalidateCatalog();
      setSessions((current) => current.map((session) => session.sessionId === sessionId ? { ...session, ...updated } : session));
      setDetails((current) => {
        const detail = current[sessionId];
        return detail ? { ...current, [sessionId]: { ...detail, title: updated.title, version: updated.version } } : current;
      });
      pushToast({ variant: 'success', title: '会话已重命名', description: updated.title });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

  async function deleteSession(sessionId: string): Promise<boolean> {
    try {
      await api.deleteSession(sessionId);
      invalidateCatalog();
      optionsRef.current.onDeleteSession(sessionId);
      const nextSessions = sessionsRef.current.filter((session) => session.sessionId !== sessionId);
      setSessions(nextSessions);
      setDetails((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      setTrees((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      setContextUsages((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      delete compactingRef.current[sessionId];
      setCompactingBySessionId((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      if (selectedSessionIdRef.current === sessionId) setSelectedSessionId(nextSessions[0]?.sessionId ?? null);
      pushToast({ variant: 'success', title: '会话已删除' });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

  async function branchTo(targetEntryId: string): Promise<boolean> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return false;
    if (optionsRef.current.getActiveRun(sessionId)) {
      pushToast({ variant: 'info', title: '请先结束当前运行', description: '运行结束或审批处理完成后再切换分支，避免流式事件写入错误路径' });
      return false;
    }
    try {
      const result = normalizeDetail(await api.branchSession(sessionId, targetEntryId));
      setDetails((current) => ({ ...current, [sessionId]: result }));
      setSessions((current) => current.map((session) => session.sessionId === sessionId ? mergeDetailIntoSummary(session, result) : session));
      optionsRef.current.onClearStream(sessionId);
      await Promise.all([
        loadTree(sessionId, false, true),
        loadSessions(false, true),
        loadContextUsage(sessionId, true),
      ]);
      pushToast({ variant: 'success', title: '已切换分支', description: `当前 tip：${result.tipEntryId ?? targetEntryId}` });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

  /**
   * Executes manual compaction behind a synchronous per-session lock so Header, Composer,
   * ContextBudgetMeter, and SessionTreePanel all share one pending state and never double-submit.
   */
  async function compactSession(customInstructions?: string): Promise<boolean> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return false;
    if (compactingRef.current[sessionId]) return false;
    if (optionsRef.current.getActiveRun(sessionId)) {
      pushToast({ variant: 'info', title: '运行中暂不能压缩', description: '请等待当前回复结束或审批处理完成，或先停止运行' });
      return false;
    }
    compactingRef.current[sessionId] = true;
    setCompactingBySessionId((current) => ({ ...current, [sessionId]: true }));
    try {
      const trimmedInstructions = customInstructions?.trim();
      const result = await api.compactSession(sessionId, {
        operationKey: createOperationKey(),
        ...(trimmedInstructions ? { customInstructions: trimmedInstructions } : {}),
      });
      optionsRef.current.onClearStream(sessionId);
      await Promise.all([
        loadSession(sessionId, false, true),
        loadTree(sessionId, false, true),
        loadSessions(false, true),
        loadContextUsage(sessionId, true),
      ]);
      if (result.compacted) {
        const savedPct = compactionSavedPercent(result.tokensBefore, result.tokensAfter);
        const tokenDelta = `${formatTokensCompact(result.tokensBefore)} → ${formatTokensCompact(result.tokensAfter)} tokens`;
        const pctLabel = savedPct > 0 ? `（节省 ${savedPct}%）` : '';
        const msgCounts = typeof result.removedMessages === 'number' && typeof result.retainedMessages === 'number'
          ? ` · 压缩 ${result.removedMessages} 条，保留 ${result.retainedMessages} 条`
          : '';
        pushToast({
          variant: 'success',
          title: '上下文已压缩',
          description: `${tokenDelta}${pctLabel}${msgCounts}`,
        });
      } else {
        const skip = compactionSkipMessage(result.skipReason, result.reason);
        pushToast({
          variant: 'info',
          title: skip.title,
          description: skip.description,
        });
      }
      return result.compacted;
    } catch (error) {
      notifyError(error);
      return false;
    } finally {
      delete compactingRef.current[sessionId];
      if (mountedRef.current) {
        setCompactingBySessionId((current) => {
          if (!(sessionId in current)) return current;
          const next = { ...current };
          delete next[sessionId];
          return next;
        });
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    void loadSessions(false);
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!selectedSessionId) return;
    void loadSession(selectedSessionId, false);
    void loadTree(selectedSessionId, false);
    void loadContextUsage(selectedSessionId, false);
  }, [selectedSessionId]);

  useEffect(() => storageSet('ja-studio-session', selectedSessionId ?? ''), [selectedSessionId]);

  return {
    sessions,
    sessionsRef,
    setSessions,
    sessionsLoading,
    sessionsError,
    selectedSessionId,
    selectedSessionIdRef,
    setSelectedSessionId,
    details,
    detailsRef,
    setDetails,
    trees,
    contextUsages,
    contextUsagesRef,
    detailLoading,
    treeLoading,
    contextUsageLoading,
    compactingBySessionId,
    detailErrors,
    treeErrors,
    loadSessions,
    loadSession,
    loadTree,
    loadContextUsage,
    applyContextUsageUpdate,
    createSession,
    renameSession,
    deleteSession,
    branchTo,
    compactSession,
    invalidateCatalog,
  };
}
