import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, errorMessage, errorTitle } from '../lib/api';
import { emptyStream, mergeMessages, reduceStreamEvent } from '../lib/stream';
import { createOperationKey, sessionStorageGet, sessionStorageRemove, sessionStorageSet, titleFromText } from '../lib/utils';
import type {
  AgentStreamEvent,
  ChatMessage,
  ComposerMode,
  ConfigTestResult,
  ConfigUpdate,
  ConnectionState,
  SessionDetail,
  SessionSummary,
  SessionTree,
  StreamState,
} from '../types';
import { useToast } from '../components/ui/ToastProvider';
import { RunStreamManager } from './runStreamManager';
import type { TerminalRunInfo } from './runStreamManager';
import { useConfigController } from './useConfigController';
import { useSessionCatalog } from './useSessionCatalog';

interface StudioContextValue {
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  selectedSessionId: string | null;
  selectedSession?: SessionSummary;
  detail?: SessionDetail;
  tree?: SessionTree;
  messages: ChatMessage[];
  detailLoading: boolean;
  treeLoading: boolean;
  detailError: string | null;
  treeError: string | null;
  config: ReturnType<typeof useConfigController>['config'];
  configLoading: boolean;
  health: ReturnType<typeof useConfigController>['health'];
  activeRunId: string | null;
  isRunning: boolean;
  connection: ConnectionState;
  streamError: string | null;
  pendingDraft: string | null;
  selectSession: (sessionId: string) => void;
  createSession: (title?: string) => Promise<SessionSummary | undefined>;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  deleteSession: (sessionId: string) => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  refreshSession: () => Promise<void>;
  refreshTree: () => Promise<void>;
  submit: (text: string, mode?: ComposerMode) => Promise<boolean>;
  abortRun: () => Promise<void>;
  branchTo: (targetEntryId: string) => Promise<boolean>;
  compactSession: () => Promise<boolean>;
  refreshConfig: () => Promise<void>;
  saveConfig: (config: ConfigUpdate) => Promise<boolean>;
  testConfig: () => Promise<ConfigTestResult | undefined>;
}

interface PendingSubmission {
  operationKey: string;
  text: string;
}

type PendingSubmissions = Record<string, PendingSubmission>;

const PENDING_SUBMISSIONS_KEY = 'ja-studio-pending-submits';

/** Persist only the idempotency key and draft text; never store credentials or server responses. */
function readPendingSubmissions(): PendingSubmissions {
  const raw = sessionStorageGet(PENDING_SUBMISSIONS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const next: PendingSubmissions = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const candidate = value as { operationKey?: unknown; text?: unknown };
      if (typeof candidate.operationKey === 'string' && candidate.operationKey && typeof candidate.text === 'string') {
        next[sessionId] = { operationKey: candidate.operationKey, text: candidate.text };
      }
    }
    return next;
  } catch {
    return {};
  }
}

const StudioContext = createContext<StudioContextValue | null>(null);

/** Compose catalog/config hooks with the ephemeral run projection exposed to all views. */
export function StudioProvider({ children }: { children: ReactNode }) {
  const { pushToast } = useToast();
  const [streams, setStreams] = useState<Record<string, StreamState>>({});
  const [drafts, setDrafts] = useState<Record<string, ChatMessage[]>>({});
  const [pendingSubmits, setPendingSubmits] = useState<PendingSubmissions>(readPendingSubmissions);
  const streamsRef = useRef(streams);
  const pendingSubmitsRef = useRef(pendingSubmits);
  const mountedRef = useRef(true);
  const managerRef = useRef<RunStreamManager | null>(null);
  streamsRef.current = streams;
  pendingSubmitsRef.current = pendingSubmits;

  const catalog = useSessionCatalog({
    onActiveRun: ensureStream,
    getActiveRun: activeRunForSession,
    onClearStream: clearSessionStream,
    onDeleteSession: handleDeletedSession,
  });
  const configController = useConfigController();
  const { sessions, sessionsRef, setSessions, selectedSessionId, selectedSessionIdRef } = catalog;
  const { detailsRef, setDetails } = catalog;

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
  }

  function updateStreamConnection(sessionId: string, runId: string, connection: ConnectionState): void {
    setStreams((current) => {
      const stream = current[sessionId];
      return stream?.runId === runId ? { ...current, [sessionId]: { ...stream, connection } } : current;
    });
  }

  function applyStreamEvent(sessionId: string, runId: string, eventName: string, event: AgentStreamEvent): void {
    setStreams((current) => {
      const stream = current[sessionId];
      return stream?.runId === runId
        ? { ...current, [sessionId]: reduceStreamEvent(stream, eventName, event) }
        : current;
    });
    if (eventName === 'message_delta' && event.deltaType === 'error') {
      pushToast({ variant: 'error', title: '模型响应中断', description: event.error ?? event.errorMessage ?? event.text ?? '请查看运行状态后重试' });
    }
  }

  function clearSessionStream(sessionId: string): void {
    setStreams((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  function setPendingSubmission(sessionId: string, submission: PendingSubmission | null): void {
    const next = { ...pendingSubmitsRef.current };
    if (submission) next[sessionId] = submission;
    else delete next[sessionId];
    pendingSubmitsRef.current = next;
    setPendingSubmits(next);
    if (Object.keys(next).length > 0) sessionStorageSet(PENDING_SUBMISSIONS_KEY, JSON.stringify(next));
    else sessionStorageRemove(PENDING_SUBMISSIONS_KEY);
  }

  function handleDeletedSession(sessionId: string): void {
    managerRef.current?.abortSession(sessionId);
    clearSessionStream(sessionId);
    setPendingSubmission(sessionId, null);
    setDrafts((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  async function completeRun(info: TerminalRunInfo, eventName: string, event: AgentStreamEvent): Promise<void> {
    const { sessionId, runId, abortRequested } = info;
    setSessions((current) => current.map((session) => session.sessionId === sessionId ? { ...session, activeRunId: null } : session));
    setDetails((current) => {
      const detail = current[sessionId];
      return detail ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    const loaded = await catalog.loadSession(sessionId, false, true);
    await Promise.all([catalog.loadTree(sessionId, false, true), catalog.loadSessions(false, true)]);
    if (!mountedRef.current) return;
    setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    setStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      if (loaded) {
        const next = { ...current };
        delete next[sessionId];
        return next;
      }
      return { ...current, [sessionId]: { ...stream, terminal: true, connection: 'error' } };
    });
    if (eventName === 'run_completed') {
      pushToast({ variant: 'success', title: '回复完成', description: '本次运行已保存到会话' });
    } else if (abortRequested || event.state?.toUpperCase().includes('ABORT')) {
      pushToast({ variant: 'info', title: '已停止当前运行', description: '输入区已恢复，可以继续发送或从历史节点分叉' });
    } else {
      pushToast({ variant: 'error', title: '运行失败', description: event.error ?? event.errorMessage ?? event.text ?? '请查看会话中的错误详情' });
    }
  }

  /** Non-retryable 4xx/409 ends SSE immediately and converges the UI onto authoritative history. */
  async function handleUnrecoverable(info: TerminalRunInfo, error: unknown): Promise<void> {
    const { sessionId, runId } = info;
    setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    setStreams((current) => {
      const stream = current[sessionId];
      return stream?.runId === runId ? { ...current, [sessionId]: { ...stream, terminal: true, connection: 'error', error: errorMessage(error) } } : current;
    });
    pushToast({ variant: 'error', title: '运行记录已结束或无法恢复', description: errorMessage(error) });
    await catalog.loadSession(sessionId, false, true);
    await Promise.all([catalog.loadTree(sessionId, false, true), catalog.loadSessions(false, true)]);
    if (!mountedRef.current) return;
    setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    setStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  function getRunManager(): RunStreamManager {
    if (!managerRef.current) {
      managerRef.current = new RunStreamManager({
        onConnection: updateStreamConnection,
        onEvent: applyStreamEvent,
        onTerminal: (info, eventName, event) => void completeRun(info, eventName, event),
        onDisconnect: (_info, error, lastSequence) => pushToast({
          variant: 'info',
          title: '实时连接中断',
          description: `${errorMessage(error)}，正在按 afterSequence=${lastSequence} 自动重连`,
        }),
        onReconnected: (_info, lastSequence) => pushToast({
          variant: 'success',
          title: '实时连接已恢复',
          description: `已从 afterSequence=${lastSequence} 继续接收事件`,
        }),
        onUnrecoverable: (info, error) => void handleUnrecoverable(info, error),
      });
    }
    return managerRef.current;
  }

  function ensureStream(sessionId: string, runId: string): void {
    const existing = streamsRef.current[sessionId];
    // A stale detail response must never replace a newer live run or resurrect a terminal one.
    if ((existing?.runId === runId && existing.terminal) || (existing && !existing.terminal && existing.runId !== runId)) return;
    setStreams((current) => {
      const stream = current[sessionId];
      const base = stream?.runId === runId ? stream : emptyStream(sessionId, runId);
      return { ...current, [sessionId]: { ...base, connection: 'connecting', terminal: false } };
    });
    getRunManager().ensure(sessionId, runId);
  }

  function activeRunForSession(sessionId: string): string | null {
    const stream = streamsRef.current[sessionId];
    if (stream && !stream.terminal) return stream.runId;
    return detailsRef.current[sessionId]?.activeRunId
      ?? sessionsRef.current.find((session) => session.sessionId === sessionId)?.activeRunId
      ?? null;
  }

  async function submit(text: string, mode: ComposerMode = 'steer'): Promise<boolean> {
    const normalized = text.trim();
    if (!normalized) return false;
    let sessionId = selectedSessionIdRef.current;
    const runningRunId = sessionId ? activeRunForSession(sessionId) : null;
    if (sessionId && runningRunId) {
      const runningSessionId = sessionId;
      try {
        ensureStream(runningSessionId, runningRunId);
        if (mode === 'steer') await api.steerRun(runningRunId, normalized);
        else await api.followUpRun(runningRunId, normalized);
        const optimistic: ChatMessage = {
          entryId: `local-${createOperationKey()}`,
          parentId: null,
          type: 'message',
          role: 'user',
          text: normalized,
          createdAt: new Date().toISOString(),
          pending: true,
        };
        setStreams((current) => {
          const stream = current[runningSessionId];
          return stream?.runId === runningRunId
            ? { ...current, [runningSessionId]: { ...stream, messages: [...stream.messages, optimistic] } }
            : current;
        });
        pushToast({
          variant: 'success',
          title: mode === 'steer' ? '即时引导已送达' : '已加入后续队列',
          description: mode === 'steer' ? '将在当前工具轮结束后注入' : '当前回复结束后继续执行',
        });
        return true;
      } catch (error) {
        notifyError(error);
        return false;
      }
    }

    if (!sessionId) {
      const created = await catalog.createSession(titleFromText(normalized));
      if (!created) return false;
      sessionId = created.sessionId;
    }
    const targetSessionId = sessionId;
    const existingPending = pendingSubmitsRef.current[targetSessionId];
    // Reuse the persisted key only for an identical retry so an ambiguous POST stays idempotent.
    const operationKey = existingPending && existingPending.text === normalized
      ? existingPending.operationKey
      : createOperationKey();
    setPendingSubmission(targetSessionId, { operationKey, text: normalized });
    const optimistic: ChatMessage = {
      entryId: `local-${operationKey}`,
      parentId: null,
      type: 'message',
      role: 'user',
      text: normalized,
      createdAt: new Date().toISOString(),
      pending: true,
    };
    setDrafts((current) => ({ ...current, [targetSessionId]: [...(current[targetSessionId] ?? []), optimistic] }));
    const removeOptimisticDraft = (): void => {
      setDrafts((current) => ({
        ...current,
        [targetSessionId]: (current[targetSessionId] ?? []).filter((message) => message.entryId !== optimistic.entryId),
      }));
    };
    try {
      const accepted = await api.createRun(targetSessionId, normalized, operationKey);
      setPendingSubmission(targetSessionId, null);
      setDrafts((current) => {
        const next = { ...current };
        delete next[targetSessionId];
        return next;
      });
      setSessions((current) => current.map((session) => session.sessionId === targetSessionId
        ? { ...session, activeRunId: accepted.runId, updatedAt: new Date().toISOString() }
        : session));
      setDetails((current) => {
        const detail = current[targetSessionId];
        return detail ? { ...current, [targetSessionId]: { ...detail, activeRunId: accepted.runId } } : current;
      });
      setStreams((current) => ({
        ...current,
        [targetSessionId]: { ...emptyStream(targetSessionId, accepted.runId), messages: [optimistic] },
      }));
      ensureStream(targetSessionId, accepted.runId);
      return true;
    } catch (error) {
      removeOptimisticDraft();
      const ambiguous = error instanceof ApiError && (error.status === 0 || error.status >= 500);
      if (!ambiguous) {
        setPendingSubmission(targetSessionId, null);
        notifyError(error);
        return false;
      }
      let recovered: SessionDetail | undefined;
      try {
        const refreshed = await api.getSession(targetSessionId);
        if (!mountedRef.current) return false;
        recovered = refreshed;
        setDetails((current) => ({ ...current, [targetSessionId]: refreshed }));
      } catch {
        // Verification itself can fail offline; keep the pending operation key for a safe retry.
      }
      if (recovered?.activeRunId) {
        const adoptedRunId = recovered.activeRunId;
        setPendingSubmission(targetSessionId, null);
        setDrafts((current) => {
          const next = { ...current };
          delete next[targetSessionId];
          return next;
        });
        setSessions((current) => current.map((session) => session.sessionId === targetSessionId
          ? { ...session, activeRunId: adoptedRunId, updatedAt: new Date().toISOString() }
          : session));
        setStreams((current) => ({
          ...current,
          [targetSessionId]: { ...emptyStream(targetSessionId, adoptedRunId), messages: [optimistic] },
        }));
        ensureStream(targetSessionId, adoptedRunId);
        void catalog.loadTree(targetSessionId, false, true);
        void catalog.loadSessions(false, true);
        pushToast({ variant: 'info', title: '已接管受理中的运行', description: '服务端已接受本次提交，正在继续接收实时事件' });
        return true;
      }
      pushToast({
        variant: 'error',
        title: errorTitle(error),
        description: `${errorMessage(error)}；输入内容已保留，再次发送相同内容会复用本次操作键`,
      });
      return false;
    }
  }

  async function abortRun(): Promise<void> {
    const sessionId = selectedSessionIdRef.current;
    const runId = sessionId ? activeRunForSession(sessionId) : null;
    if (!sessionId || !runId) return;
    managerRef.current?.markAbortRequested(runId);
    try {
      await api.abortRun(runId, '用户在 Agent Studio 中主动停止');
      pushToast({ variant: 'info', title: '停止请求已发送', description: '正在等待运行进入终态' });
    } catch (error) {
      notifyError(error);
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      managerRef.current?.abortAll();
    };
  }, []);

  const selectedSession = sessions.find((session) => session.sessionId === selectedSessionId);
  const detail = selectedSessionId ? catalog.details[selectedSessionId] : undefined;
  const tree = selectedSessionId ? catalog.trees[selectedSessionId] : undefined;
  const stream = selectedSessionId ? streams[selectedSessionId] : undefined;
  const liveStream = stream && !stream.terminal ? stream : undefined;
  const activeRunId = liveStream?.runId ?? detail?.activeRunId ?? selectedSession?.activeRunId ?? null;
  const messages = mergeMessages(detail?.messages ?? [], selectedSessionId ? drafts[selectedSessionId] ?? [] : [], stream?.messages ?? []);
  const value: StudioContextValue = {
    sessions,
    sessionsLoading: catalog.sessionsLoading,
    sessionsError: catalog.sessionsError,
    selectedSessionId,
    selectedSession,
    detail,
    tree,
    messages,
    detailLoading: selectedSessionId ? catalog.detailLoading[selectedSessionId] ?? false : false,
    treeLoading: selectedSessionId ? catalog.treeLoading[selectedSessionId] ?? false : false,
    detailError: selectedSessionId ? catalog.detailErrors[selectedSessionId] ?? null : null,
    treeError: selectedSessionId ? catalog.treeErrors[selectedSessionId] ?? null : null,
    ...configController,
    activeRunId,
    isRunning: Boolean(activeRunId),
    connection: stream?.connection ?? (activeRunId ? 'connecting' : 'idle'),
    streamError: stream?.error ?? null,
    pendingDraft: selectedSessionId ? pendingSubmits[selectedSessionId]?.text ?? null : null,
    selectSession: catalog.setSelectedSessionId,
    createSession: catalog.createSession,
    renameSession: catalog.renameSession,
    deleteSession: catalog.deleteSession,
    refreshSessions: async () => { await catalog.loadSessions(true); },
    refreshSession: async () => { if (selectedSessionId) await catalog.loadSession(selectedSessionId, true); },
    refreshTree: async () => { if (selectedSessionId) await catalog.loadTree(selectedSessionId, true); },
    submit,
    abortRun,
    branchTo: catalog.branchTo,
    compactSession: catalog.compactSession,
  };

  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>;
}

export function useStudio(): StudioContextValue {
  const context = useContext(StudioContext);
  if (!context) throw new Error('useStudio must be used inside StudioProvider');
  return context;
}
