import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, errorMessage, errorTitle } from '../lib/api';
import {
  APPROVAL_CONFLICT_MESSAGE,
  APPROVAL_EXPIRED_MESSAGE,
  OUTCOME_UNKNOWN_MESSAGE,
  isApprovalConflictError,
  isApprovalExpiredError,
  isOutcomeUnknownError,
} from '../lib/errorCodes.ts';
import { emptyStream, mergeMessages, reduceStreamEvent } from '../lib/stream';
import { lockBatchOutcomeUnknown, shouldApplyApprovalBatch } from '../lib/approvalBatchGuard.ts';
import { matchOperationKey } from '../lib/operationRecovery.ts';
import { createOperationKey, sessionStorageGet, sessionStorageRemove, sessionStorageSet, titleFromText } from '../lib/utils';
import type {
  AgentStreamEvent,
  ApprovalBatch,
  ApprovalDecision,
  AttachmentDraftController,
  ChatMessage,
  ChildRun,
  ComposerMode,
  ConfigTestResult,
  ConfigUpdate,
  ConnectionState,
  OutputContract,
  SessionDetail,
  SessionSummary,
  SessionTree,
  StreamState,
} from '../types';
import { useToast } from '../components/ui/ToastProvider';
import { RunStreamManager } from './runStreamManager';
import type { TerminalRunInfo } from './runStreamManager';
import { useAttachments } from './useAttachments';
import { useConfigController } from './useConfigController';
import { useSessionCatalog } from './useSessionCatalog';
import { BatchDecisionLocks } from './batchDecisionLock.ts';
import {
  bumpDraftRevision,
  currentDraftRevision,
  draftStorageKey,
  shouldClearDraftText,
  transferDraftRevision,
} from './draftRevisions.ts';

/** Optional per-submission overrides accepted by the composer; all fields fall back to store state. */
export interface StudioSubmitOptions {
  files?: File[];
  outputContractId?: string | null;
  outputStrategy?: string;
}

export interface StudioContextValue {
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
  suspendedRunId: string | null;
  isRunning: boolean;
  isWaitingApproval: boolean;
  pendingApproval: ApprovalBatch | null;
  connection: ConnectionState;
  streamError: string | null;
  correctionStatus: string | null;
  pendingDraft: string | null;
  /** Session-scoped composer draft text for the active session (P1-05). */
  draftText: string;
  setDraftText: (text: string) => void;
  outputContracts: OutputContract[];
  selectedOutputContractId: string | null;
  selectedOutputStrategy: string;
  setSelectedOutputContract: (contractId: string | null, strategy?: string) => void;
  attachments: AttachmentDraftController;
  children: ChildRun[];
  selectSession: (sessionId: string) => void;
  createSession: (title?: string) => Promise<SessionSummary | undefined>;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  deleteSession: (sessionId: string) => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  refreshSession: () => Promise<void>;
  refreshTree: () => Promise<void>;
  submit: (text: string, mode?: ComposerMode, options?: StudioSubmitOptions) => Promise<boolean>;
  submitApprovalDecision: (
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string,
    expectedSessionVersion?: number,
  ) => Promise<boolean>;
  resumeApprovalRun: (sessionId?: string, runId?: string) => Promise<boolean>;
  refreshApprovals: () => Promise<void>;
  spawnChild: (task: string, backgroundSummary?: string, inheritContext?: boolean) => Promise<ChildRun | undefined>;
  refreshChildren: (sessionId?: string, parentRunId?: string) => Promise<void>;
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
  fingerprint?: string;
  /** IDs of the staged attachments captured at submission time (P1-05). */
  submittedAttachmentIds?: string[];
}

type PendingSubmissions = Record<string, PendingSubmission>;

interface SessionRunIds {
  active: string | null;
  suspended: string | null;
}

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
      const candidate = value as { operationKey?: unknown; text?: unknown; fingerprint?: unknown };
      if (typeof candidate.operationKey === 'string' && candidate.operationKey && typeof candidate.text === 'string') {
        next[sessionId] = {
          operationKey: candidate.operationKey,
          text: candidate.text,
          ...(typeof candidate.fingerprint === 'string' ? { fingerprint: candidate.fingerprint } : {}),
        };
      }
    }
    return next;
  } catch {
    return {};
  }
}

/**
 * P1-05: restores session-scoped draft text from persisted pending submissions ONCE at mount
 * (reload recovery). Seeding reactively on every pendingDraft change would race the revision
 * guard and resurrect already-submitted text, so recovery is initialization-only.
 */
function initialDraftTexts(): Record<string, string> {
  const initial: Record<string, string> = {};
  for (const [sessionId, submission] of Object.entries(readPendingSubmissions())) {
    initial[draftStorageKey(sessionId)] = submission.text;
  }
  return initial;
}

function countPendingApprovals(batch: ApprovalBatch | null | undefined): number {
  if (!batch || !Array.isArray(batch.approvals)) return 0;
  return batch.approvals.filter((item) => item.status === 'PENDING').length;
}

function normalizeSessionDetail(detail: SessionDetail): SessionDetail {
  return {
    ...detail,
    activeRunId: detail.activeRunId ?? null,
    suspendedRunId: detail.suspendedRunId ?? null,
    runState: detail.runState ?? null,
    pendingApproval: detail.pendingApproval ?? null,
    streamEpoch: detail.streamEpoch ?? null,
    activeOperationKey: detail.activeOperationKey ?? null,
    messages: Array.isArray(detail.messages) ? detail.messages : [],
    children: Array.isArray(detail.children) ? detail.children : [],
  };
}

/** Identical text/file/contract retries reuse the persisted operation key; edited drafts get a new one. */
function submissionFingerprint(
  text: string,
  files: File[],
  contractId: string | null,
  strategy: string | undefined,
): string {
  const filePart = files.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join(',');
  return `${text}|${contractId ?? ''}|${strategy ?? ''}|${filePart}`;
}

function isApprovalConflictOrExpired(error: unknown): boolean {
  return isApprovalConflictError(error) || isApprovalExpiredError(error);
}

const StudioContext = createContext<StudioContextValue | null>(null);

/** Compose catalog/config hooks with the ephemeral run projection exposed to all views. */
export function StudioProvider({ children }: { children: ReactNode }) {
  const { pushToast } = useToast();
  const [streams, setStreamsState] = useState<Record<string, StreamState>>({});
  const streamsRef = useRef(streams);
  const [drafts, setDrafts] = useState<Record<string, ChatMessage[]>>({});
  const [pendingSubmits, setPendingSubmits] = useState<PendingSubmissions>(readPendingSubmissions);
  const pendingSubmitsRef = useRef(pendingSubmits);
  const mountedRef = useRef(true);
  const managerRef = useRef<RunStreamManager | null>(null);
  const runContractsRef = useRef<Record<string, string>>({});
  /** Per-session approval fetch generations; stale responses are dropped (P1-06). */
  const approvalSeqRef = useRef<Record<string, number>>({});
  /** Per-batch decision submission locks; serializes rapid multi-click approvals (P1-06). */
  const batchDecisionLocksRef = useRef<BatchDecisionLocks>(new BatchDecisionLocks());
  /** Monotonic per-session draft revisions; guards text settlement against newer edits (P1-05). */
  const draftRevisionsRef = useRef<Record<string, number>>({});
  /** Session-scoped composer text drafts keyed by sessionId (P1-05). */
  const [sessionDraftTexts, setSessionDraftTexts] = useState<Record<string, string>>(initialDraftTexts);
  const sessionDraftTextsRef = useRef<Record<string, string>>(initialDraftTexts());
  // Keep the state variable referenced so React re-renders consumers when drafts change.
  void sessionDraftTexts;
  const [outputContracts, setOutputContracts] = useState<OutputContract[]>([]);
  const [selectedOutputContractId, setSelectedOutputContractId] = useState<string | null>(null);
  const [selectedOutputStrategy, setSelectedOutputStrategy] = useState('AUTO');
  const selectedOutputContractIdRef = useRef(selectedOutputContractId);
  const selectedOutputStrategyRef = useRef(selectedOutputStrategy);
  selectedOutputContractIdRef.current = selectedOutputContractId;
  selectedOutputStrategyRef.current = selectedOutputStrategy;

  const catalog = useSessionCatalog({
    // P1-03: forward the authoritative detail epoch into the stream manager on recovery.
    onActiveRun: (sessionId, runId, streamEpoch) => ensureStream(sessionId, runId, { streamEpoch: streamEpoch ?? null }),
    getActiveRun: blockingRunForSession,
    onClearStream: clearSessionStream,
    onDeleteSession: handleDeletedSession,
  });
  const configController = useConfigController();
  const { sessions, sessionsRef, selectedSessionId, selectedSessionIdRef, detailsRef, setDetails } = catalog;
  const attachmentsController = useAttachments(selectedSessionId);

  function setSessionDraftText(sessionId: string | null, text: string): void {
    const key = draftStorageKey(sessionId);
    // P1-05: every edit bumps the monotonic revision so in-flight submissions can detect it.
    bumpDraftRevision(draftRevisionsRef.current, sessionId);
    const next = { ...sessionDraftTextsRef.current, [key]: text };
    sessionDraftTextsRef.current = next;
    setSessionDraftTexts(next);
  }

  /**
   * Moves a text draft when the first submission creates its session (mirrors
   * attachmentsController.transferDrafts). The CURRENT revision moves with the text: edits
   * made while createSession() was awaited therefore remain newer than the revision captured
   * at submit entry and cannot be cleared by that submission's acceptance (P1-05).
   */
  function transferSessionDraftText(fromSessionId: string | null, toSessionId: string): void {
    const fromKey = draftStorageKey(fromSessionId);
    const toKey = draftStorageKey(toSessionId);
    if (fromKey === toKey) return;
    const text = sessionDraftTextsRef.current[fromKey];
    if (text !== undefined) {
      const next = { ...sessionDraftTextsRef.current, [toKey]: text };
      delete next[fromKey];
      sessionDraftTextsRef.current = next;
      setSessionDraftTexts(next);
    }
    transferDraftRevision(draftRevisionsRef.current, fromSessionId, toSessionId);
  }

  function getSessionDraftText(sessionId: string | null): string {
    const key = sessionId ?? '__new__';
    return sessionDraftTextsRef.current[key] ?? '';
  }

  function clearSessionDraftText(sessionId: string | null): void {
    const key = sessionId ?? '__new__';
    if (!(key in sessionDraftTextsRef.current)) return;
    const next = { ...sessionDraftTextsRef.current };
    delete next[key];
    sessionDraftTextsRef.current = next;
    setSessionDraftTexts(next);
  }

  function notifyError(error: unknown): void {
    // B0400 (RUN_OUTCOME_UNKNOWN) gets a dedicated non-retryable warning BEFORE generic handling.
    if (isOutcomeUnknownError(error)) {
      pushToast({
        variant: 'error',
        title: '执行结果未知 — 需要人工核对',
        description: OUTCOME_UNKNOWN_MESSAGE,
      });
      return;
    }
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
  }

  function commitStreams(update: (current: Record<string, StreamState>) => Record<string, StreamState>): void {
    const next = update(streamsRef.current);
    if (next === streamsRef.current) return;
    streamsRef.current = next;
    setStreamsState(next);
  }

  function updateStreamConnection(sessionId: string, runId: string, connection: ConnectionState): void {
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId || stream.connection === connection) return current;
      return { ...current, [sessionId]: { ...stream, connection } };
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
    attachmentsController.clearSession(sessionId);
    setDrafts((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  function currentRunIdsForSession(sessionId: string): SessionRunIds {
    const stream = streamsRef.current[sessionId];
    const detail = detailsRef.current[sessionId];
    const summary = sessionsRef.current.find((session) => session.sessionId === sessionId);
    // P2-02: explicit presence check — an authoritative detail reporting null CLEARS obsolete
    // summary IDs; `??` coalescing would resurrect them.
    const detailActive = detail ? detail.activeRunId ?? null : summary?.activeRunId ?? null;
    const detailSuspended = detail ? detail.suspendedRunId ?? null : summary?.suspendedRunId ?? null;
    if (stream && !stream.terminal) {
      if (stream.suspended) return { active: null, suspended: stream.runId };
      return { active: stream.runId, suspended: detailSuspended };
    }
    return { active: detailActive, suspended: detailSuspended };
  }

  /** Branch/compact stay blocked while a run is either executing or waiting for approval. */
  function blockingRunForSession(sessionId: string): string | null {
    const runs = currentRunIdsForSession(sessionId);
    return runs.active ?? runs.suspended;
  }

  function syncSummaryFromDetail(sessionId: string, detail: SessionDetail): void {
    catalog.setSessions((current) => {
      let changed = false;
      const next = current.map((session) => {
        if (session.sessionId !== sessionId) return session;
        const merged: SessionSummary = {
          ...session,
          title: detail.title ?? session.title,
          version: detail.version ?? session.version,
          tipEntryId: detail.tipEntryId ?? session.tipEntryId,
          activeRunId: detail.activeRunId ?? null,
          suspendedRunId: detail.suspendedRunId ?? null,
          runState: detail.runState ?? session.runState ?? null,
          pendingApprovalCount: countPendingApprovals(detail.pendingApproval),
        };
        changed = true;
        return merged;
      });
      return changed ? next : current;
    });
  }

  /** Push one authoritative approval snapshot into detail, sidebar summary and the stream projection. */
  function applyAuthoritativeApproval(sessionId: string, batch: ApprovalBatch | null, clearStream = false): void {
    // P1-06: validate batch monotonicity (runId + batchId + batchVersion) BEFORE updating
    // detail, summary OR stream — an older response can never corrupt any projection.
    const currentDetailBatch = detailsRef.current[sessionId]?.pendingApproval ?? null;
    const currentStreamBatch = streamsRef.current[sessionId]?.pendingApproval ?? null;
    if (!shouldApplyApprovalBatch(currentDetailBatch, batch) || !shouldApplyApprovalBatch(currentStreamBatch, batch)) {
      return;
    }
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextSuspended = batch?.runId && !detail.suspendedRunId ? batch.runId : detail.suspendedRunId;
      const nextActive = batch?.runId && detail.activeRunId === batch.runId ? null : detail.activeRunId;
      if (
        (detail.pendingApproval ?? null) === batch
        && detail.suspendedRunId === nextSuspended
        && detail.activeRunId === nextActive
      ) return current;
      return {
        ...current,
        [sessionId]: {
          ...detail,
          activeRunId: nextActive ?? null,
          suspendedRunId: nextSuspended ?? null,
          pendingApproval: batch,
        },
      };
    });
    const count = countPendingApprovals(batch);
    catalog.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextSuspended = batch?.runId && !session.suspendedRunId ? batch.runId : session.suspendedRunId;
      const nextActive = batch?.runId && session.activeRunId === batch.runId ? null : session.activeRunId;
      if (
        (session.pendingApprovalCount ?? 0) === count
        && session.suspendedRunId === nextSuspended
        && session.activeRunId === nextActive
      ) return session;
      return {
        ...session,
        activeRunId: nextActive ?? null,
        suspendedRunId: nextSuspended ?? null,
        pendingApprovalCount: count,
      };
    }));
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream) return current;
      const currentBatch = stream.pendingApproval ?? null;
      if (!clearStream && batch === null && !stream.suspended && !stream.terminal) return current;
      // P1-06/P1-07: same monotonicity + fail-safe OUTCOME_UNKNOWN stickiness as the pre-guard.
      if (!shouldApplyApprovalBatch(currentBatch, batch)) return current;
      if (batch === null && currentBatch === null) return current;
      return { ...current, [sessionId]: { ...stream, pendingApproval: batch } };
    });
  }

  /**
   * P1-04/P1-07: immediately locks the local batch into OUTCOME_UNKNOWN on B0400 so every
   * Approve/Deny/Resume control disables before the authoritative reconciliation completes.
   */
  function lockOutcomeUnknownBatch(sessionId: string): void {
    const batch = streamsRef.current[sessionId]?.pendingApproval
      ?? detailsRef.current[sessionId]?.pendingApproval
      ?? null;
    if (!batch) return;
    applyAuthoritativeApproval(sessionId, lockBatchOutcomeUnknown(batch), true);
  }

  async function refreshSessionApprovals(sessionId: string, notify = false): Promise<void> {
    // Per-session generation guard: drop stale responses that arrive after a newer fetch (P1-06).
    const seq = (approvalSeqRef.current[sessionId] ?? 0) + 1;
    approvalSeqRef.current[sessionId] = seq;
    try {
      const status = await api.getPendingApprovals(sessionId);
      if (!mountedRef.current) return;
      if (seq !== approvalSeqRef.current[sessionId]) return; // stale
      const batch = status && typeof status === 'object' ? status.batch ?? null : null;
      applyAuthoritativeApproval(sessionId, batch, true);
    } catch (error) {
      if (seq !== approvalSeqRef.current[sessionId]) return; // stale
      if (notify) notifyError(error);
    }
  }

  /** Invalidates outstanding approval reads for a session before applying a mutation (P1-06). */
  function invalidateApprovalReads(sessionId: string): void {
    approvalSeqRef.current[sessionId] = (approvalSeqRef.current[sessionId] ?? 0) + 1;
  }

  /** Detach a stale suspended stream once authoritative detail says the wait ended. */
  function reconcileStreamWithDetail(sessionId: string, detail: SessionDetail | undefined): void {
    if (!detail) return;
    const stream = streamsRef.current[sessionId];
    if (!stream || stream.terminal || !stream.suspended) return;
    // P1-03: if session recovery reveals a streamEpoch mismatch against the stored cursor's
    // epoch, reset afterSequence to 0 and reconnect cleanly.
    const detailEpoch = detail.streamEpoch ?? null;
    if (detailEpoch && stream.streamEpoch && detailEpoch !== stream.streamEpoch) {
      // Epoch mismatch: force a clean reconnect from sequence 0 with the new epoch.
      ensureStream(sessionId, stream.runId, { streamEpoch: detailEpoch, allowResume: true });
      return;
    }
    const activeMatch = detail.activeRunId === stream.runId;
    const suspendedMatch = detail.suspendedRunId === stream.runId;
    if (activeMatch && !detail.suspendedRunId) {
      ensureStream(sessionId, stream.runId, {
        streamEpoch: detailEpoch ?? stream.streamEpoch,
        allowResume: true,
      });
    } else if (!activeMatch && !suspendedMatch && !detail.pendingApproval) {
      clearSessionStream(sessionId);
    }
  }

  async function refreshSessionSnapshot(sessionId: string): Promise<void> {
    await catalog.loadSession(sessionId, false, true);
    await refreshSessionApprovals(sessionId);
    await catalog.loadSessions(false, true);
    reconcileStreamWithDetail(sessionId, detailsRef.current[sessionId]);
  }

  function applyStreamEvent(sessionId: string, runId: string, eventName: string, event: AgentStreamEvent): void {
    let nextStream: StreamState | null = null;
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      const reduced = reduceStreamEvent(stream, eventName, event);
      if (reduced === stream) return current;
      nextStream = reduced;
      return { ...current, [sessionId]: reduced };
    });

    if (nextStream) {
      const reduced: StreamState = nextStream;
      if (eventName === 'approval_requested') {
        const batch = reduced.pendingApproval ?? null;
        if (batch) {
          catalog.setDetails((current) => {
            const detail = current[sessionId];
            return detail ? { ...current, [sessionId]: { ...detail, pendingApproval: batch } } : current;
          });
          const count = countPendingApprovals(batch);
          catalog.setSessions((current) => current.map((session) =>
            session.sessionId === sessionId ? { ...session, pendingApprovalCount: count } : session));
        }
      } else if (eventName === 'approval_resolved') {
        const batch = reduced.pendingApproval ?? null;
        if (batch) {
          catalog.setDetails((current) => {
            const detail = current[sessionId];
            return detail ? { ...current, [sessionId]: { ...detail, pendingApproval: batch } } : current;
          });
          const count = countPendingApprovals(batch);
          catalog.setSessions((current) => current.map((session) =>
            session.sessionId === sessionId ? { ...session, pendingApprovalCount: count } : session));
        } else {
          void refreshSessionApprovals(sessionId);
        }
      } else if (eventName === 'run_suspended') {
        catalog.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: detail.activeRunId === runId ? null : detail.activeRunId,
              suspendedRunId: runId,
              runState: 'WAITING_APPROVAL',
            },
          };
        });
        catalog.setSessions((current) => current.map((session) => {
          if (session.sessionId !== sessionId) return session;
          return {
            ...session,
            activeRunId: session.activeRunId === runId ? null : session.activeRunId,
            suspendedRunId: runId,
            runState: 'WAITING_APPROVAL',
          };
        }));
      } else if (eventName === 'run_resumed') {
        const nextState = event.state ?? 'RUNNING';
        catalog.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: runId,
              suspendedRunId: null,
              pendingApproval: null,
              runState: nextState,
            },
          };
        });
        catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? {
            ...session,
            activeRunId: runId,
            suspendedRunId: null,
            pendingApprovalCount: 0,
            runState: nextState,
          }
          : session));
      } else if (eventName === 'run_completed' || eventName === 'run_failed') {
        const nextState = eventName === 'run_completed' ? 'COMPLETED' : 'FAILED';
        catalog.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: detail.activeRunId === runId ? null : detail.activeRunId,
              suspendedRunId: detail.suspendedRunId === runId ? null : detail.suspendedRunId,
              pendingApproval: null,
              runState: nextState,
            },
          };
        });
        catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? {
            ...session,
            activeRunId: session.activeRunId === runId ? null : session.activeRunId,
            suspendedRunId: session.suspendedRunId === runId ? null : session.suspendedRunId,
            pendingApprovalCount: 0,
            runState: nextState,
          }
          : session));
      }
    }

    if (eventName === 'sub_run_ended') {
      void catalog.loadSession(sessionId, false, true);
    }
    if (eventName === 'message_delta' && event.deltaType === 'error') {
      pushToast({ variant: 'error', title: '模型响应中断', description: event.error ?? event.errorMessage ?? event.text ?? '请查看运行状态后重试' });
    }
  }

  function getRunManager(): RunStreamManager {
    if (!managerRef.current) {
      managerRef.current = new RunStreamManager({
        onConnection: updateStreamConnection,
        onEvent: applyStreamEvent,
        onTerminal: (info, eventName, event) => { void completeRun(info, eventName, event); },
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
        onUnrecoverable: (info, error) => { void handleUnrecoverable(info, error); },
        onSuspended: (sessionId, runId) => { void handleRunSuspended(sessionId, runId); },
        onEpochChange: (info) => { void refreshSessionSnapshot(info.sessionId); },
      });
    }
    return managerRef.current;
  }

  function ensureStream(
    sessionId: string,
    runId: string,
    options?: { streamEpoch?: string | null; allowResume?: boolean },
  ): void {
    const existing = streamsRef.current[sessionId];
    if (existing?.runId === runId && existing.terminal) return;
    if (existing && !existing.terminal && existing.runId === runId && !existing.suspended) {
      // Already streaming this run: keep its live connection state intact across snapshot refreshes.
      // P1-03: forward streamEpoch through EVERY ensure() branch — including this one — so the
      // accepted epoch is never dropped when an empty placeholder stream already exists.
      getRunManager().ensure(sessionId, runId, {
        streamEpoch: options?.streamEpoch ?? null,
        allowResume: options?.allowResume ?? true,
      });
      return;
    }
    if (existing && !existing.terminal && existing.runId !== runId && !existing.suspended) return;
    const base = existing?.runId === runId ? existing : emptyStream(sessionId, runId);
    const next: StreamState = {
      ...base,
      connection: 'connecting',
      terminal: false,
      suspended: false,
      error: null,
      ...(options?.streamEpoch ? { streamEpoch: options.streamEpoch } : {}),
    };
    commitStreams((current) => ({ ...current, [sessionId]: next }));
    getRunManager().ensure(sessionId, runId, {
      streamEpoch: options?.streamEpoch ?? null,
      allowResume: options?.allowResume ?? true,
    });
  }

  async function handleRunSuspended(sessionId: string, runId: string): Promise<void> {
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextActive = detail.activeRunId === runId ? null : detail.activeRunId;
      if (detail.suspendedRunId === runId && detail.activeRunId === nextActive && detail.runState === 'WAITING_APPROVAL') return current;
      return {
        ...current,
        [sessionId]: { ...detail, activeRunId: nextActive, suspendedRunId: runId, runState: 'WAITING_APPROVAL' },
      };
    });
    catalog.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextActive = session.activeRunId === runId ? null : session.activeRunId;
      if (session.suspendedRunId === runId && session.activeRunId === nextActive && session.runState === 'WAITING_APPROVAL') return session;
      return { ...session, activeRunId: nextActive, suspendedRunId: runId, runState: 'WAITING_APPROVAL' };
    }));
    await refreshSessionSnapshot(sessionId);
    if (!mountedRef.current) return;
    const detail = detailsRef.current[sessionId];
    if (detail?.pendingApproval || streamsRef.current[sessionId]?.pendingApproval) {
      pushToast({ variant: 'info', title: '等待你的审批', description: '运行已暂停，请在消息流的审批卡片中处理' });
    }
  }

  /** Refresh detail, approvals and sidebar summary after an epoch change, suspension or conflict. */
  async function completeRun(info: TerminalRunInfo, eventName: string, event: AgentStreamEvent): Promise<void> {
    const { sessionId, runId, abortRequested } = info;
    const requestedContract = runContractsRef.current[runId];
    delete runContractsRef.current[runId];
    catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    const loaded = await catalog.loadSession(sessionId, false, true);
    // P1-02: the backend durably populates `message.structuredOutput` on the exact finalEntryId.
    // Live enrichment is only a fallback for backends that have not yet projected it, and it
    // attaches ONLY on an exact finalEntryId match — positional "last assistant" guessing was
    // removed entirely because it could attach a result to another run or historical branch.
    if (loaded && requestedContract && eventName === 'run_completed' && mountedRef.current) {
      const detail = detailsRef.current[sessionId];
      const alreadyProjected = detail?.messages.some((m) => m.structuredOutput?.runId === runId) ?? false;
      if (!alreadyProjected) {
        try {
          const output = await api.getRunStructuredOutput(runId);
          if (mountedRef.current && output) {
            catalog.setDetails((current) => {
              const currentDetail = current[sessionId];
              if (!currentDetail) return current;
              if (currentDetail.messages.some((message) => message.structuredOutput?.runId === runId)) return current;
              // P1-02: exact finalEntryId match ONLY. When the backend omits finalEntryId (or the
              // entry is not in this snapshot), rely cleanly on loadSession's server-projected
              // MessageView.structuredOutput instead of guessing a position.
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
      catalog.loadTree(sessionId, false, true),
      catalog.loadSessions(false, true),
      refreshSessionApprovals(sessionId),
    ]);
    if (!mountedRef.current) return;
    catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    catalog.setDetails((current) => {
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
      return { ...current, [sessionId]: { ...stream, terminal: true, connection: 'error' } };
    });
    if (eventName === 'run_completed') {
      pushToast({ variant: 'success', title: '回复完成', description: '本次运行已保存到会话' });
    } else if (abortRequested || event.state?.toUpperCase().includes('ABORT') || event.state?.toUpperCase().includes('CANCEL')) {
      pushToast({ variant: 'info', title: '已停止当前运行', description: '输入区已恢复，可以继续发送或从历史节点分叉' });
    } else {
      pushToast({ variant: 'error', title: '运行失败', description: event.error ?? event.errorMessage ?? event.text ?? '请查看会话中的错误详情' });
    }
  }

  /** Non-retryable 4xx/409 ends SSE immediately and converges the UI onto authoritative history. */
  async function handleUnrecoverable(info: TerminalRunInfo, error: unknown): Promise<void> {
    const { sessionId, runId } = info;
    delete runContractsRef.current[runId];
    catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    commitStreams((current) => {
      const stream = current[sessionId];
      return stream?.runId === runId ? { ...current, [sessionId]: { ...stream, terminal: true, connection: 'error', error: errorMessage(error) } } : current;
    });
    pushToast({ variant: 'error', title: '运行记录已结束或无法恢复', description: errorMessage(error) });
    await catalog.loadSession(sessionId, false, true);
    await refreshSessionApprovals(sessionId);
    await Promise.all([catalog.loadTree(sessionId, false, true), catalog.loadSessions(false, true)]);
    if (!mountedRef.current) return;
    catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId && session.activeRunId === runId
      ? { ...session, activeRunId: null }
      : session));
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      return detail?.activeRunId === runId ? { ...current, [sessionId]: { ...detail, activeRunId: null } } : current;
    });
    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== runId) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  function selectOutputContract(contractId: string | null, strategy?: string): void {
    const normalizedId = contractId && contractId.trim() ? contractId.trim() : null;
    selectedOutputContractIdRef.current = normalizedId;
    setSelectedOutputContractId(normalizedId);
    if (strategy !== undefined) {
      const normalizedStrategy = strategy.trim() ? strategy.trim().toUpperCase() : 'AUTO';
      selectedOutputStrategyRef.current = normalizedStrategy;
      setSelectedOutputStrategy(normalizedStrategy);
    } else if (normalizedId === null) {
      selectedOutputStrategyRef.current = 'AUTO';
      setSelectedOutputStrategy('AUTO');
    }
  }

  async function submit(text: string, mode: ComposerMode = 'steer', options: StudioSubmitOptions = {}): Promise<boolean> {
    const normalized = text.trim();
    const sessionIdBefore = selectedSessionIdRef.current;
    // P1-05: capture BEFORE the first await in submit — including await createSession() for a
    // new session. If createSession maps the draft to a new bucket, any edit made during that
    // await carries a newer mapped revision and is preserved by the settlement guard.
    const submittedRevision = currentDraftRevision(draftRevisionsRef.current, sessionIdBefore);
    const selectedRuns = sessionIdBefore ? currentRunIdsForSession(sessionIdBefore) : { active: null, suspended: null };
    const staged = attachmentsController.getAttachments(sessionIdBefore);
    const explicitFiles = options.files;
    // Steer/follow-up endpoints are text-only, so staged drafts stay parked for the next new run.
    const files = explicitFiles ?? (selectedRuns.active ? [] : staged.map((item) => item.file));
    const hasFiles = files.length > 0;
    if (!normalized && !hasFiles) return false;

    if (selectedRuns.suspended) {
      pushToast({
        variant: 'info',
        title: '当前会话正在等待审批',
        description: '请先处理上方审批卡片或停止本次运行，再发送新消息',
      });
      return false;
    }

    if (sessionIdBefore && selectedRuns.active) {
      if (hasFiles) {
        pushToast({
          variant: 'info',
          title: '运行中暂不支持附件',
          description: '请等待当前回复结束后再发送附件或结构化输出请求',
        });
        return false;
      }
      if (!normalized) return false;
      const runningSessionId = sessionIdBefore;
      const runningRunId = selectedRuns.active;
      try {
        ensureStream(runningSessionId, runningRunId);
        if (mode === 'steer') await api.steerRun(runningRunId, normalized);
        else await api.followUpRun(runningRunId, normalized);
        if (shouldClearDraftText(draftRevisionsRef.current, runningSessionId, submittedRevision)) {
          clearSessionDraftText(runningSessionId);
        }
        const optimistic: ChatMessage = {
          entryId: `local-${createOperationKey()}`,
          parentId: null,
          type: 'message',
          role: 'user',
          text: normalized,
          createdAt: new Date().toISOString(),
          pending: true,
        };
        commitStreams((current) => {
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

    let targetSessionId = sessionIdBefore;
    if (!targetSessionId) {
      const fallbackTitle = normalized
        ? titleFromText(normalized)
        : files[0]?.name
          ? titleFromText(files[0].name)
          : undefined;
      const created = await catalog.createSession(fallbackTitle);
      if (!created) return false;
      targetSessionId = created.sessionId;
      attachmentsController.transferDrafts(sessionIdBefore, targetSessionId);
      // P1-05: move the text draft into the new session bucket as well, so revision-guarded
      // settlement targets the same draft the composer reads (and __new__ never resurrects it).
      transferSessionDraftText(sessionIdBefore, targetSessionId);
    }
    const effectiveTarget = targetSessionId;

    const contractInput = options.outputContractId !== undefined
      ? options.outputContractId
      : selectedOutputContractIdRef.current;
    const contractId = contractInput && contractInput.trim() ? contractInput.trim() : null;
    const rawStrategy = options.outputStrategy ?? selectedOutputStrategyRef.current;
    const strategy = contractId
      ? rawStrategy && rawStrategy.trim() ? rawStrategy.trim().toUpperCase() : 'AUTO'
      : undefined;
    const fingerprint = submissionFingerprint(normalized, files, contractId, strategy);

    const usedStagedAttachments = explicitFiles === undefined
      || (
        staged.length > 0
        && explicitFiles.length === staged.length
        && explicitFiles.every((file, index) => file === staged[index].file)
      );
    // P1-05: capture the exact staged attachment IDs at submission time so the provider can
    // remove ONLY those IDs on success, preserving files added while the request was in flight.
    const submittedAttachmentIds = usedStagedAttachments ? staged.map((item) => item.id) : [];

    const existingPending = pendingSubmitsRef.current[effectiveTarget];
    // Reuse the persisted key only for an identical retry so an ambiguous POST stays idempotent.
    const operationKey = existingPending
      && existingPending.text === normalized
      && (!existingPending.fingerprint || existingPending.fingerprint === fingerprint)
      ? existingPending.operationKey
      : createOperationKey();
    setPendingSubmission(effectiveTarget, { operationKey, text: normalized, fingerprint, submittedAttachmentIds });
    const optimistic: ChatMessage = {
      entryId: `local-${operationKey}`,
      parentId: null,
      type: 'message',
      role: 'user',
      text: normalized,
      createdAt: new Date().toISOString(),
      pending: true,
    };
    setDrafts((current) => ({ ...current, [effectiveTarget]: [...(current[effectiveTarget] ?? []), optimistic] }));
    const removeOptimisticDraft = (): void => {
      setDrafts((current) => ({
        ...current,
        [effectiveTarget]: (current[effectiveTarget] ?? []).filter((message) => message.entryId !== optimistic.entryId),
      }));
    };
    try {
      const accepted = await api.startRun(effectiveTarget, {
        ...(normalized ? { text: normalized } : {}),
        operationKey,
        ...(contractId ? { outputContractId: contractId, outputStrategy: strategy } : {}),
        ...(hasFiles ? { files } : {}),
      });
      setPendingSubmission(effectiveTarget, null);
      setDrafts((current) => {
        if (!(effectiveTarget in current)) return current;
        const next = { ...current };
        delete next[effectiveTarget];
        return next;
      });
      // P1-05: StudioProvider is the SOLE owner of attachment settlement. Remove ONLY the
      // submitted IDs from the effectiveTarget session, preserving files added mid-flight.
      if (submittedAttachmentIds.length > 0) {
        attachmentsController.removeAttachmentsByIds(effectiveTarget, submittedAttachmentIds);
      }
      // P1-05: clear the session-scoped text draft on confirmed acceptance ONLY when no newer
      // text was typed while the request was in flight.
      if (shouldClearDraftText(draftRevisionsRef.current, effectiveTarget, submittedRevision)) {
        clearSessionDraftText(effectiveTarget);
      }
      if (contractId) runContractsRef.current[accepted.runId] = contractId;
      const acceptedState = accepted.state ?? 'RUNNING';
      catalog.setSessions((current) => current.map((session) => session.sessionId === effectiveTarget
        ? {
          ...session,
          activeRunId: accepted.runId,
          suspendedRunId: null,
          runState: acceptedState,
          updatedAt: new Date().toISOString(),
        }
        : session));
      catalog.setDetails((current) => {
        const detail = current[effectiveTarget];
        return detail
          ? {
            ...current,
            [effectiveTarget]: {
              ...detail,
              activeRunId: accepted.runId,
              suspendedRunId: null,
              runState: acceptedState,
              pendingApproval: null,
            },
          }
          : current;
      });
      commitStreams((current) => ({
        ...current,
        [effectiveTarget]: { ...emptyStream(effectiveTarget, accepted.runId), messages: [optimistic] },
      }));
      ensureStream(effectiveTarget, accepted.runId, {
        streamEpoch: accepted.streamEpoch ?? null,
        allowResume: true,
      });
      return true;
    } catch (error) {
      removeOptimisticDraft();
      // B0400 (RUN_OUTCOME_UNKNOWN) is never an "ambiguous retry" — it means the server cannot
      // confirm the side effect. Show the dedicated warning and preserve the draft for manual
      // reconciliation. NEVER auto-retry.
      if (isOutcomeUnknownError(error)) {
        notifyError(error);
        return false;
      }
      const ambiguous = error instanceof ApiError && (error.status === 0 || error.status >= 500);
      if (!ambiguous) {
        setPendingSubmission(effectiveTarget, null);
        notifyError(error);
        return false;
      }
      // P1-08: after an ambiguous network/5xx failure, verify recovery via lookupOperation.
      // ONLY adopt the run when the server confirms that exact operationKey was accepted.
      // An unrelated active run must NOT be adopted.
      let confirmedOperation: { runId: string; state: string; streamEpoch?: string | null } | null = null;
      try {
        const operation = await api.lookupOperation(effectiveTarget, operationKey);
        // P1-08: adopt the run ONLY when the returned operationKey equals the submitted key —
        // a non-null response for a different operation must never be adopted.
        const matched = matchOperationKey(operation, operationKey);
        if (mountedRef.current && matched) {
          confirmedOperation = {
            runId: matched.runId,
            state: matched.state,
            streamEpoch: matched.streamEpoch ?? null,
          };
        }
      } catch {
        // Lookup itself can fail offline; fall through to detail-based verification.
      }
      let recovered: SessionDetail | undefined;
      try {
        const refreshed = normalizeSessionDetail(await api.getSession(effectiveTarget));
        if (!mountedRef.current) return false;
        recovered = refreshed;
        setDetails((current) => ({ ...current, [effectiveTarget]: refreshed }));
        syncSummaryFromDetail(effectiveTarget, refreshed);
        // Also accept when the detail's activeOperationKey matches our pending key.
        if (!confirmedOperation && refreshed.activeOperationKey === operationKey && refreshed.activeRunId) {
          confirmedOperation = {
            runId: refreshed.activeRunId,
            state: refreshed.runState ?? 'RUNNING',
            streamEpoch: refreshed.streamEpoch ?? null,
          };
        }
      } catch {
        // Verification itself can fail offline; keep the pending operation key for a safe retry.
      }
      void recovered;
      if (confirmedOperation) {
        const adoptedRunId = confirmedOperation.runId;
        const adoptedState = confirmedOperation.state ?? 'RUNNING';
        const adoptedSuspended = adoptedState === 'WAITING_APPROVAL' || adoptedState === 'SUSPENDED';
        setPendingSubmission(effectiveTarget, null);
        setDrafts((current) => {
          if (!(effectiveTarget in current)) return current;
          const next = { ...current };
          delete next[effectiveTarget];
          return next;
        });
        // P1-05: remove only the submitted attachment IDs, preserving files added mid-flight.
        if (submittedAttachmentIds.length > 0) {
          attachmentsController.removeAttachmentsByIds(effectiveTarget, submittedAttachmentIds);
        }
        // P1-05: same revision guard as the direct-acceptance path.
        if (shouldClearDraftText(draftRevisionsRef.current, effectiveTarget, submittedRevision)) {
          clearSessionDraftText(effectiveTarget);
        }
        if (contractId) runContractsRef.current[adoptedRunId] = contractId;
        catalog.setSessions((current) => current.map((session) => session.sessionId === effectiveTarget
          ? {
            ...session,
            activeRunId: adoptedSuspended ? null : adoptedRunId,
            suspendedRunId: adoptedSuspended ? adoptedRunId : null,
            runState: adoptedState,
            updatedAt: new Date().toISOString(),
          }
          : session));
        if (adoptedSuspended) {
          const currentStream = streamsRef.current[effectiveTarget];
          const base = currentStream?.runId === adoptedRunId ? currentStream : emptyStream(effectiveTarget, adoptedRunId, 'closed');
          commitStreams((current) => ({
            ...current,
            [effectiveTarget]: {
              ...base,
              messages: base.messages.length > 0 ? base.messages : [optimistic],
              suspended: true,
              connection: 'closed',
              terminal: false,
            },
          }));
          void refreshSessionSnapshot(effectiveTarget);
          pushToast({ variant: 'info', title: '已确认并接管等待审批的运行', description: '服务端已确认受理本次提交（操作键匹配），正在刷新审批状态' });
        } else {
          commitStreams((current) => ({
            ...current,
            [effectiveTarget]: { ...emptyStream(effectiveTarget, adoptedRunId), messages: [optimistic] },
          }));
          ensureStream(effectiveTarget, adoptedRunId, {
            streamEpoch: confirmedOperation.streamEpoch ?? null,
            allowResume: true,
          });
          void catalog.loadTree(effectiveTarget, false, true);
          void catalog.loadSessions(false, true);
          pushToast({ variant: 'info', title: '已确认并接管受理中的运行', description: '服务端已确认受理本次提交（操作键匹配），正在继续接收实时事件' });
        }
        return true;
      }
      // Not confirmed: preserve the draft & operationKey so the user can safely retry idempotently.
      pushToast({
        variant: 'error',
        title: errorTitle(error),
        description: `${errorMessage(error)}；输入内容已保留，再次发送相同内容会复用本次操作键`,
      });
      return false;
    }
  }

  /** Applies one human approval decision; conflicts and expiry refresh the authoritative batch. */
  async function submitApprovalDecision(
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string,
    expectedSessionVersion?: number,
  ): Promise<boolean> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return false;
    const detail = detailsRef.current[sessionId];
    const stream = streamsRef.current[sessionId];
    const pending = stream?.pendingApproval ?? detail?.pendingApproval ?? null;
    const batchKey = pending ? `${sessionId}:${pending.runId}:${pending.batchId}` : `${sessionId}:${approvalId}`;

    // P1-06: serialize decision submissions per batch — rapid multi-click approvals must never
    // collide on optimistic expectedSessionVersion. The lock map deletes an entry ONLY when the
    // finishing request still owns it, so a queued successor's lock is never removed early.
    return batchDecisionLocksRef.current.run(batchKey, async () => {
    try {
      // Re-read state after acquiring the lock — a prior decision may have changed the version.
      const currentDetail = detailsRef.current[sessionId];
      const currentStream = streamsRef.current[sessionId];
      const currentPending = currentStream?.pendingApproval ?? currentDetail?.pendingApproval ?? null;
      const version = typeof expectedSessionVersion === 'number' && Number.isFinite(expectedSessionVersion)
        ? expectedSessionVersion
        : currentPending?.expectedSessionVersion ?? currentDetail?.version;
      if (typeof version !== 'number' || !Number.isFinite(version)) {
        await refreshSessionSnapshot(sessionId);
        if (!mountedRef.current) return false;
        pushToast({ variant: 'info', title: '正在同步审批状态', description: '已刷新会话快照，请再次确认本次审批' });
        return false;
      }
      // Invalidate outstanding approval reads before the mutation (P1-06).
      invalidateApprovalReads(sessionId);
      const trimmedReason = reason?.trim();
      const response = await api.submitApprovalDecision(sessionId, approvalId, {
        expectedSessionVersion: version,
        decision,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      });
      if (!mountedRef.current) return false;
      const runId = response?.runId ?? currentPending?.runId ?? null;
      if (response?.resumed === true && runId) {
        const resumedState = response.state && response.state !== 'WAITING_APPROVAL' ? response.state : 'RUNNING';
        markRunResumed(sessionId, runId, resumedState, response.streamEpoch ?? null);
        pushToast({
          variant: 'success',
          title: decision === 'APPROVE' ? '已批准并恢复运行' : '已拒绝并恢复运行',
          description: `已恢复同一运行 ${runId}`,
        });
        return true;
      }
      applyAuthoritativeApproval(sessionId, response?.batch ?? null, true);
      await refreshSessionSnapshot(sessionId);
      if (!mountedRef.current) return true;
      const remaining = response?.batch ? countPendingApprovals(response.batch) : 0;
      pushToast({
        variant: 'success',
        title: '审批决定已记录',
        description: remaining > 0 ? `本批次还有 ${remaining} 项待处理` : decision === 'DENY' ? '已拒绝该操作' : '已批准该操作',
      });
      return true;
    } catch (error) {
      if (!mountedRef.current) return false;
      // P1-07/P1-04: handle B0400 (RUN_OUTCOME_UNKNOWN) BEFORE generic 409 conflict handling.
      if (isOutcomeUnknownError(error)) {
        // 1) Lock the batch locally IMMEDIATELY — all Approve/Deny/Resume controls disable.
        lockOutcomeUnknownBatch(sessionId);
        // 2) Show the non-retryable manual-reconciliation warning.
        pushToast({
          variant: 'error',
          title: '执行结果未知 — 需要人工核对',
          description: OUTCOME_UNKNOWN_MESSAGE,
        });
        // 3) Reconcile authoritative state (detail + approvals + summary).
        await refreshSessionSnapshot(sessionId);
        return false;
      }
      if (isApprovalConflictOrExpired(error)) {
        invalidateApprovalReads(sessionId);
        applyAuthoritativeApproval(sessionId, null, true);
        await refreshSessionSnapshot(sessionId);
        if (!mountedRef.current) return false;
        const expired = isApprovalExpiredError(error);
        pushToast({
          variant: 'info',
          title: expired ? '审批已过期' : '审批状态已变化',
          description: expired ? APPROVAL_EXPIRED_MESSAGE : APPROVAL_CONFLICT_MESSAGE,
        });
        return false;
      }
      notifyError(error);
      return false;
    }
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
        suspended: false,
        pendingApproval: null,
        error: null,
      },
    }));
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      return detail
        ? {
          ...current,
          [sessionId]: {
            ...detail,
            activeRunId: runId,
            suspendedRunId: null,
            pendingApproval: null,
            runState: state,
          },
        }
        : current;
    });
    catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId
      ? {
        ...session,
        activeRunId: runId,
        suspendedRunId: null,
        pendingApprovalCount: 0,
        runState: state,
        updatedAt: new Date().toISOString(),
      }
      : session));
    getRunManager().resume(sessionId, runId, streamEpoch ?? null);
  }

  /** Explicit resume endpoint for a waiting run whose approval batch is already decided. */
  async function resumeApprovalRun(sessionIdParam?: string, runIdParam?: string): Promise<boolean> {
    const sessionId = sessionIdParam ?? selectedSessionIdRef.current;
    if (!sessionId) return false;
    const runs = currentRunIdsForSession(sessionId);
    const detail = detailsRef.current[sessionId];
    const stream = streamsRef.current[sessionId];
    const runId = runIdParam
      ?? runs.suspended
      ?? detail?.suspendedRunId
      ?? (stream?.suspended ? stream.runId : null)
      ?? (stream?.pendingApproval ?? detail?.pendingApproval)?.runId
      ?? null;
    if (!runId) return false;
    // Guard: never resume an OUTCOME_UNKNOWN batch — the side effect may have already occurred.
    const batch = stream?.pendingApproval ?? detail?.pendingApproval ?? null;
    if (batch?.state === 'OUTCOME_UNKNOWN') {
      pushToast({
        variant: 'error',
        title: '执行结果未知 — 禁止恢复',
        description: OUTCOME_UNKNOWN_MESSAGE,
      });
      return false;
    }
    invalidateApprovalReads(sessionId);
    try {
      const accepted = await api.resumeRun(sessionId, runId);
      if (!mountedRef.current) return false;
      const resumedId = accepted?.runId ?? runId;
      markRunResumed(sessionId, resumedId, accepted?.state ?? 'RUNNING', accepted?.streamEpoch ?? null);
      pushToast({ variant: 'success', title: '已恢复运行', description: `运行 ${resumedId} 已继续执行` });
      return true;
    } catch (error) {
      if (!mountedRef.current) return false;
      if (isOutcomeUnknownError(error)) {
        // P1-04/P1-07: same immediate local lock + warning + authoritative reconciliation as
        // the decision path, so a READY batch can never keep an enabled Resume button.
        lockOutcomeUnknownBatch(sessionId);
        pushToast({
          variant: 'error',
          title: '执行结果未知 — 需要人工核对',
          description: OUTCOME_UNKNOWN_MESSAGE,
        });
        await refreshSessionSnapshot(sessionId);
        return false;
      }
      if (isApprovalConflictOrExpired(error)) {
        invalidateApprovalReads(sessionId);
        await refreshSessionSnapshot(sessionId);
        if (!mountedRef.current) return false;
        pushToast({ variant: 'info', title: '运行状态已变化', description: '已刷新最新会话与审批状态' });
        return false;
      }
      notifyError(error);
      return false;
    }
  }

  async function refreshApprovals(): Promise<void> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return;
    await refreshSessionSnapshot(sessionId);
  }

  async function spawnChild(task: string, backgroundSummary?: string, inheritContext = true): Promise<ChildRun | undefined> {
    const sessionId = selectedSessionIdRef.current;
    const trimmedTask = task.trim();
    if (!sessionId) {
      pushToast({ variant: 'info', title: '请先选择会话', description: '选择或创建一个会话后再派生子任务' });
      return undefined;
    }
    if (!trimmedTask) return undefined;
    const runs = currentRunIdsForSession(sessionId);
    const detail = detailsRef.current[sessionId];
    const lastChild = detail?.children?.[(detail.children?.length ?? 0) - 1];
    const parentRunId = runs.active
      ?? runs.suspended
      ?? detail?.activeRunId
      ?? detail?.suspendedRunId
      ?? lastChild?.parentRunId
      ?? null;
    if (!parentRunId) {
      pushToast({ variant: 'info', title: '暂无可派生子任务的运行', description: '请先发送消息或等待审批运行启动后再创建子任务' });
      return undefined;
    }
    try {
      const child = await api.spawnChildRun(parentRunId, {
        sessionId,
        task: trimmedTask,
        ...(backgroundSummary?.trim() ? { backgroundSummary: backgroundSummary.trim() } : {}),
        inheritContext,
      });
      if (!mountedRef.current) return child;
      await catalog.loadSession(sessionId, false, true);
      catalog.setDetails((current) => {
        const currentDetail = current[sessionId];
        if (!currentDetail) return current;
        const existing = currentDetail.children ?? [];
        if (existing.some((item) => item.childRunId === child.childRunId && item.parentRunId === child.parentRunId)) return current;
        return { ...current, [sessionId]: { ...currentDetail, children: [...existing, child] } };
      });
      await catalog.loadSessions(false, true);
      pushToast({
        variant: 'success',
        title: '子任务已创建',
        description: `${child.title || trimmedTask}${child.childRunId ? ` · ${child.childRunId}` : ''}`,
      });
      return child;
    } catch (error) {
      notifyError(error);
      return undefined;
    }
  }

  async function refreshChildren(sessionIdParam?: string, parentRunIdParam?: string): Promise<void> {
    const sessionId = sessionIdParam ?? selectedSessionIdRef.current;
    if (!sessionId) return;
    await catalog.loadSession(sessionId, false, true);
    const detail = detailsRef.current[sessionId];
    const runs = currentRunIdsForSession(sessionId);
    const lastChild = detail?.children?.[(detail.children?.length ?? 0) - 1];
    // P2-06: keep explicit parent-run selection — prefer the caller-provided parentRunId,
    // then the active/suspended run, then the last child's parent (never a historical fallback).
    const parentRunId = parentRunIdParam
      ?? runs.active
      ?? runs.suspended
      ?? detail?.activeRunId
      ?? detail?.suspendedRunId
      ?? lastChild?.parentRunId
      ?? null;
    if (parentRunId) {
      try {
        const remote = await api.listChildRuns(parentRunId, sessionId);
        if (mountedRef.current && Array.isArray(remote)) {
          catalog.setDetails((current) => {
            const currentDetail = current[sessionId];
            if (!currentDetail) return current;
            const others = (currentDetail.children ?? []).filter((item) => item.parentRunId !== parentRunId);
            return { ...current, [sessionId]: { ...currentDetail, children: [...others, ...remote] } };
          });
        }
      } catch {
        // SessionDetail.children remains the authoritative fallback projection.
      }
    }
    await catalog.loadSessions(false, true);
  }

  async function abortRun(): Promise<void> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return;
    const runs = currentRunIdsForSession(sessionId);
    const runId = runs.active ?? runs.suspended;
    if (!runId) return;
    const wasSuspended = !runs.active && Boolean(runs.suspended);
    managerRef.current?.markAbortRequested(runId);
    try {
      await api.abortRun(runId, '用户在 Agent Studio 中主动停止');
      if (wasSuspended) {
        // Suspended runs intentionally have no live SSE; refresh so abort settlement converges.
        await refreshSessionSnapshot(sessionId);
      }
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
      runContractsRef.current = {};
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadContracts = async (): Promise<void> => {
      const [contractsResult, capabilitiesResult] = await Promise.allSettled([
        api.getOutputContracts(),
        api.getCapabilities(),
      ]);
      if (cancelled) return;
      if (contractsResult.status === 'fulfilled' && Array.isArray(contractsResult.value)) {
        setOutputContracts(contractsResult.value);
        return;
      }
      if (capabilitiesResult.status === 'fulfilled' && Array.isArray(capabilitiesResult.value?.outputContracts)) {
        setOutputContracts(capabilitiesResult.value.outputContracts ?? []);
      }
    };
    void loadContracts();
    return () => { cancelled = true; };
  }, []);

  const selectedSession = sessions.find((session) => session.sessionId === selectedSessionId);
  const detail = selectedSessionId ? catalog.details[selectedSessionId] : undefined;
  const tree = selectedSessionId ? catalog.trees[selectedSessionId] : undefined;
  const stream = selectedSessionId ? streams[selectedSessionId] : undefined;
  const liveStream = stream && !stream.terminal ? stream : undefined;
  // P2-02: explicit presence checks — authoritative null in detail ALWAYS clears obsolete
  // summary values instead of being coalesced away by `??`.
  const detailSuspendedId = detail ? detail.suspendedRunId ?? null : selectedSession?.suspendedRunId ?? null;
  const suspendedRunId = liveStream?.suspended
    ? liveStream.runId
    : liveStream && liveStream.runId === detailSuspendedId
      ? null
      : detailSuspendedId;
  const activeRunId = liveStream
    ? (liveStream.suspended ? null : liveStream.runId)
    : (detail ? detail.activeRunId ?? null : selectedSession?.activeRunId ?? null);
  const pendingApproval = liveStream?.pendingApproval ?? detail?.pendingApproval ?? null;
  const isWaitingApproval = Boolean(pendingApproval) || Boolean(suspendedRunId);
  const messages = mergeMessages(
    detail?.messages ?? [],
    selectedSessionId ? drafts[selectedSessionId] ?? [] : [],
    stream?.messages ?? [],
  );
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
    suspendedRunId,
    isRunning: Boolean(activeRunId),
    isWaitingApproval,
    pendingApproval,
    connection: stream?.connection ?? (activeRunId ? 'connecting' : 'idle'),
    streamError: stream?.error ?? null,
    correctionStatus: liveStream?.correctionStatus ?? null,
    pendingDraft: selectedSessionId ? pendingSubmits[selectedSessionId]?.text ?? null : null,
    draftText: getSessionDraftText(selectedSessionId),
    setDraftText: (text: string) => setSessionDraftText(selectedSessionId, text),
    outputContracts,
    selectedOutputContractId,
    selectedOutputStrategy,
    setSelectedOutputContract: selectOutputContract,
    attachments: attachmentsController,
    children: detail?.children ?? [],
    selectSession: catalog.setSelectedSessionId,
    createSession: catalog.createSession,
    renameSession: catalog.renameSession,
    deleteSession: catalog.deleteSession,
    refreshSessions: async () => {
      await catalog.loadSessions(true);
      const sessionId = selectedSessionIdRef.current;
      if (sessionId) await refreshSessionSnapshot(sessionId);
    },
    refreshSession: async () => {
      const sessionId = selectedSessionIdRef.current;
      if (!sessionId) return;
      await catalog.loadSession(sessionId, true);
      await refreshSessionApprovals(sessionId);
    },
    refreshTree: async () => { if (selectedSessionId) await catalog.loadTree(selectedSessionId, true); },
    submit,
    submitApprovalDecision,
    resumeApprovalRun,
    refreshApprovals,
    spawnChild,
    refreshChildren,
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
