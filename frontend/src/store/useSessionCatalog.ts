import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, errorTitle } from '../lib/api';
import { storageGet, storageSet } from '../lib/utils';
import type { SessionDetail, SessionSummary, SessionTree } from '../types';
import { useToast } from '../components/ui/ToastProvider';

interface CatalogOptions {
  onActiveRun: (sessionId: string, runId: string) => void;
  getActiveRun: (sessionId: string) => string | null;
  onClearStream: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

/** Session catalog owns history, selection and branch/compact commands, not ephemeral SSE frames. */
export function useSessionCatalog(options: CatalogOptions) {
  const { pushToast } = useToast();
  const optionsRef = useRef(options);
  const mountedRef = useRef(true);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(() => storageGet('ja-studio-session') || null);
  const [details, setDetails] = useState<Record<string, SessionDetail>>({});
  const [trees, setTrees] = useState<Record<string, SessionTree>>({});
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const sessionsRef = useRef(sessions);
  const detailsRef = useRef(details);
  const selectedSessionIdRef = useRef(selectedSessionId);
  optionsRef.current = options;
  sessionsRef.current = sessions;
  detailsRef.current = details;
  selectedSessionIdRef.current = selectedSessionId;

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
  }

  async function loadSessions(notify = false, background = false): Promise<SessionSummary[] | undefined> {
    if (!background) setSessionsLoading(true);
    try {
      const result = await api.getSessions();
      if (!mountedRef.current) return result;
      setSessions(result);
      setSessionsError(null);
      setSelectedSessionId((current) => current && result.some((session) => session.sessionId === current)
        ? current
        : result[0]?.sessionId ?? null);
      return result;
    } catch (error) {
      if (mountedRef.current) {
        if (!background) setSessionsError(errorMessage(error));
        if (notify) notifyError(error);
      }
      return undefined;
    } finally {
      if (mountedRef.current && !background) setSessionsLoading(false);
    }
  }

  async function loadSession(sessionId: string, notify = false, background = false): Promise<boolean> {
    if (!background) setDetailLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getSession(sessionId);
      if (!mountedRef.current) return false;
      setDetails((current) => ({ ...current, [sessionId]: result }));
      setDetailErrors((current) => {
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      if (result.activeRunId) optionsRef.current.onActiveRun(sessionId, result.activeRunId);
      return true;
    } catch (error) {
      if (mountedRef.current) {
        if (!background) setDetailErrors((current) => ({ ...current, [sessionId]: errorMessage(error) }));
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
      const created = await api.createSession(title);
      setSessions((current) => [created, ...current.filter((session) => session.sessionId !== created.sessionId)]);
      setDetails((current) => ({
        ...current,
        [created.sessionId]: {
          sessionId: created.sessionId,
          title: created.title,
          version: created.version,
          tipEntryId: created.tipEntryId,
          activeRunId: null,
          messages: [],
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
      const updated = await api.renameSession(sessionId, normalized);
      setSessions((current) => current.map((session) => session.sessionId === sessionId ? updated : session));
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
      optionsRef.current.onDeleteSession(sessionId);
      const nextSessions = sessionsRef.current.filter((session) => session.sessionId !== sessionId);
      setSessions(nextSessions);
      setDetails((current) => {
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      setTrees((current) => {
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
      pushToast({ variant: 'info', title: '请先结束当前运行', description: '运行结束后再切换分支，避免流式事件写入错误路径' });
      return false;
    }
    try {
      const result = await api.branchSession(sessionId, targetEntryId);
      setDetails((current) => ({ ...current, [sessionId]: result }));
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
      pushToast({ variant: 'info', title: '运行中暂不能压缩', description: '请等待当前回复结束，或先停止运行' });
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
  };
}
