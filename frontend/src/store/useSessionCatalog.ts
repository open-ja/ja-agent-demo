import { useEffect, useRef, useState } from 'react';
import type { SetStateAction } from 'react';
import { api, errorMessage, errorTitle } from '../lib/api';
import { storageGet, storageSet } from '../lib/utils';
import type { ApprovalBatch, SessionDetail, SessionSummary, SessionTree } from '../types';
import { useToast } from '../components/ui/ToastProvider';

interface CatalogOptions {
  /** streamEpoch is forwarded so recovery never drops the authoritative SSE epoch (P1-03). */
  onActiveRun: (sessionId: string, runId: string, streamEpoch?: string | null) => void;
  getActiveRun: (sessionId: string) => string | null;
  onClearStream: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

/** Counts unresolved items so a batch with already-resolved cards stops blocking the composer. */
function pendingApprovalCount(batch: ApprovalBatch | null | undefined): number {
  if (!batch || !Array.isArray(batch.approvals)) return 0;
  return batch.approvals.filter((item) => item.status === 'PENDING').length;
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
    runState: detail.runState ?? null,
    pendingApproval: detail.pendingApproval ?? null,
    streamEpoch: detail.streamEpoch ?? null,
    messages: Array.isArray(detail.messages) ? detail.messages : [],
    children: Array.isArray(detail.children) ? detail.children : [],
  };
}

/**
 * Keeps the sidebar summary in lockstep with authoritative session detail:
 * active/suspended run slots, version guard and pending approval count.
 */
function mergeDetailIntoSummary(summary: SessionSummary, detail: SessionDetail): SessionSummary {
  const next: SessionSummary = {
    ...summary,
    title: detail.title ?? summary.title,
    version: typeof detail.version === 'number' ? detail.version : summary.version,
    tipEntryId: detail.tipEntryId ?? summary.tipEntryId,
    activeRunId: detail.activeRunId ?? null,
    // P2-02: explicit `suspendedRunId: null` in detail is a CLEARING instruction, not a
    // "fall back to summary" hint. Use `'suspendedRunId' in detail` to distinguish.
    suspendedRunId: 'suspendedRunId' in detail ? detail.suspendedRunId ?? null : summary.suspendedRunId ?? null,
    runState: detail.runState ?? summary.runState ?? null,
  };
  if (detail.pendingApproval !== undefined) {
    next.pendingApprovalCount = pendingApprovalCount(detail.pendingApproval);
  }
  return next;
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
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const sessionsRef = useRef(sessions);
  const detailsRef = useRef(details);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const loadSequenceRef = useRef<Record<string, number>>({});
  const appliedSequenceRef = useRef<Record<string, number>>({});
  /** Monotonic generation for catalog-wide loads; stale responses are dropped (P1-06). */
  const catalogSeqRef = useRef(0);
  optionsRef.current = options;
  selectedSessionIdRef.current = selectedSessionId;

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
    catalogSeqRef.current += 1;
  }

  async function loadSessions(notify = false, background = false): Promise<SessionSummary[] | undefined> {
    const seq = ++catalogSeqRef.current;
    if (!background) setSessionsLoading(true);
    try {
      const result = await api.getSessions();
      if (!mountedRef.current) return result;
      // Drop stale responses: a newer loadSessions or a mutation has already been applied.
      if (seq !== catalogSeqRef.current) return undefined;
      const normalized = (Array.isArray(result) ? result : []).map(normalizeSummary);
      setSessions(() => normalized);
      setSessionsError(null);
      const currentSelected = selectedSessionIdRef.current;
      if (!currentSelected || !normalized.some((session) => session.sessionId === currentSelected)) {
        setSelectedSessionId(normalized[0]?.sessionId ?? null);
      }
      return normalized;
    } catch (error) {
      if (mountedRef.current && seq === catalogSeqRef.current) {
        if (!background) setSessionsError(errorMessage(error));
        if (notify) notifyError(error);
      }
      return undefined;
    } finally {
      if (mountedRef.current && !background && seq === catalogSeqRef.current) setSessionsLoading(false);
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
      // WAITING_APPROVAL sessions release the execution slot; only an active non-suspended run opens SSE.
      if (normalized.activeRunId && !normalized.suspendedRunId) {
        // P1-03: forward detail.streamEpoch — dropping it would reuse a stale-epoch cursor.
        optionsRef.current.onActiveRun(sessionId, normalized.activeRunId, normalized.streamEpoch ?? null);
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
      await Promise.all([loadTree(sessionId, false, true), loadSessions(false, true)]);
      pushToast({ variant: 'success', title: '已切换分支', description: `当前 tip：${result.tipEntryId ?? targetEntryId}` });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

  async function compactSession(): Promise<boolean> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return false;
    if (optionsRef.current.getActiveRun(sessionId)) {
      pushToast({ variant: 'info', title: '运行中暂不能压缩', description: '请等待当前回复结束或审批处理完成，或先停止运行' });
      return false;
    }
    try {
      const result = await api.compactSession(sessionId);
      optionsRef.current.onClearStream(sessionId);
      await Promise.all([loadSession(sessionId, false, true), loadTree(sessionId, false, true), loadSessions(false, true)]);
      pushToast({
        variant: result.compacted ? 'success' : 'info',
        title: result.compacted ? '上下文已压缩' : '当前上下文无需压缩',
        description: result.compacted ? `${result.tokensBefore} → ${result.tokensAfter} tokens` : '再继续对话后即可再次尝试',
      });
      return result.compacted;
    } catch (error) {
      notifyError(error);
      return false;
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
    detailLoading,
    treeLoading,
    detailErrors,
    treeErrors,
    loadSessions,
    loadSession,
    loadTree,
    createSession,
    renameSession,
    deleteSession,
    branchTo,
    compactSession,
    invalidateCatalog,
  };
}
