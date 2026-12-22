import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError, api, errorMessage, errorTitle } from '../lib/api';
import {
  ADMISSION_OUTCOME_UNKNOWN_MESSAGE,
  OUTCOME_UNKNOWN_MESSAGE,
  isAdmissionOutcomeUnknownError,
  isOutcomeUnknownError,
} from '../lib/errorCodes.ts';
import { emptyStream, mergeMessages, reduceStreamEvent } from '../lib/stream';
import { createAcceptedRunSnapshot, reduceRunEvent } from './runReducer.ts';
import { normalizeDualCursor } from '../lib/dualCursor.ts';
import { deriveRunInteractionState, isSubscribableRunState } from '../lib/runInteractionState.ts';
import type { RunInteractionState } from '../lib/runInteractionState.ts';
import { compactionSavedPercent, formatTokensCompact, mergeContextUsagePayload } from '../lib/contextBudget';
import { matchOperationKey } from '../lib/operationRecovery.ts';
import { submissionFingerprint } from '../lib/attachmentFingerprint.ts';
import { resolveDelegationParentRunId, resolveOptimisticEligibleParentRunId } from '../lib/eligibleParentRun.ts';
import { createOperationKey, sessionStorageRemove, sessionStorageSet, titleFromText } from '../lib/utils';
import type {
  AgentStreamEvent,
  ApprovalBatch,
  AttachmentDraftController,
  ChatMessage,
  ChildRun,
  ComposerMode,
  ConfigTestResult,
  ConfigUpdate,
  ConnectionState,
  LoopGuardNotice,
  OutcomeDispositionRequest,
  OutputContract,
  ProfileSummary,
  RunBudgetView,
  RunSnapshot,
  SessionContextUsage,
  SessionDetail,
  SessionSummary,
  SessionTree,
  StreamState,
  SuspensionBatch,
  SuspensionSubmitRequest,
  UnknownOutcome,
  WaitChildrenResponse,
} from '../types';
import { useToast } from '../components/ui/ToastProvider';
import { RunStreamManager } from './runStreamManager';
import type { TerminalRunInfo } from './runStreamManager';
import { useAttachments } from './useAttachments';
import { useConfigController } from './useConfigController';
import { useSessionCatalog } from './useSessionCatalog';
import {
  bumpDraftRevision,
  currentDraftRevision,
  draftStorageKey,
  shouldClearDraftText,
  transferDraftRevision,
} from './draftRevisions.ts';
import {
  PENDING_SUBMISSIONS_KEY,
  clearPendingSubmissionsForSession,
  computeUsedStagedAttachments,
  getPendingSubmission,
  initialDraftTexts,
  readPendingSubmissions,
  selectSubmissionFiles,
  setPendingSubmission as setPendingSubmissionSlot,
  settleableAttachmentIds,
  shouldSettleDraftText,
} from './submissionOwnership.ts';
import type { PendingSubmission, PendingSubmissions, SubmissionSource } from './submissionOwnership.ts';
import {
  getSessionOutputSelection,
  removeSessionOutputSelection,
  setSessionOutputSelection,
  transferSessionOutputSelection,
} from './sessionOutputContract.ts';
import type { SessionOutputSelection, SessionOutputSelections } from './sessionOutputContract.ts';
import { planOptimisticTitleChange, resolveRollbackTitle } from './sessionTitle.ts';
import { SessionGenerationGuard } from './catalogGuards.ts';

/** Optional per-submission overrides accepted by the composer; all fields fall back to store state. */
export interface StudioSubmitOptions {
  files?: File[];
  outputContractId?: string | null;
  outputStrategy?: string;
  /**
   * P1-04: explicit submission ownership. `'shortcut'` (Welcome quick cards) never consumes
   * the composer's staged attachments, never clears the unsent draft, and never overwrites
   * the user's session contract selection. `'composer'` (or absent) is the normal path.
   */
  source?: 'composer' | 'shortcut';
}

export interface ActionOutcome {
  ok: boolean;
  conflict?: boolean;
  message?: string;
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
  contextUsage: SessionContextUsage | null;
  contextUsageLoading: boolean;
  compactingBySessionId: Record<string, boolean>;
  compacting: boolean;
  isCompacting: boolean;
  config: ReturnType<typeof useConfigController>['config'];
  configLoading: boolean;
  health: ReturnType<typeof useConfigController>['health'];
  profiles: ProfileSummary[];
  selectedProfileId: string | null;
  setSelectedProfileId: (profileId: string | null) => void;
  drillOutcomeUnknown: boolean;
  setDrillOutcomeUnknown: (enabled: boolean) => void;
  activeRunId: string | null;
  suspendedRunId: string | null;
  runSnapshot: RunSnapshot | null;
  runBudget: RunBudgetView | null;
  suspension: SuspensionBatch | null;
  unknownOutcomes: UnknownOutcome[];
  loopGuardNotices: LoopGuardNotice[];
  streamGap: boolean;
  isRunning: boolean;
  isWaitingApproval: boolean;
  interactionState: RunInteractionState;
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
  refreshRunSnapshot: (sessionId?: string, runId?: string) => Promise<RunSnapshot | null>;
  manualResync: () => Promise<void>;
  refreshTree: () => Promise<void>;
  refreshContextUsage: () => Promise<void>;
  submit: (text: string, mode?: ComposerMode, options?: StudioSubmitOptions) => Promise<boolean>;
  submitSuspensionItem: (itemId: string, request: SuspensionSubmitRequest) => Promise<ActionOutcome>;
  resolveUnknownOutcome: (intentId: string, request: OutcomeDispositionRequest) => Promise<ActionOutcome>;
  refreshApprovals: () => Promise<void>;
  spawnChild: (
    task: string,
    backgroundSummary?: string,
    inheritContext?: boolean,
    profileId?: string,
    outputContractId?: string,
  ) => Promise<ChildRun | undefined>;
  waitChildren: (timeoutSeconds?: number, requireAll?: boolean) => Promise<WaitChildrenResponse | null>;
  cancelChild: (childRunId: string) => Promise<boolean>;
  refreshChildren: (sessionId?: string, parentRunId?: string) => Promise<void>;
  abortRun: () => Promise<void>;
  branchTo: (targetEntryId: string) => Promise<boolean>;
  compactSession: (customInstructions?: string) => Promise<boolean>;
  refreshConfig: () => Promise<void>;
  saveConfig: (config: ConfigUpdate) => Promise<boolean>;
  testConfig: () => Promise<ConfigTestResult>;
}

interface SessionRunIds {
  active: string | null;
  suspended: string | null;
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
    latestRunId: detail.latestRunId ?? null,
    runState: detail.runState ?? null,
    pendingApproval: detail.pendingApproval ?? null,
    streamEpoch: detail.streamEpoch ?? null,
    activeOperationKey: detail.activeOperationKey ?? null,
    eligibleParentRunId: detail.eligibleParentRunId ?? null,
    hasRuns: detail.hasRuns ?? false,
    messages: Array.isArray(detail.messages) ? detail.messages : [],
    children: Array.isArray(detail.children) ? detail.children : [],
  };
}

const StudioContext = createContext<StudioContextValue | null>(null);

/** Compose catalog/config hooks with the ephemeral run projection exposed to all views. */
export function StudioProvider({ children }: { children: ReactNode }) {
  const { pushToast } = useToast();
  const [streams, setStreamsState] = useState<Record<string, StreamState>>({});
  const streamsRef = useRef(streams);
  const [drafts, setDrafts] = useState<Record<string, ChatMessage[]>>({});
  // P1-04: pending submissions are keyed by `${sessionId}:${channel}` (composer|shortcut) so a
  // shortcut never overwrites an unresolved composer pending operation (and its operationKey).
  const [pendingSubmits, setPendingSubmits] = useState<PendingSubmissions>(readPendingSubmissions);
  const pendingSubmitsRef = useRef(pendingSubmits);
  const mountedRef = useRef(true);
  const managerRef = useRef<RunStreamManager | null>(null);
  const runContractsRef = useRef<Record<string, string>>({});
  /** Per-session approval fetch generations; stale responses are dropped (P1-06). */
  const approvalGuardRef = useRef(new SessionGenerationGuard());
  /** Per-session RunSnapshot fetch generations; prevents stale async responses from overwriting newer runs. */
  const runSnapshotGuardRef = useRef(new SessionGenerationGuard());
  /** Per-session title revision counter; guards optimistic title rollback against manual renames (Fix 2). */
  const titleRevisionRef = useRef<Map<string, number>>(new Map());
  /** Monotonic per-session draft revisions; guards text settlement against newer edits (P1-05). */
  const draftRevisionsRef = useRef<Record<string, number>>({});
  /**
   * Session-scoped composer text drafts keyed by sessionId (P1-05).
   * P1-04: initialDraftTexts ONLY restores `source === 'composer'` pendings — a pending
   * shortcut must NEVER resurrect shortcut text as the user's composer draft after reload.
   */
  const [sessionDraftTexts, setSessionDraftTexts] = useState<Record<string, string>>(
    () => initialDraftTexts(readPendingSubmissions(), draftStorageKey),
  );
  const sessionDraftTextsRef = useRef<Record<string, string>>(
    initialDraftTexts(readPendingSubmissions(), draftStorageKey),
  );
  // Keep the state variable referenced so React re-renders consumers when drafts change.
  void sessionDraftTexts;
  const [outputContracts, setOutputContracts] = useState<OutputContract[]>([]);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [sessionProfiles, setSessionProfiles] = useState<Record<string, string | null>>({});
  const sessionProfilesRef = useRef<Record<string, string | null>>({});
  sessionProfilesRef.current = sessionProfiles;
  const [runSnapshots, setRunSnapshots] = useState<Record<string, RunSnapshot>>({});
  const runSnapshotsRef = useRef<Record<string, RunSnapshot>>({});
  runSnapshotsRef.current = runSnapshots;
  const [drillOutcomeUnknown, setDrillOutcomeUnknown] = useState(false);
  /**
   * P2: output contract selection is session-scoped (keyed by sessionId, `__new__` for the
   * empty pre-session state) so switching sessions never leaks templates across sessions.
   */
  const [sessionOutputSelections, setSessionOutputSelections] = useState<SessionOutputSelections>({});
  const sessionOutputSelectionsRef = useRef<SessionOutputSelections>({});
  sessionOutputSelectionsRef.current = sessionOutputSelections;

  const catalog = useSessionCatalog({
    // P1-03 + P1-J: forward authoritative epoch and guard against non-subscribable states.
    onActiveRun: (sessionId, runId, streamEpoch, runState) => {
      if (runState !== undefined && !isSubscribableRunState(runState)) return;
      const effectiveState = runState
        ?? runSnapshotsRef.current[sessionId]?.state
        ?? detailsRef.current[sessionId]?.runState
        ?? sessionsRef.current.find((s) => s.sessionId === sessionId)?.runState;
      if (!isSubscribableRunState(effectiveState)) return;
      ensureStream(sessionId, runId, { streamEpoch: streamEpoch ?? null });
    },
    getActiveRun: blockingRunForSession,
    onClearStream: clearSessionStream,
    onDeleteSession: handleDeletedSession,
  });
  const configController = useConfigController();
  const { sessions, sessionsRef, selectedSessionId, selectedSessionIdRef, detailsRef, setDetails } = catalog;
  const attachmentsController = useAttachments(selectedSessionId, configController.config?.modelCapabilities);
  // P2: derived active output-contract selection for the currently selected session.
  const activeOutputSelection = getSessionOutputSelection(sessionOutputSelections, selectedSessionId);
  const selectedOutputContractId = activeOutputSelection.contractId;
  const selectedOutputStrategy = activeOutputSelection.strategy;

  /** Bumps the title revision for a session (manual rename or optimistic title application). */
  function bumpTitleRevision(sessionId: string): number {
    const next = (titleRevisionRef.current.get(sessionId) ?? 0) + 1;
    titleRevisionRef.current.set(sessionId, next);
    return next;
  }

  /** Reads the current title revision for a session (0 when never bumped). */
  function currentTitleRevision(sessionId: string): number {
    return titleRevisionRef.current.get(sessionId) ?? 0;
  }

  /**
   * 10.4 + Fix 2: restores a session's previous title on submission failure, but ONLY when the
   * title revision and current title still match the optimistic assignment — a manual rename
   * during flight must never be clobbered by rollback.
   */
  function restoreSessionTitle(
    sessionId: string,
    planned: { previousTitle: string; optimisticTitle: string; appliedRevision: number },
  ): void {
    const currentDetail = detailsRef.current[sessionId];
    const currentSummary = sessionsRef.current.find((s) => s.sessionId === sessionId);
    const currentTitle = currentDetail?.title ?? currentSummary?.title ?? null;
    const rollbackTitle = resolveRollbackTitle(currentTitle, currentTitleRevision(sessionId), planned);
    if (rollbackTitle === null) return; // user renamed or title changed externally — do NOT overwrite
    catalog.setSessions((current) => current.map((session) =>
      session.sessionId === sessionId ? { ...session, title: rollbackTitle } : session));
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      return detail ? { ...current, [sessionId]: { ...detail, title: rollbackTitle } } : current;
    });
  }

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
    // B0400 (RUN_OUTCOME_UNKNOWN) and C0409 (RUN_ADMISSION_OUTCOME_UNKNOWN) get dedicated non-retryable warnings.
    if (isAdmissionOutcomeUnknownError(error)) {
      pushToast({
        variant: 'error',
        title: '启动结果未确认 — 请先核查状态',
        description: ADMISSION_OUTCOME_UNKNOWN_MESSAGE,
      });
      return;
    }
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

  /**
   * P1-04: sets (or clears) the pending submission for one (sessionId, channel) slot without
   * touching the other channel. A shortcut submission can never overwrite a composer pending.
   */
  function setPendingSubmission(sessionId: string, channel: SubmissionSource, submission: PendingSubmission | null): void {
    const next = setPendingSubmissionSlot(pendingSubmitsRef.current, sessionId, channel, submission);
    pendingSubmitsRef.current = next;
    setPendingSubmits(next);
    if (Object.keys(next).length > 0) sessionStorageSet(PENDING_SUBMISSIONS_KEY, JSON.stringify(next));
    else sessionStorageRemove(PENDING_SUBMISSIONS_KEY);
  }

  function handleDeletedSession(sessionId: string): void {
    managerRef.current?.abortSession(sessionId);
    clearSessionStream(sessionId);
    // P1-04: clear BOTH composer and shortcut pending slots for the deleted session.
    const nextPending = clearPendingSubmissionsForSession(pendingSubmitsRef.current, sessionId);
    pendingSubmitsRef.current = nextPending;
    setPendingSubmits(nextPending);
    if (Object.keys(nextPending).length > 0) sessionStorageSet(PENDING_SUBMISSIONS_KEY, JSON.stringify(nextPending));
    else sessionStorageRemove(PENDING_SUBMISSIONS_KEY);
    attachmentsController.clearSession(sessionId);
    // P2: clean up the session-scoped output-contract selection on deletion.
    const nextOutput = removeSessionOutputSelection(sessionOutputSelectionsRef.current, sessionId);
    if (nextOutput !== sessionOutputSelectionsRef.current) {
      sessionOutputSelectionsRef.current = nextOutput;
      setSessionOutputSelections(nextOutput);
    }
    if (sessionId in sessionProfilesRef.current) {
      const nextProfiles = { ...sessionProfilesRef.current };
      delete nextProfiles[sessionId];
      sessionProfilesRef.current = nextProfiles;
      setSessionProfiles(nextProfiles);
    }
    runSnapshotGuardRef.current.invalidate(sessionId);
    setRunSnapshots((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      runSnapshotsRef.current = next;
      return next;
    });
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

  async function refreshSessionApprovals(sessionId: string, notify = false): Promise<void> {
    // Per-session generation guard: drop stale responses that arrive after a newer fetch (P1-06).
    const seq = approvalGuardRef.current.begin(sessionId);
    const detail = detailsRef.current[sessionId];
    const runId = currentRunIdsForSession(sessionId).suspended
      ?? detail?.suspendedRunId
      ?? runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!runId) {
      if (!approvalGuardRef.current.isStale(sessionId, seq)) {
        setRunSnapshots((current) => {
          const existing = current[sessionId];
          if (!existing || !existing.suspension) return current;
          const next = { ...current, [sessionId]: { ...existing, suspension: null } };
          runSnapshotsRef.current = next;
          return next;
        });
      }
      return;
    }
    try {
      const status = await api.getSuspension(sessionId, runId);
      if (!mountedRef.current) return;
      if (approvalGuardRef.current.isStale(sessionId, seq)) return; // stale
      const batch = status && typeof status === 'object' ? status.batch ?? null : null;
      setRunSnapshots((current) => {
        const existing = current[sessionId];
        if (!existing || existing.runId !== runId) return current;
        const next = { ...current, [sessionId]: { ...existing, suspension: batch } };
        runSnapshotsRef.current = next;
        return next;
      });
    } catch (error) {
      if (approvalGuardRef.current.isStale(sessionId, seq)) return; // stale
      if (notify) notifyError(error);
    }
  }

  /** Invalidates outstanding approval reads for a session before applying a mutation (P1-06). */
  function invalidateApprovalReads(sessionId: string): void {
    approvalGuardRef.current.invalidate(sessionId);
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
    if (activeMatch && !detail.suspendedRunId && isSubscribableRunState(detail.runState)) {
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
    await Promise.all([
      catalog.loadSessions(false, true),
      catalog.loadTree(sessionId, false, true),
      catalog.loadContextUsage(sessionId, true),
    ]);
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

    // Keep the authoritative Ja 1.0.0 RunSnapshot synchronized via pure reduceRunEvent.
    setRunSnapshots((current) => {
      const existing = current[sessionId];
      const base = existing && existing.runId === runId
        ? existing
        : createAcceptedRunSnapshot({ sessionId, runId, streamEpoch: event.streamEpoch ?? null });
      const reduced = reduceRunEvent(base, event, eventName);
      if (reduced === base && existing?.runId === runId) return current;
      const next = { ...current, [sessionId]: reduced };
      runSnapshotsRef.current = next;
      return next;
    });

    const normalizedEvent = eventName.trim().toLowerCase();
    if (nextStream) {
      const reduced: StreamState = nextStream;
      if (normalizedEvent === 'suspension.opened') {
        const count = reduced.suspension
          ? reduced.suspension.items.filter((item) => item.state === 'PENDING' || item.state === 'WAITING').length
          : countPendingApprovals(reduced.pendingApproval);
        catalog.setSessions((current) => current.map((session) =>
          session.sessionId === sessionId ? { ...session, pendingApprovalCount: count } : session));
      } else if (
        normalizedEvent === 'suspension.item_submitted'
        || normalizedEvent === 'suspension.item_resolved'
        || normalizedEvent === 'suspension.resolved'
      ) {
        if (reduced.suspension) {
          const count = reduced.suspension.items.filter((item) => item.state === 'PENDING' || item.state === 'WAITING').length;
          catalog.setSessions((current) => current.map((session) =>
            session.sessionId === sessionId ? { ...session, pendingApprovalCount: count } : session));
        } else {
          void refreshSessionApprovals(sessionId);
        }
      } else if (normalizedEvent === 'run.suspended' && event.deliveryMode !== 'REPLAY') {
        const suspendedState = event.state ?? 'SUSPENDED';
        catalog.setDetails((current) => {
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
        catalog.setSessions((current) => current.map((session) => {
          if (session.sessionId !== sessionId) return session;
          return {
            ...session,
            activeRunId: session.activeRunId === runId ? null : session.activeRunId,
            suspendedRunId: runId,
            runState: suspendedState,
          };
        }));
      } else if (normalizedEvent === 'run.cancel_requested') {
        catalog.setDetails((current) => {
          const detail = current[sessionId];
          if (!detail) return current;
          return {
            ...current,
            [sessionId]: {
              ...detail,
              activeRunId: runId,
              runState: 'CANCEL_REQUESTED',
            },
          };
        });
        catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId
          ? {
            ...session,
            activeRunId: runId,
            runState: 'CANCEL_REQUESTED',
          }
          : session));
      } else if (normalizedEvent === 'run.resumed') {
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

    if (
      normalizedEvent === 'outcome.unknown'
      || normalizedEvent === 'outcome.resolved'
      || normalizedEvent === 'tool.outcome_unknown'
      || normalizedEvent === 'tool.outcome_resolved'
      || normalizedEvent === 'run.outcome_unknown'
    ) {
      void refreshRunSnapshot(sessionId, runId);
      void catalog.loadSession(sessionId, false, true);
    } else if (event.requiresSnapshotResync) {
      void refreshRunSnapshot(sessionId, runId);
    }
    if (normalizedEvent === 'context.usage_updated') {
      const nextUsage = mergeContextUsagePayload(event, catalog.contextUsagesRef.current[sessionId]);
      catalog.applyContextUsageUpdate(sessionId, nextUsage);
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
        pushToast({
          variant: 'success',
          title: '上下文已自动压缩',
          description: delta ? `${delta}${pct}` : '已保留关键上下文与近期对话',
        });
        void catalog.loadContextUsage(sessionId, true);
        void catalog.loadTree(sessionId, false, true);
      } else if (rawStatus === 'SKIPPED') {
        pushToast({
          variant: 'info',
          title: '已跳过上下文压缩',
          description: reason || '当前上下文无需压缩，将继续沿用现有历史',
        });
      } else if (rawStatus === 'CANCELLED') {
        pushToast({
          variant: 'info',
          title: '上下文压缩已取消',
          description: reason || '本次压缩在完成前已取消，将沿用当前历史继续执行',
        });
      } else if (rawStatus === 'FAILED') {
        pushToast({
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
      void catalog.loadSession(sessionId, false, true);
    }
    if (normalizedEvent === 'message.delta' && event.deltaType === 'error') {
      pushToast({ variant: 'error', title: '模型响应中断', description: event.error ?? event.errorMessage ?? event.text ?? '请查看运行状态后重试' });
    }
    if (normalizedEvent === 'stream.gap') {
      void refreshRunSnapshot(sessionId, runId);
    }
  }

  function hasOpenBlockingSuspension(suspension: SuspensionBatch | null | undefined): boolean {
    if (!suspension?.items?.length) return false;
    return suspension.items.some((item) => {
      const s = (item.state ?? '').trim().toUpperCase();
      return s === 'PENDING' || s === 'WAITING' || s === 'OPEN';
    });
  }

  /**
   * Single authoritative reconciliation entry point for RunSnapshot updates coming from REST
   * (`GET /runs/{rid}`, `resolveUnknownOutcome`, `submitSuspensionItem`).
   * Ensures `runSnapshots`, `streams`, `details`, `sessions`, and SSE lifecycle always agree.
   */
  function applyAuthoritativeSnapshot(
    sessionId: string,
    snapshot: RunSnapshot,
    options?: { syncStreamState?: boolean },
  ): RunSnapshot {
    const normalizedCursor = normalizeDualCursor(snapshot.lastCursor, snapshot.streamEpoch);
    const normalizedSnapshot: RunSnapshot = {
      ...snapshot,
      lastCursor: normalizedCursor,
      unknownOutcomes: Array.isArray(snapshot.unknownOutcomes) ? snapshot.unknownOutcomes : [],
      loopGuardNotices: Array.isArray(snapshot.loopGuardNotices) ? snapshot.loopGuardNotices : [],
      children: Array.isArray(snapshot.children) ? snapshot.children : [],
    };
    const stateUpper = (normalizedSnapshot.state ?? '').trim().toUpperCase();
    const isTerminalState = stateUpper === 'COMPLETED' || stateUpper === 'FAILED' || stateUpper === 'CANCELLED';
    const isOutcomeUnknown = stateUpper === 'OUTCOME_UNKNOWN';
    const isSuspended = stateUpper === 'SUSPENDED';
    const isCancelRequested = stateUpper === 'CANCEL_REQUESTED';
    const isRunningState = stateUpper === 'RUNNING'
      || stateUpper === 'ACCEPTED'
      || stateUpper === 'RESUME_REQUESTED'
      || isCancelRequested;

    setRunSnapshots((current) => {
      const next = { ...current, [sessionId]: normalizedSnapshot };
      runSnapshotsRef.current = next;
      return next;
    });

    commitStreams((current) => {
      const stream = current[sessionId];
      if (!stream || stream.runId !== normalizedSnapshot.runId) return current;
      const nextConnection: ConnectionState = isTerminalState || isOutcomeUnknown || isSuspended
        ? 'closed'
        : isRunningState && options?.syncStreamState
          ? 'connecting'
          : stream.connection;
      return {
        ...current,
        [sessionId]: {
          ...stream,
          streamGap: false,
          ...(normalizedCursor ? { lastCursor: normalizedCursor } : {}),
          budget: normalizedSnapshot.budget ?? null,
          suspension: isTerminalState ? null : (normalizedSnapshot.suspension ?? null),
          unknownOutcomes: normalizedSnapshot.unknownOutcomes,
          loopGuardNotices: normalizedSnapshot.loopGuardNotices,
          phase: normalizedSnapshot.phase ?? stream.phase ?? null,
          activeTurn: normalizedSnapshot.activeTurn ?? stream.activeTurn ?? 0,
          revision: normalizedSnapshot.revision ?? stream.revision ?? 0,
          ...(options?.syncStreamState ? {
            terminal: isTerminalState,
            suspended: isOutcomeUnknown || isSuspended,
            connection: nextConnection,
            ...(isRunningState ? { error: null } : {}),
          } : {}),
        },
      };
    });

    if (normalizedSnapshot.contextUsage) {
      catalog.applyContextUsageUpdate(sessionId, normalizedSnapshot.contextUsage);
    }

    if (options?.syncStreamState) {
      const nextActiveRunId = isRunningState ? normalizedSnapshot.runId : null;
      const nextSuspendedRunId = (isSuspended || isOutcomeUnknown) ? normalizedSnapshot.runId : null;
      const openPendingCount = normalizedSnapshot.suspension
        ? normalizedSnapshot.suspension.items.filter((item) => {
          const s = (item.state ?? '').trim().toUpperCase();
          return s === 'PENDING' || s === 'WAITING' || s === 'OPEN';
        }).length
        : 0;
      catalog.setDetails((current) => {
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
            ...(isTerminalState || isRunningState ? { pendingApproval: null } : {}),
          },
        };
      });
      catalog.setSessions((current) => current.map((session) => session.sessionId === sessionId
        ? {
          ...session,
          activeRunId: nextActiveRunId,
          suspendedRunId: nextSuspendedRunId,
          runState: normalizedSnapshot.state,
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
    options?: { syncStreamState?: boolean },
  ): Promise<RunSnapshot | null> {
    const sessionId = sessionIdParam ?? selectedSessionIdRef.current;
    if (!sessionId) return null;
    const detail = detailsRef.current[sessionId];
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
      if (!mountedRef.current || !snapshot) return null;
      if (runSnapshotGuardRef.current.isStale(sessionId, seq)) return null;
      // Guard against a late response from an older run overriding a newer run currently shown.
      const currentTarget = detailsRef.current[sessionId]?.activeRunId
        ?? detailsRef.current[sessionId]?.suspendedRunId
        ?? detailsRef.current[sessionId]?.latestRunId
        ?? null;
      if (currentTarget && runIdParam && currentTarget !== runId && runSnapshotsRef.current[sessionId]?.runId === currentTarget) {
        return null;
      }
      return applyAuthoritativeSnapshot(sessionId, snapshot, options);
    } catch {
      return null;
    }
  }

  /** One-click manual resync triggered from the transient reconnect banner. */
  async function manualResync(): Promise<void> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return;
    await Promise.all([
      refreshSessionSnapshot(sessionId),
      refreshRunSnapshot(sessionId),
    ]);
    const runs = currentRunIdsForSession(sessionId);
    const snap = runSnapshotsRef.current[sessionId];
    const activeState = snap?.runId === runs.active
      ? snap.state
      : (detailsRef.current[sessionId]?.runState ?? sessionsRef.current.find((s) => s.sessionId === sessionId)?.runState);
    if (runs.active && !runs.suspended && isSubscribableRunState(activeState)) {
      getRunManager().resume(
        sessionId,
        runs.active,
        snap?.streamEpoch ?? null,
        normalizeDualCursor(snap?.lastCursor, snap?.streamEpoch),
      );
    }
  }

  function getRunManager(): RunStreamManager {
    if (!managerRef.current) {
      managerRef.current = new RunStreamManager({
        onConnection: updateStreamConnection,
        onEvent: applyStreamEvent,
        onTerminal: (info, eventName, event) => { void completeRun(info, eventName, event); },
        onDisconnect: () => {
          // Transient reconnecting state is shown calmly inline in ChatWorkspace rather than noisy toasts.
        },
        onReconnected: (info) => {
          commitStreams((current) => {
            const stream = current[info.sessionId];
            if (!stream || stream.runId !== info.runId || !stream.streamGap) return current;
            return { ...current, [info.sessionId]: { ...stream, streamGap: false } };
          });
          void refreshRunSnapshot(info.sessionId, info.runId);
        },
        onUnrecoverable: (info, error) => { void handleUnrecoverable(info, error); },
        onSuspended: (sessionId, runId) => { void handleRunSuspended(sessionId, runId); },
        onOutcomeUnknown: (sessionId, runId) => { void handleRunOutcomeUnknown(sessionId, runId); },
        onEpochChange: (info) => {
          void refreshSessionSnapshot(info.sessionId);
          void refreshRunSnapshot(info.sessionId, info.runId);
        },
        onGap: (info) => {
          void refreshRunSnapshot(info.sessionId, info.runId);
          void refreshSessionSnapshot(info.sessionId);
        },
      });
    }
    return managerRef.current;
  }

  function ensureStream(
    sessionId: string,
    runId: string,
    options?: { streamEpoch?: string | null; allowResume?: boolean },
  ): void {
    const knownSnapshot = runSnapshotsRef.current[sessionId];
    if (knownSnapshot?.runId === runId && !isSubscribableRunState(knownSnapshot.state)) return;
    const knownDetail = detailsRef.current[sessionId];
    if (
      knownDetail?.latestRunId === runId
      && knownDetail.runState
      && !isSubscribableRunState(knownDetail.runState)
    ) {
      return;
    }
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

  /**
   * Clears ephemeral streamed messages once durable history has been refreshed for a parked run,
   * preserving dual-cursor, epoch, budget, and suspension state so resuming never duplicates cards.
   */
  function clearParkedStreamMessages(sessionId: string, runId: string, force = false): void {
    const persistedCount = detailsRef.current[sessionId]?.messages?.length ?? 0;
    if (persistedCount === 0) return;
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
  }

  async function handleRunSuspended(sessionId: string, runId: string): Promise<void> {
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextActive = detail.activeRunId === runId ? null : detail.activeRunId;
      if (detail.suspendedRunId === runId && detail.activeRunId === nextActive && detail.runState === 'SUSPENDED') return current;
      return {
        ...current,
        [sessionId]: { ...detail, activeRunId: nextActive, suspendedRunId: runId, runState: 'SUSPENDED' },
      };
    });
    catalog.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextActive = session.activeRunId === runId ? null : session.activeRunId;
      if (session.suspendedRunId === runId && session.activeRunId === nextActive && session.runState === 'SUSPENDED') return session;
      return { ...session, activeRunId: nextActive, suspendedRunId: runId, runState: 'SUSPENDED' };
    }));
    await Promise.all([
      refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
      refreshSessionSnapshot(sessionId),
    ]);
    if (!mountedRef.current) return;
    clearParkedStreamMessages(sessionId, runId);
    const detail = detailsRef.current[sessionId];
    if (detail?.pendingApproval || streamsRef.current[sessionId]?.pendingApproval) {
      pushToast({ variant: 'info', title: '等待你的审批', description: '运行已暂停，请在消息流的审批卡片中处理' });
    }
  }

  async function handleRunOutcomeUnknown(sessionId: string, runId: string): Promise<void> {
    catalog.setDetails((current) => {
      const detail = current[sessionId];
      if (!detail) return current;
      const nextActive = detail.activeRunId === runId ? null : detail.activeRunId;
      return {
        ...current,
        [sessionId]: { ...detail, activeRunId: nextActive, suspendedRunId: runId, runState: 'OUTCOME_UNKNOWN' },
      };
    });
    catalog.setSessions((current) => current.map((session) => {
      if (session.sessionId !== sessionId) return session;
      const nextActive = session.activeRunId === runId ? null : session.activeRunId;
      return { ...session, activeRunId: nextActive, suspendedRunId: runId, runState: 'OUTCOME_UNKNOWN' };
    }));
    const [firstSnapshot] = await Promise.all([
      refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
      catalog.loadSession(sessionId, false, true),
    ]);
    if (mountedRef.current) clearParkedStreamMessages(sessionId, runId);
    let snapshot = firstSnapshot;
    // The tool.outcome_unknown frame can arrive before AdvancePhase persists OUTCOME_UNKNOWN.
    // Bounded retry (max 2 attempts, ~250ms apart) converges the drawer onto the final snapshot & revision.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!mountedRef.current) return;
      const stateUpper = (snapshot?.state ?? '').trim().toUpperCase();
      if (!snapshot || stateUpper !== 'RUNNING') break;
      await new Promise<void>((resolve) => { window.setTimeout(resolve, 250); });
      if (!mountedRef.current) return;
      const [retried] = await Promise.all([
        refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
        catalog.loadSession(sessionId, false, true),
      ]);
      if (mountedRef.current) clearParkedStreamMessages(sessionId, runId);
      snapshot = retried;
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
    const snapshotTargetRunId = detailsRef.current[sessionId]?.activeRunId
      ?? detailsRef.current[sessionId]?.suspendedRunId
      ?? detailsRef.current[sessionId]?.latestRunId
      ?? runId;
    // P1-02: the backend durably populates `message.structuredOutput` on the exact finalEntryId.
    // Live enrichment is only a fallback for backends that have not yet projected it, and it
    // attaches ONLY on an exact finalEntryId match — positional "last assistant" guessing was
    // removed entirely because it could attach a result to another run or historical branch.
    const isCompletedEvent = eventName === 'run.completed';
    if (loaded && requestedContract && isCompletedEvent && mountedRef.current) {
      const detail = detailsRef.current[sessionId];
      const alreadyProjected = detail?.messages.some((m) => m.structuredOutput?.runId === runId) ?? false;
      if (!alreadyProjected) {
        try {
          const output = await api.getRunOutput(sessionId, runId);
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
      catalog.loadContextUsage(sessionId, true),
      refreshSessionApprovals(sessionId),
      refreshRunSnapshot(sessionId, snapshotTargetRunId),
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
    if (isCompletedEvent) {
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

  /**
   * P2: updates the output-contract selection for the CURRENT session bucket only. Switching
   * sessions preserves each session's own template without leaking across sessions.
   */
  function selectOutputContract(contractId: string | null, strategy?: string): void {
    const next = setSessionOutputSelection(sessionOutputSelectionsRef.current, selectedSessionIdRef.current, contractId, strategy);
    sessionOutputSelectionsRef.current = next;
    setSessionOutputSelections(next);
  }

  /**
   * P2: moves the output-contract selection when the first submission creates its session
   * (mirrors transferSessionDraftText / attachmentsController.transferDrafts).
   */
  function moveSessionOutputSelection(fromSessionId: string | null, toSessionId: string): void {
    const next = transferSessionOutputSelection(sessionOutputSelectionsRef.current, fromSessionId, toSessionId);
    if (next === sessionOutputSelectionsRef.current) return;
    sessionOutputSelectionsRef.current = next;
    setSessionOutputSelections(next);
  }

  /** Moves the profile selection when the first submission pre-creates its session. */
  function transferSessionProfile(fromSessionId: string | null, toSessionId: string): void {
    const fromKey = draftStorageKey(fromSessionId);
    const toKey = draftStorageKey(toSessionId);
    if (fromKey === toKey) return;
    if (!(fromKey in sessionProfilesRef.current)) return;
    const next = { ...sessionProfilesRef.current, [toKey]: sessionProfilesRef.current[fromKey] };
    delete next[fromKey];
    sessionProfilesRef.current = next;
    setSessionProfiles(next);
  }

  /** Reads the output-contract selection for a specific session bucket (used by submit). */
  function readSessionOutputSelection(sessionId: string | null): SessionOutputSelection {
    return getSessionOutputSelection(sessionOutputSelectionsRef.current, sessionId);
  }

  async function submit(text: string, mode: ComposerMode = 'steer', options: StudioSubmitOptions = {}): Promise<boolean> {
    const normalized = text.trim();
    const sessionIdBefore = selectedSessionIdRef.current;
    // P1-04: explicit submission ownership. Shortcut submissions (Welcome quick cards) never
    // consume the composer's staged attachments, never clear the unsent draft, and never
    // overwrite the user's session contract selection.
    const source: SubmissionSource = options.source ?? 'composer';
    // P1-05: capture BEFORE the first await in submit — including await createSession() for a
    // new session. If createSession maps the draft to a new bucket, any edit made during that
    // await carries a newer mapped revision and is preserved by the settlement guard.
    const submittedRevision = currentDraftRevision(draftRevisionsRef.current, sessionIdBefore);
    const selectedRuns = sessionIdBefore ? currentRunIdsForSession(sessionIdBefore) : { active: null, suspended: null };
    const staged = attachmentsController.getAttachments(sessionIdBefore);
    const explicitFiles = options.files;
    // P1-04: file selection is delegated to the production helper — shortcuts ONLY send
    // explicitly-passed files, never the composer's staged drafts.
    const files = selectSubmissionFiles(source, explicitFiles, staged.map((item) => item.file), Boolean(selectedRuns.active));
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
      const commandKey = createOperationKey();
      try {
        ensureStream(runningSessionId, runningRunId);
        await api.sendRunCommand(runningSessionId, runningRunId, {
          type: mode === 'steer' ? 'STEER' : 'FOLLOW_UP',
          text: normalized,
          operationKey: commandKey,
        });
        // P1-04: shortcut submissions never clear the composer's unsent draft text.
        if (shouldSettleDraftText(source, shouldClearDraftText(draftRevisionsRef.current, runningSessionId, submittedRevision))) {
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
    // 10.4 + Fix 2: track the previous title, optimistic title, and applied revision so a
    // failed submission can restore the previous title ONLY when nothing has changed since.
    let previousTitle: string | null = null;
    let optimisticTitle: string | null = null;
    let optimisticTitleAppliedRevision = 0;
    let optimisticTitleApplied = false;
    if (!targetSessionId) {
      const fallbackTitle = normalized
        ? titleFromText(normalized)
        : files[0]?.name
          ? titleFromText(files[0].name)
          : undefined;
      const created = await catalog.createSession(fallbackTitle);
      if (!created) return false;
      targetSessionId = created.sessionId;
      const newSessionId = created.sessionId;
      attachmentsController.transferDrafts(sessionIdBefore, newSessionId);
      // P1-05: move the text draft into the new session bucket as well, so revision-guarded
      // settlement targets the same draft the composer reads (and __new__ never resurrects it).
      transferSessionDraftText(sessionIdBefore, newSessionId);
      // P2: move the output-contract selection into the new session bucket too.
      moveSessionOutputSelection(sessionIdBefore, newSessionId);
      // P2-06: migrate the pre-session profile selection to the newly created session.
      transferSessionProfile(sessionIdBefore, newSessionId);
    }
    const effectiveTarget = targetSessionId;

    // 10.4: optimistic title replacement applies to BOTH newly-created sessions AND
    // pre-existing "New session" sessions (e.g. user clicked sidebar "新建会话" first).
    // NEVER overwrite a manually-renamed title. Uses the production sessionTitle helper.
    if (normalized) {
      const currentTitle = detailsRef.current[effectiveTarget]?.title
        ?? sessionsRef.current.find((s) => s.sessionId === effectiveTarget)?.title
        ?? '';
      const titleChange = planOptimisticTitleChange(currentTitle, normalized);
      if (titleChange) {
        previousTitle = titleChange.previousTitle;
        optimisticTitle = titleChange.nextTitle;
        optimisticTitleApplied = true;
        // Fix 2: bump the title revision when applying the optimistic title so a later manual
        // rename (which also bumps) will cause rollback to be refused.
        optimisticTitleAppliedRevision = bumpTitleRevision(effectiveTarget);
        catalog.setSessions((current) => current.map((session) =>
          session.sessionId === effectiveTarget ? { ...session, title: titleChange.nextTitle } : session));
        catalog.setDetails((current) => {
          const detail = current[effectiveTarget];
          return detail ? { ...current, [effectiveTarget]: { ...detail, title: titleChange.nextTitle } } : current;
        });
      }
    }

    // P2: read the output-contract selection from the TARGET session's bucket (session-scoped,
    // no cross-session leakage). Shortcut options override explicitly but never persist.
    const sessionSelection = readSessionOutputSelection(effectiveTarget);
    const contractInput = options.outputContractId !== undefined
      ? options.outputContractId
      : sessionSelection.contractId;
    const contractId = contractInput && contractInput.trim() ? contractInput.trim() : null;
    const rawStrategy = options.outputStrategy ?? sessionSelection.strategy;
    const strategy = contractId
      ? rawStrategy && rawStrategy.trim() ? rawStrategy.trim().toUpperCase() : 'AUTO'
      : undefined;
    const profileKey = draftStorageKey(effectiveTarget);
    const selectedProfile = sessionProfilesRef.current[profileKey] ?? null;
    // 10.6 + P2-06: content-based fingerprint including profileId and drillOutcomeUnknown.
    // Returns null when any file is unreadable — never reuse a retry operationKey.
    const fingerprint = await submissionFingerprint(
      normalized,
      files,
      contractId,
      strategy,
      selectedProfile,
      drillOutcomeUnknown,
    );
    if (files.length > 0 && fingerprint === null) {
      // 10.4 + Fix 2: roll back the optimistic title — the submission never reached the backend.
      // Revision-guarded: a manual rename during flight is never clobbered.
      if (optimisticTitleApplied && previousTitle !== null && optimisticTitle !== null) {
        restoreSessionTitle(effectiveTarget, {
          previousTitle,
          optimisticTitle,
          appliedRevision: optimisticTitleAppliedRevision,
        });
      }
      pushToast({
        variant: 'error',
        title: '附件无法读取',
        description: '无法计算附件内容指纹，已取消本次提交以避免误复用操作键。请重新选择文件后重试。',
      });
      return false;
    }

    // P1-04: shortcuts never settle the composer's staged attachments — submittedAttachmentIds
    // stays empty so acceptance cannot remove files the user staged for a different message.
    const usedStagedAttachments = computeUsedStagedAttachments(source, explicitFiles, staged.map((item) => item.file));
    // P1-05: capture the exact staged attachment IDs at submission time so the provider can
    // remove ONLY those IDs on success, preserving files added while the request was in flight.
    const submittedAttachmentIds = usedStagedAttachments ? staged.map((item) => item.id) : [];

    // P1-04: pending submissions are tracked per (sessionId, channel) — a shortcut submission
    // NEVER overwrites an unresolved composer pending submission (and its operationKey).
    const existingPending = getPendingSubmission(pendingSubmitsRef.current, effectiveTarget, source);
    // Reuse the persisted key only for an identical retry so an ambiguous POST stays idempotent.
    const operationKey = existingPending
      && existingPending.text === normalized
      && (!existingPending.fingerprint || existingPending.fingerprint === fingerprint)
      ? existingPending.operationKey
      : createOperationKey();
    setPendingSubmission(effectiveTarget, source, { operationKey, text: normalized, ...(fingerprint ? { fingerprint } : {}), submittedAttachmentIds, source });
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
    /** 10.4 + Fix 2: restores the previous default title when the submission fails before a run is adopted. */
    const rollbackOptimisticTitle = (): void => {
      if (optimisticTitleApplied && previousTitle !== null && optimisticTitle !== null) {
        restoreSessionTitle(effectiveTarget, {
          previousTitle,
          optimisticTitle,
          appliedRevision: optimisticTitleAppliedRevision,
        });
      }
    };
    try {
      const accepted = await api.startRun(effectiveTarget, {
        ...(normalized ? { text: normalized } : {}),
        operationKey,
        mode: 'start',
        ...(selectedProfile ? { profileId: selectedProfile } : {}),
        ...(contractId ? { outputContractId: contractId, outputStrategy: strategy } : {}),
        ...(drillOutcomeUnknown ? { drillOutcomeUnknown: true } : {}),
        ...(hasFiles ? { files } : {}),
      });
      if (drillOutcomeUnknown) setDrillOutcomeUnknown(false);
      // HTTP 202 marks the run ACCEPTED — never fabricate completion.
      const acceptedSnapshot = createAcceptedRunSnapshot({
        sessionId: effectiveTarget,
        runId: accepted.runId,
        state: accepted.state ?? 'ACCEPTED',
        streamEpoch: accepted.streamEpoch ?? null,
        cursor: accepted.cursor ?? null,
        profileId: accepted.profileId ?? selectedProfile,
      });
      setRunSnapshots((current) => {
        const next = { ...current, [effectiveTarget]: acceptedSnapshot };
        runSnapshotsRef.current = next;
        return next;
      });
      setPendingSubmission(effectiveTarget, source, null);
      setDrafts((current) => {
        if (!(effectiveTarget in current)) return current;
        const next = { ...current };
        delete next[effectiveTarget];
        return next;
      });
      // P1-05: StudioProvider is the SOLE owner of attachment settlement. Remove ONLY the
      // submitted IDs from the effectiveTarget session, preserving files added mid-flight.
      // P1-04: shortcut submissions never remove the composer's staged attachments.
      const removableIds = settleableAttachmentIds(source, submittedAttachmentIds);
      if (removableIds.length > 0) {
        attachmentsController.removeAttachmentsByIds(effectiveTarget, removableIds);
      }
      // P1-05: clear the session-scoped text draft on confirmed acceptance ONLY when no newer
      // text was typed while the request was in flight.
      // P1-04: shortcut submissions never clear the composer's unsent draft text.
      if (shouldSettleDraftText(source, shouldClearDraftText(draftRevisionsRef.current, effectiveTarget, submittedRevision))) {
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
      // 10.5: optimistically sync eligibleParentRunId to the accepted runId so manual
      // delegation is immediately available; reconciled against the backend on refresh.
      // DEMO-FRONTEND-R3 Fix 1: only adopt when the accepted state is strictly active/suspended;
      // a CANCEL_REQUESTED/CANCELLED/terminal accepted run must NOT clobber authoritative state.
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
              eligibleParentRunId: resolveOptimisticEligibleParentRunId(
                detail.eligibleParentRunId,
                accepted.runId,
                acceptedState,
              ),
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
      // B0400 (RUN_OUTCOME_UNKNOWN) and C0409 (RUN_ADMISSION_OUTCOME_UNKNOWN) must NEVER auto-retry.
      if (isOutcomeUnknownError(error) || isAdmissionOutcomeUnknownError(error)) {
        rollbackOptimisticTitle();
        notifyError(error);
        return false;
      }
      const ambiguous = error instanceof ApiError && (error.status === 0 || error.status >= 500);
      if (!ambiguous) {
        setPendingSubmission(effectiveTarget, source, null);
        rollbackOptimisticTitle();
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
        const adoptedSuspended = adoptedState === 'SUSPENDED';
        setPendingSubmission(effectiveTarget, source, null);
        setDrafts((current) => {
          if (!(effectiveTarget in current)) return current;
          const next = { ...current };
          delete next[effectiveTarget];
          return next;
        });
        // P1-05: remove only the submitted attachment IDs, preserving files added mid-flight.
        // P1-04: shortcut submissions never remove the composer's staged attachments.
        const removableIds = settleableAttachmentIds(source, submittedAttachmentIds);
        if (removableIds.length > 0) {
          attachmentsController.removeAttachmentsByIds(effectiveTarget, removableIds);
        }
        // P1-05: same revision guard as the direct-acceptance path.
        // P1-04: shortcut submissions never clear the composer's unsent draft text.
        if (shouldSettleDraftText(source, shouldClearDraftText(draftRevisionsRef.current, effectiveTarget, submittedRevision))) {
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
        // 10.5: optimistically sync eligibleParentRunId to the adopted run.
        // DEMO-FRONTEND-R3 Fix 1: the operation lookup returns the DURABLE run state, which can
        // already be CANCEL_REQUESTED/CANCELLED — never overwrite authoritative eligibleParentRunId
        // (including an older eligible parent or null) with a non-eligible adopted run.
        catalog.setDetails((current) => {
          const detail = current[effectiveTarget];
          return detail
            ? {
              ...current,
              [effectiveTarget]: {
                ...detail,
                eligibleParentRunId: resolveOptimisticEligibleParentRunId(
                  detail.eligibleParentRunId,
                  adoptedRunId,
                  adoptedState,
                ),
              },
            }
            : current;
        });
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
      rollbackOptimisticTitle();
      pushToast({
        variant: 'error',
        title: errorTitle(error),
        description: `${errorMessage(error)}；输入内容已保留，再次发送相同内容会复用本次操作键`,
      });
      return false;
    }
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
            // 10.5: a resumed (non-cancelled) run is immediately eligible as a delegation parent.
            // DEMO-FRONTEND-R3 Fix 1: guard with resolveOptimisticEligibleParentRunId so a
            // resumed run already in a terminal/cancelled state never clobbers authoritative state.
            eligibleParentRunId: resolveOptimisticEligibleParentRunId(
              detail.eligibleParentRunId,
              runId,
              state,
            ),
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

  async function refreshApprovals(): Promise<void> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return;
    await refreshSessionSnapshot(sessionId);
  }

  /**
   * Submits one Ja 1.0.0 suspension item decision (`APPROVAL` or `INPUT`).
   * On HTTP 409 Conflict, refreshes the authoritative RunSnapshot and returns `conflict: true`
   * so the card keeps the user's draft intact while showing a clear conflict banner.
   */
  async function submitSuspensionItem(itemId: string, request: SuspensionSubmitRequest): Promise<ActionOutcome> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return { ok: false, message: '未选择会话' };
    const runs = currentRunIdsForSession(sessionId);
    const runId = runs.suspended ?? runs.active ?? runSnapshotsRef.current[sessionId]?.runId ?? null;
    if (!runId) return { ok: false, message: '未找到关联运行' };
    try {
      invalidateApprovalReads(sessionId);
      const response = await api.submitSuspensionItem(sessionId, runId, itemId, request);
      if (!mountedRef.current) return { ok: true };
      if (response.snapshot) {
        runSnapshotGuardRef.current.invalidate(sessionId);
        applyAuthoritativeSnapshot(sessionId, response.snapshot, { syncStreamState: true });
      }
      if (response.resumed || response.becameReady) {
        // Pre-suspension turns are already persisted in detail.messages; drop ephemeral copies
        // before reattaching SSE so post-resume frames never duplicate earlier tool cards.
        clearParkedStreamMessages(sessionId, runId, true);
        markRunResumed(sessionId, runId, response.state ?? 'RUNNING', response.streamEpoch ?? null);
        pushToast({ variant: 'success', title: '已处理并继续执行', description: `运行 ${runId} 已恢复` });
      } else if (!response.snapshot) {
        await refreshRunSnapshot(sessionId, runId, { syncStreamState: true });
      }
      await refreshSessionSnapshot(sessionId);
      if (mountedRef.current && !(response.resumed || response.becameReady)) {
        clearParkedStreamMessages(sessionId, runId);
      }
      return { ok: true };
    } catch (error) {
      if (!mountedRef.current) return { ok: false };
      if (error instanceof ApiError && error.status === 409) {
        await Promise.all([refreshRunSnapshot(sessionId, runId), refreshSessionSnapshot(sessionId)]);
        return {
          ok: false,
          conflict: true,
          message: error.message || '挂起批次版本已变化，已同步最新状态并保留你的草稿',
        };
      }
      notifyError(error);
      return { ok: false, message: errorMessage(error) };
    }
  }

  /**
   * Resolves one Ja 1.0.0 OUTCOME_UNKNOWN record with an explicit operator disposition.
   * On HTTP 409 Conflict, refreshes authoritative RunSnapshot and preserves operator drafts.
   */
  async function resolveUnknownOutcome(
    intentId: string,
    request: OutcomeDispositionRequest,
  ): Promise<ActionOutcome> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return { ok: false, message: '未选择会话' };
    const runs = currentRunIdsForSession(sessionId);
    const runId = runs.suspended ?? runs.active ?? runSnapshotsRef.current[sessionId]?.runId ?? null;
    if (!runId) return { ok: false, message: '未找到关联运行' };
    try {
      const updated = await api.resolveUnknownOutcome(sessionId, runId, intentId, request);
      if (!mountedRef.current) return { ok: true };
      runSnapshotGuardRef.current.invalidate(sessionId);
      const applied = applyAuthoritativeSnapshot(sessionId, updated, { syncStreamState: true });
      const stateUpper = (applied.state ?? '').trim().toUpperCase();
      if (stateUpper === 'COMPLETED' || stateUpper === 'FAILED' || stateUpper === 'CANCELLED') {
        await Promise.all([
          catalog.loadSession(sessionId, false, true),
          catalog.loadTree(sessionId, false, true),
          catalog.loadSessions(false, true),
        ]);
      } else {
        await refreshSessionSnapshot(sessionId);
      }
      pushToast({ variant: 'success', title: '已记录人工核对结果', description: `处置方式：${request.disposition}` });
      return { ok: true };
    } catch (error) {
      if (!mountedRef.current) return { ok: false };
      if (error instanceof ApiError && error.status === 409) {
        await Promise.all([refreshRunSnapshot(sessionId, runId), refreshSessionSnapshot(sessionId)]);
        return {
          ok: false,
          conflict: true,
          message: error.message || '异常记录版本已更新，已同步最新状态并保留你填写的说明',
        };
      }
      notifyError(error);
      return { ok: false, message: errorMessage(error) };
    }
  }

  async function spawnChild(
    task: string,
    backgroundSummary?: string,
    inheritContext = true,
    profileId?: string,
    outputContractId?: string,
  ): Promise<ChildRun | undefined> {
    const sessionId = selectedSessionIdRef.current;
    const trimmedTask = task.trim();
    if (!sessionId) {
      pushToast({ variant: 'info', title: '请先选择会话', description: '选择或创建一个会话后再派生子任务' });
      return undefined;
    }
    if (!trimmedTask) return undefined;
    const detail = detailsRef.current[sessionId];
    // P1-04/10.5: use the shared production helper — NEVER infer the parent from children[last].
    const parentRunId = resolveDelegationParentRunId(detail)
      ?? runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!parentRunId) {
      pushToast({ variant: 'info', title: '暂无可派生子任务的运行', description: '请先完成至少一次对话后再委派子任务' });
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
      if (!mountedRef.current) return child;
      await Promise.all([catalog.loadSession(sessionId, false, true), refreshRunSnapshot(sessionId, parentRunId)]);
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

  /** Performs a bounded wait for active child runs under the current parent run. */
  async function waitChildren(timeoutSeconds = 30, requireAll = true): Promise<WaitChildrenResponse | null> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return null;
    const detail = detailsRef.current[sessionId];
    const parentRunId = resolveDelegationParentRunId(detail)
      ?? runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!parentRunId) return null;
    try {
      const result = await api.waitRunChildren(sessionId, parentRunId, timeoutSeconds, requireAll);
      await refreshChildren(sessionId, parentRunId);
      pushToast({
        variant: result.timedOut ? 'info' : 'success',
        title: result.timedOut ? '子任务等待已超时' : '子任务已完成汇总',
        description: result.timedOut
          ? '仍有子任务在后台运行，可稍后再次等待或查看进度'
          : `已收到 ${result.outcomes.length} 个子任务结果`,
      });
      return result;
    } catch (error) {
      notifyError(error);
      return null;
    }
  }

  /** Sends a persistent cancel request for one running child run. */
  async function cancelChild(childRunId: string): Promise<boolean> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return false;
    const detail = detailsRef.current[sessionId];
    const parentRunId = detail?.children?.find((c) => c.childRunId === childRunId)?.parentRunId
      ?? resolveDelegationParentRunId(detail)
      ?? runSnapshotsRef.current[sessionId]?.runId
      ?? null;
    if (!parentRunId) return false;
    try {
      const result = await api.cancelRunChild(sessionId, parentRunId, childRunId);
      await refreshChildren(sessionId, parentRunId);
      const isPendingCancel = (result.state ?? '').trim().toUpperCase() === 'CANCEL_REQUESTED';
      pushToast({
        variant: 'info',
        title: result.cancelled && !isPendingCancel ? '已取消子任务' : '取消请求已提交',
        description: isPendingCancel
          ? `${childRunId} · 正在取消，等待安全收口`
          : `${childRunId} · ${result.state}`,
      });
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    }
  }

  async function refreshChildren(sessionIdParam?: string, parentRunIdParam?: string): Promise<void> {
    const sessionId = sessionIdParam ?? selectedSessionIdRef.current;
    if (!sessionId) return;
    await catalog.loadSession(sessionId, false, true);
    const detail = detailsRef.current[sessionId];
    // P1-04/P2-06: prefer the caller-provided parentRunId, then the backend-provided
    // eligibleParentRunId via the shared helper. Never infer from children[last].
    const parentRunId = parentRunIdParam
      ?? resolveDelegationParentRunId(detail)
      ?? null;
    if (parentRunId) {
      try {
        const remote = await api.listRunChildren(sessionId, parentRunId);
        if (mountedRef.current && Array.isArray(remote)) {
          catalog.setDetails((current) => {
            const currentDetail = current[sessionId];
            if (!currentDetail) return current;
            const others = (currentDetail.children ?? []).filter((item) => item.parentRunId !== parentRunId);
            return { ...current, [sessionId]: { ...currentDetail, children: [...others, ...remote] } };
          });
          // Update authoritative runSnapshot.children directly so stale snapshots never shadow fresh child polls.
          setRunSnapshots((current) => {
            const existing = current[sessionId];
            if (!existing || existing.runId !== parentRunId) return current;
            const next = { ...current, [sessionId]: { ...existing, children: remote } };
            runSnapshotsRef.current = next;
            return next;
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
    const currentSnapshot = runSnapshotsRef.current[sessionId];
    const snapshotMatchesTarget = Boolean(currentSnapshot && currentSnapshot.runId === runId);
    const currentDetail = detailsRef.current[sessionId];
    const targetRunState = (snapshotMatchesTarget
      ? currentSnapshot!.state
      : currentDetail?.runState ?? ''
    ).trim().toUpperCase();
    const targetHasUnknownOutcomes = snapshotMatchesTarget && (currentSnapshot!.unknownOutcomes?.length ?? 0) > 0;
    // Defensive guard matching Composer/runInteractionState: OUTCOME_UNKNOWN and pending CANCEL_REQUESTED cannot be cancelled again.
    if (
      (selectedSessionId === sessionId && interactionState.canCancel === false)
      || targetRunState === 'OUTCOME_UNKNOWN'
      || targetRunState === 'CANCEL_REQUESTED'
      || targetHasUnknownOutcomes
    ) {
      return;
    }
    managerRef.current?.markAbortRequested(runId);
    try {
      const commandResult = await api.sendRunCommand(sessionId, runId, {
        type: 'CANCEL',
        reason: '用户在 Agent Studio 中主动停止',
        operationKey: createOperationKey(),
      });
      const confirmedState = (commandResult?.state ?? '').trim().toUpperCase();
      // 10.5: immediately clear the optimistic eligibleParentRunId if it pointed to the
      // cancelled run, then refresh authoritative SessionDetail so it falls back to any prior
      // non-cancelled run or null.
      catalog.setDetails((current) => {
        const detail = current[sessionId];
        if (!detail || detail.eligibleParentRunId !== runId) return current;
        return { ...current, [sessionId]: { ...detail, eligibleParentRunId: null } };
      });
      // Refresh both the run snapshot (syncing stream state) and session snapshot so a stale
      // SUSPENDED RunSnapshot never overrides a terminal CANCELLED SessionDetail.runState.
      await Promise.all([
        refreshRunSnapshot(sessionId, runId, { syncStreamState: true }),
        refreshSessionSnapshot(sessionId),
      ]);
      if (confirmedState === 'CANCELLED') {
        pushToast({ variant: 'info', title: '已取消运行', description: '运行已安全进入终态' });
      } else {
        pushToast({ variant: 'info', title: '正在取消…', description: '取消请求已提交，正在等待安全收口' });
      }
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
    const loadContractsAndProfiles = async (): Promise<void> => {
      const [contractsResult, capabilitiesResult, profilesResult] = await Promise.allSettled([
        api.getOutputContracts(),
        api.getCapabilities(),
        api.getProfiles(),
      ]);
      if (cancelled) return;
      if (profilesResult.status === 'fulfilled' && Array.isArray(profilesResult.value)) {
        setProfiles(profilesResult.value);
      }
      if (contractsResult.status === 'fulfilled' && Array.isArray(contractsResult.value)) {
        setOutputContracts(contractsResult.value);
        return;
      }
      if (capabilitiesResult.status === 'fulfilled' && Array.isArray(capabilitiesResult.value?.outputContracts)) {
        setOutputContracts(capabilitiesResult.value.outputContracts ?? []);
      }
    };
    void loadContractsAndProfiles();
    return () => { cancelled = true; };
  }, []);

  // Load authoritative RunSnapshot whenever the selected session exposes an active, suspended, or latest run.
  useEffect(() => {
    if (!selectedSessionId) return;
    const detail = catalog.details[selectedSessionId];
    const runId = detail?.activeRunId ?? detail?.suspendedRunId ?? detail?.latestRunId ?? null;
    if (!runId) return;
    const existing = runSnapshotsRef.current[selectedSessionId];
    const detailState = (detail?.runState ?? '').trim().toUpperCase();
    const existingState = (existing?.state ?? '').trim().toUpperCase();
    if (existing?.runId === runId && (!detailState || detailState === existingState)) return;
    const stateDiverged = Boolean(detailState && existing?.runId === runId && detailState !== existingState);
    void refreshRunSnapshot(selectedSessionId, runId, stateDiverged ? { syncStreamState: true } : undefined);
  }, [selectedSessionId, catalog.details]);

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
  const runSnapshot = selectedSessionId ? runSnapshots[selectedSessionId] ?? null : null;
  const displayedRunId = activeRunId ?? suspendedRunId ?? detail?.latestRunId ?? runSnapshot?.runId ?? null;
  const snapshotMatchesDisplayed = Boolean(runSnapshot && displayedRunId && runSnapshot.runId === displayedRunId);
  const suspension = snapshotMatchesDisplayed
    ? (runSnapshot!.suspension ?? null)
    : (liveStream?.suspension ?? null);
  const runBudget = snapshotMatchesDisplayed
    ? (runSnapshot!.budget ?? liveStream?.budget ?? null)
    : (liveStream?.budget ?? null);
  // Single authoritative source: when runSnapshot matches the displayed run, NEVER fall back
  // from an empty `[]` to stale `liveStream.unknownOutcomes`.
  const unknownOutcomes = snapshotMatchesDisplayed
    ? (runSnapshot!.unknownOutcomes ?? [])
    : (liveStream?.unknownOutcomes ?? []);
  const loopGuardNotices = snapshotMatchesDisplayed
    ? (runSnapshot!.loopGuardNotices ?? [])
    : (liveStream?.loopGuardNotices ?? []);
  const streamGap = Boolean(liveStream?.streamGap);
  const selectedProfileKey = draftStorageKey(selectedSessionId);
  const selectedProfileId = sessionProfiles[selectedProfileKey] ?? null;
  const setSelectedProfileId = (profileId: string | null): void => {
    setSessionProfiles((current) => {
      const next = { ...current, [selectedProfileKey]: profileId };
      sessionProfilesRef.current = next;
      return next;
    });
  };
  const effectiveRunState = snapshotMatchesDisplayed
    ? (runSnapshot!.state ?? detail?.runState ?? selectedSession?.runState ?? null)
    : (detail?.runState ?? selectedSession?.runState ?? null);
  const interactionState = deriveRunInteractionState({
    activeRunId,
    suspendedRunId,
    runState: effectiveRunState,
    isRunning: Boolean(activeRunId),
    suspension,
    pendingApproval,
    unknownOutcomes,
    pendingApprovalCount: selectedSession?.pendingApprovalCount ?? 0,
    hasSession: Boolean(selectedSessionId),
  });
  const isWaitingApproval = interactionState.isBlocked;
  // System-managed CHILD_WAIT suspensions resume server-side without an operator click;
  // also poll when a suspended run has not yet loaded its batch snapshot so brief
  // CHILD_WAIT -> RUNNING -> APPROVAL races never leave the UI stuck syncing.
  useEffect(() => {
    const shouldPollSuspended = Boolean(selectedSessionId && suspendedRunId) && (
      interactionState.kind === 'waiting_children'
      || (!suspension && interactionState.kind !== 'awaiting_reconciliation')
    );
    if (!shouldPollSuspended || !selectedSessionId || !suspendedRunId) return;
    let cancelled = false;
    let timer: number | null = null;
    const watchedBatchId = suspension?.batchId ?? null;
    const watchedRunId = suspendedRunId;
    const watchedSessionId = selectedSessionId;
    const tick = async (): Promise<void> => {
      if (cancelled || !mountedRef.current) return;
      const seq = runSnapshotGuardRef.current.begin(watchedSessionId);
      try {
        const snapshot = await api.getRun(watchedSessionId, watchedRunId);
        if (cancelled || !mountedRef.current || !snapshot) return;
        if (runSnapshotGuardRef.current.isStale(watchedSessionId, seq)) return;
        const nextBatchId = snapshot.suspension?.batchId ?? null;
        const nextState = (snapshot.state ?? '').trim().toUpperCase();
        const transitioned = nextState !== 'SUSPENDED' || nextBatchId !== watchedBatchId;
        if (transitioned) {
          applyAuthoritativeSnapshot(watchedSessionId, snapshot, { syncStreamState: true });
          void refreshSessionSnapshot(watchedSessionId).then(() => {
            if (mountedRef.current) clearParkedStreamMessages(watchedSessionId, watchedRunId);
          });
          return;
        }
        applyAuthoritativeSnapshot(watchedSessionId, snapshot);
      } catch {
        // Transient read errors keep polling alive until the server wakes or the user cancels.
      }
      if (!cancelled) {
        timer = window.setTimeout(() => { void tick(); }, 700);
      }
    };
    timer = window.setTimeout(() => { void tick(); }, 500);
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [selectedSessionId, suspendedRunId, interactionState.kind, suspension?.batchId, Boolean(suspension)]);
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
    contextUsage: selectedSessionId ? liveStream?.contextUsage ?? catalog.contextUsages[selectedSessionId] ?? null : null,
    contextUsageLoading: selectedSessionId ? catalog.contextUsageLoading[selectedSessionId] ?? false : false,
    compactingBySessionId: catalog.compactingBySessionId,
    compacting: selectedSessionId ? Boolean(catalog.compactingBySessionId[selectedSessionId]) : false,
    isCompacting: selectedSessionId
      ? Boolean(catalog.compactingBySessionId[selectedSessionId]) || Boolean(liveStream?.isCompacting)
      : false,
    ...configController,
    profiles,
    selectedProfileId,
    setSelectedProfileId,
    drillOutcomeUnknown,
    setDrillOutcomeUnknown,
    activeRunId,
    suspendedRunId,
    runSnapshot,
    runBudget,
    suspension,
    unknownOutcomes,
    loopGuardNotices,
    streamGap,
    isRunning: Boolean(activeRunId),
    isWaitingApproval,
    interactionState,
    pendingApproval,
    connection: stream?.connection ?? (activeRunId ? 'connecting' : 'idle'),
    streamError: stream?.error ?? null,
    correctionStatus: liveStream?.correctionStatus ?? null,
    pendingDraft: selectedSessionId
      ? getPendingSubmission(pendingSubmits, selectedSessionId, 'composer')?.text ?? null
      : null,
    draftText: getSessionDraftText(selectedSessionId),
    setDraftText: (text: string) => setSessionDraftText(selectedSessionId, text),
    outputContracts,
    selectedOutputContractId,
    selectedOutputStrategy,
    setSelectedOutputContract: selectOutputContract,
    attachments: attachmentsController,
    children: snapshotMatchesDisplayed && runSnapshot?.children ? runSnapshot.children : (detail?.children ?? []),
    selectSession: catalog.setSelectedSessionId,
    createSession: catalog.createSession,
    renameSession: async (sessionId: string, title: string) => {
      const result = await catalog.renameSession(sessionId, title);
      // Fix 2: bump the title revision on successful manual rename so an in-flight optimistic
      // title rollback is refused (the user's manual rename must never be clobbered).
      if (result) bumpTitleRevision(sessionId);
      return result;
    },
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
      await Promise.all([refreshSessionApprovals(sessionId), refreshRunSnapshot(sessionId)]);
    },
    refreshRunSnapshot,
    manualResync,
    refreshTree: async () => { if (selectedSessionId) await catalog.loadTree(selectedSessionId, true); },
    refreshContextUsage: async () => { if (selectedSessionId) await catalog.loadContextUsage(selectedSessionId, false); },
    submit,
    submitSuspensionItem,
    resolveUnknownOutcome,
    refreshApprovals,
    spawnChild,
    waitChildren,
    cancelChild,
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
