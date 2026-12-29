/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { api, ApiError, errorMessage, errorTitle } from '../lib/api';
import { submissionFingerprint } from '../lib/attachmentFingerprint.ts';
import {
  ADMISSION_OUTCOME_UNKNOWN_MESSAGE,
  isAdmissionOutcomeUnknownError,
  isOutcomeUnknownError,
} from '../lib/errorCodes.ts';
import { matchOperationKey } from '../lib/operationRecovery.ts';
import { requiresAdmissionReconciliation, validateAcceptedRunResponse, validateRunCommandResponse } from '../lib/runAdmissionResponse.ts';
import { createOperationKey, sessionStorageRemove, sessionStorageSet, titleFromText } from '../lib/utils';
import type {
  AttachmentDraftController,
  ChatMessage,
  ComposerMode,
  ConfigMode,
  GuardrailNotice,
  OutputMode,
  PendingAdmissionRecovery,
  RunSnapshot,
  SessionDetail,
  SessionSummary,
  StreamState,
} from '../types';
import {
  bumpDraftRevision,
  currentDraftRevision,
  draftStorageKey,
  shouldClearDraftText,
  transferDraftRevision,
} from './draftRevisions.ts';
import {
  getSessionOutputSelection,
  removeSessionOutputSelection,
  resolveSessionOutputMode,
  setSessionOutputSelection,
  transferSessionOutputSelection,
} from './sessionOutputContract.ts';
import type { SessionOutputSelection, SessionOutputSelections } from './sessionOutputContract.ts';
import { planOptimisticTitleChange, resolveRollbackTitle } from './sessionTitle.ts';
import {
  PENDING_SUBMISSIONS_KEY,
  clearPendingSubmissionsForSession,
  computeUsedStagedAttachments,
  getPendingSubmission,
  initialDraftTexts,
  isAdmissionBannerVisible,
  isAdmissionOwner,
  readPendingAdmissionRecoveries,
  readPendingSubmissions,
  reconstructPendingAdmissionRecoveries,
  selectSubmissionFiles,
  setPendingSubmission as setPendingSubmissionSlot,
  settleableAttachmentIds,
  shouldSettleDraftText,
  writePendingAdmissionRecoveries,
} from './submissionOwnership.ts';
import type { PendingSubmission, PendingSubmissions, SubmissionSource } from './submissionOwnership.ts';
import {
  clearRunCommandKey,
  getOrCreateRunCommandKey,
  runCommandKeySlot,
} from './runCommandKeys.ts';
import type { AdoptRunTarget, RunSessionIds } from './useRunLifecycle';

export interface StudioSubmitOptions {
  files?: File[];
  outputMode?: OutputMode;
  outputContractId?: string | null;
  outputStrategy?: string;
  /** `'shortcut'` never consumes composer attachments, drafts, or output contract selections unless explicitly opted in. */
  source?: SubmissionSource;
  /** Opt-in flag allowing the Welcome multimodal shortcut to consume staged composer attachments on accept. */
  consumeStagedAttachments?: boolean;
}

interface UseRunAdmissionParams {
  mountedRef: MutableRefObject<boolean>;
  selectedSessionId: string | null;
  selectedSessionIdRef: MutableRefObject<string | null>;
  sessionsRef: MutableRefObject<SessionSummary[]>;
  detailsRef: MutableRefObject<Record<string, SessionDetail>>;
  configMode: ConfigMode | undefined;
  attachmentsController: AttachmentDraftController & {
    getAttachments: (sessionId: string | null) => Array<{ id: string; file: File }>;
    transferDrafts: (from: string | null, to: string) => void;
    removeAttachmentsByIds: (sessionId: string, ids: string[]) => void;
    clearSession: (sessionId: string) => void;
  };
  createSession: (title?: string) => Promise<SessionSummary | undefined>;
  setSessions: (updater: (current: SessionSummary[]) => SessionSummary[]) => void;
  setDetails: (updater: (current: Record<string, SessionDetail>) => Record<string, SessionDetail>) => void;
  tryAcquireSessionMutation: (sessionId: string, kind: 'compact' | 'branch' | 'submit') => boolean;
  releaseSessionMutation: (sessionId: string) => void;
  getSessionMutationKind: (sessionId: string) => string | null;
  getCurrentRunIds: (sessionId: string) => RunSessionIds;
  commitStreams: (updater: (current: Record<string, StreamState>) => Record<string, StreamState>) => void;
  ensureStream: (sessionId: string, runId: string, options?: { streamEpoch?: string | null; allowResume?: boolean }) => void;
  adoptRun: (sessionId: string, target: AdoptRunTarget) => Promise<RunSnapshot | null>;
  loadSessions: (notify?: boolean, background?: boolean) => Promise<unknown>;
  loadTree: (sessionId: string, notify?: boolean, background?: boolean) => Promise<boolean>;
  pushToast: (toast: { variant: 'success' | 'info' | 'error'; title: string; description?: string }) => void;
  notifyError: (error: unknown) => void;
}

/**
 * Owns submission, drafts, title rollback, session-scoped profiles/output contracts/drill flags
 * (P2 #23), and the unified admission-recovery workflow for `C0409` + ambiguous network/5xx
 * responses (P1 #1), strictly separated from tool `OUTCOME_UNKNOWN` (`B0400`).
 *
 * @author kongweiguang
 */
export function useRunAdmission(params: UseRunAdmissionParams) {
  const initialPendingRef = useRef<PendingSubmissions | null>(null);
  if (initialPendingRef.current === null) {
    initialPendingRef.current = readPendingSubmissions();
  }
  const initialRecoveriesRef = useRef<Record<string, PendingAdmissionRecovery> | null>(null);
  if (initialRecoveriesRef.current === null) {
    initialRecoveriesRef.current = reconstructPendingAdmissionRecoveries(
      initialPendingRef.current,
      readPendingAdmissionRecoveries(),
    );
  }
  const pendingCommandKeysRef = useRef(new Map<string, string>());
  const [drafts, setDrafts] = useState<Record<string, ChatMessage[]>>({});
  const [pendingSubmits, setPendingSubmits] = useState<PendingSubmissions>(initialPendingRef.current);
  const pendingSubmitsRef = useRef(pendingSubmits);
  const [pendingAdmissionRecoveries, setPendingAdmissionRecoveries] = useState<Record<string, PendingAdmissionRecovery>>(
    initialRecoveriesRef.current,
  );
  const pendingAdmissionRecoveriesRef = useRef<Record<string, PendingAdmissionRecovery>>(pendingAdmissionRecoveries);
  /** Tracks dismissed banner `operationKey` per session independently of durable pending ownership. */
  const [dismissedBannerKeys, setDismissedBannerKeys] = useState<Record<string, string>>({});
  const dismissedBannerKeysRef = useRef<Record<string, string>>(dismissedBannerKeys);
  const [sessionDraftTexts, setSessionDraftTexts] = useState<Record<string, string>>(
    () => initialDraftTexts(initialPendingRef.current!, draftStorageKey),
  );
  const sessionDraftTextsRef = useRef<Record<string, string>>(sessionDraftTexts);
  const draftRevisionsRef = useRef<Record<string, number>>((() => {
    const seeded: Record<string, number> = {};
    for (const [sessionId, recovery] of Object.entries(initialRecoveriesRef.current!)) {
      if (recovery.source === 'composer' && typeof recovery.submittedRevision === 'number') {
        seeded[draftStorageKey(sessionId)] = recovery.submittedRevision;
      }
    }
    return seeded;
  })());
  const titleRevisionRef = useRef<Map<string, number>>(new Map());
  const [sessionProfiles, setSessionProfiles] = useState<Record<string, string | null>>({});
  const sessionProfilesRef = useRef<Record<string, string | null>>(sessionProfiles);
  sessionProfilesRef.current = sessionProfiles;
  const [sessionOutputSelections, setSessionOutputSelections] = useState<SessionOutputSelections>({});
  const sessionOutputSelectionsRef = useRef<SessionOutputSelections>(sessionOutputSelections);
  sessionOutputSelectionsRef.current = sessionOutputSelections;
  /** Session-scoped failure drill toggle (P2 #23); auto-cleared when switching to LIVE mode. */
  const [drillBySession, setDrillBySession] = useState<Record<string, boolean>>({});
  const drillBySessionRef = useRef<Record<string, boolean>>(drillBySession);
  drillBySessionRef.current = drillBySession;
  /** Session-scoped input guardrail rejections surfaced calmly inline instead of error toasts. */
  const [inputGuardrailNotices, setInputGuardrailNotices] = useState<Record<string, GuardrailNotice[]>>({});
  const inputGuardrailNoticesRef = useRef<Record<string, GuardrailNotice[]>>(inputGuardrailNotices);
  inputGuardrailNoticesRef.current = inputGuardrailNotices;

  const paramsRef = useRef(params);
  paramsRef.current = params;
  void sessionDraftTexts;

  // Automatically clear failure-drill flags when switching runtime mode to LIVE (P2 #23).
  useEffect(() => {
    if (params.configMode === 'live' && Object.keys(drillBySessionRef.current).length > 0) {
      drillBySessionRef.current = {};
      setDrillBySession({});
    }
  }, [params.configMode]);

  function clearInputGuardrailNotices(sessionId: string): void {
    if (!(sessionId in inputGuardrailNoticesRef.current)) return;
    const next = { ...inputGuardrailNoticesRef.current };
    delete next[sessionId];
    inputGuardrailNoticesRef.current = next;
    setInputGuardrailNotices(next);
  }

  function dismissInputGuardrailNotice(noticeOrAt?: string): void {
    const sessionId = paramsRef.current.selectedSessionIdRef.current;
    if (!sessionId) return;
    const list = inputGuardrailNoticesRef.current[sessionId];
    if (!list || list.length === 0) return;
    if (!noticeOrAt) {
      clearInputGuardrailNotices(sessionId);
      return;
    }
    const filtered = list.filter((item) => item.at !== noticeOrAt);
    const next = { ...inputGuardrailNoticesRef.current };
    if (filtered.length > 0) next[sessionId] = filtered;
    else delete next[sessionId];
    inputGuardrailNoticesRef.current = next;
    setInputGuardrailNotices(next);
  }

  function detectInputGuardrailNotice(error: unknown, submittedText: string): GuardrailNotice | null {
    if (!(error instanceof ApiError)) return null;
    const meta = error.problem?.guardrail;
    const msg = errorMessage(error);
    const lower = msg.toLowerCase();
    const looksLikeInputGuard = Boolean(
      meta && (meta.stage ?? '').toUpperCase() === 'INPUT',
    ) || (
      error.status === 403
      && error.errorCode === 'A0403'
      && (lower.includes('prompt-injection')
        || lower.includes('prompt injection')
        || lower.includes('safety policy')
        || lower.includes('content length')
        || lower.includes('input guardrail'))
    );
    if (!looksLikeInputGuard) return null;
    return {
      stage: meta?.stage ?? 'INPUT',
      guardrailName: meta?.guardrailName
        ?? (lower.includes('prompt') ? 'PromptInjectionGuardrail' : 'InputGuardrail'),
      action: meta?.action ?? 'BLOCK',
      reason: msg,
      excerpt: submittedText || null,
      at: new Date().toISOString(),
    };
  }

  function setAdmissionRecovery(sessionId: string, recovery: PendingAdmissionRecovery | null): void {
    const next = { ...pendingAdmissionRecoveriesRef.current };
    if (recovery) next[sessionId] = recovery;
    else delete next[sessionId];
    pendingAdmissionRecoveriesRef.current = next;
    setPendingAdmissionRecoveries(next);
    writePendingAdmissionRecoveries(next);
  }

  function clearDismissedBanner(sessionId: string): void {
    if (!(sessionId in dismissedBannerKeysRef.current)) return;
    const next = { ...dismissedBannerKeysRef.current };
    delete next[sessionId];
    dismissedBannerKeysRef.current = next;
    setDismissedBannerKeys(next);
  }

  function markBannerDismissed(sessionId: string, operationKey: string): void {
    const next = { ...dismissedBannerKeysRef.current, [sessionId]: operationKey };
    dismissedBannerKeysRef.current = next;
    setDismissedBannerKeys(next);
  }

  function bumpTitleRevision(sessionId: string): number {
    const next = (titleRevisionRef.current.get(sessionId) ?? 0) + 1;
    titleRevisionRef.current.set(sessionId, next);
    return next;
  }

  function currentTitleRevision(sessionId: string): number {
    return titleRevisionRef.current.get(sessionId) ?? 0;
  }

  function restoreSessionTitle(
    sessionId: string,
    planned: { previousTitle: string; optimisticTitle: string; appliedRevision: number },
  ): void {
    const p = paramsRef.current;
    const currentDetail = p.detailsRef.current[sessionId];
    const currentSummary = p.sessionsRef.current.find((s) => s.sessionId === sessionId);
    const currentTitle = currentDetail?.title ?? currentSummary?.title ?? null;
    const rollbackTitle = resolveRollbackTitle(currentTitle, currentTitleRevision(sessionId), planned);
    if (rollbackTitle === null) return;
    p.setSessions((current) => current.map((session) =>
      session.sessionId === sessionId ? { ...session, title: rollbackTitle } : session));
    p.setDetails((current) => {
      const detail = current[sessionId];
      return detail ? { ...current, [sessionId]: { ...detail, title: rollbackTitle } } : current;
    });
  }

  function setSessionDraftText(sessionId: string | null, text: string): void {
    const key = draftStorageKey(sessionId);
    bumpDraftRevision(draftRevisionsRef.current, sessionId);
    const next = { ...sessionDraftTextsRef.current, [key]: text };
    sessionDraftTextsRef.current = next;
    setSessionDraftTexts(next);
  }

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
    return sessionDraftTextsRef.current[draftStorageKey(sessionId)] ?? '';
  }

  function clearSessionDraftText(sessionId: string | null): void {
    const key = draftStorageKey(sessionId);
    if (!(key in sessionDraftTextsRef.current)) return;
    const next = { ...sessionDraftTextsRef.current };
    delete next[key];
    sessionDraftTextsRef.current = next;
    setSessionDraftTexts(next);
  }

  function setPendingSubmission(sessionId: string, channel: SubmissionSource, submission: PendingSubmission | null): void {
    const next = setPendingSubmissionSlot(pendingSubmitsRef.current, sessionId, channel, submission);
    pendingSubmitsRef.current = next;
    setPendingSubmits(next);
    if (Object.keys(next).length > 0) sessionStorageSet(PENDING_SUBMISSIONS_KEY, JSON.stringify(next));
    else sessionStorageRemove(PENDING_SUBMISSIONS_KEY);
  }

  function selectOutputContract(contractId: string | null, strategy?: string): void {
    const mode: OutputMode = contractId && contractId.trim() ? 'CONTRACT' : 'PROFILE_DEFAULT';
    const next = setSessionOutputSelection(
      sessionOutputSelectionsRef.current,
      paramsRef.current.selectedSessionIdRef.current,
      contractId,
      strategy,
      mode,
    );
    sessionOutputSelectionsRef.current = next;
    setSessionOutputSelections(next);
  }

  function setSelectedOutputPolicy(mode: OutputMode, contractId: string | null, strategy?: string): void {
    const effectiveContractId = mode === 'CONTRACT' ? contractId : null;
    const next = setSessionOutputSelection(
      sessionOutputSelectionsRef.current,
      paramsRef.current.selectedSessionIdRef.current,
      effectiveContractId,
      strategy,
      mode,
    );
    sessionOutputSelectionsRef.current = next;
    setSessionOutputSelections(next);
  }

  function moveSessionOutputSelection(fromSessionId: string | null, toSessionId: string): void {
    const next = transferSessionOutputSelection(sessionOutputSelectionsRef.current, fromSessionId, toSessionId);
    if (next === sessionOutputSelectionsRef.current) return;
    sessionOutputSelectionsRef.current = next;
    setSessionOutputSelections(next);
  }

  function transferSessionProfile(fromSessionId: string | null, toSessionId: string): void {
    const fromKey = draftStorageKey(fromSessionId);
    const toKey = draftStorageKey(toSessionId);
    if (fromKey === toKey || !(fromKey in sessionProfilesRef.current)) return;
    const next = { ...sessionProfilesRef.current, [toKey]: sessionProfilesRef.current[fromKey] };
    delete next[fromKey];
    sessionProfilesRef.current = next;
    setSessionProfiles(next);
  }

  function transferSessionDrill(fromSessionId: string | null, toSessionId: string): void {
    const fromKey = draftStorageKey(fromSessionId);
    const toKey = draftStorageKey(toSessionId);
    if (fromKey === toKey || !(fromKey in drillBySessionRef.current)) return;
    const next = { ...drillBySessionRef.current, [toKey]: drillBySessionRef.current[fromKey] };
    delete next[fromKey];
    drillBySessionRef.current = next;
    setDrillBySession(next);
  }

  function setDrillForSession(sessionId: string | null, enabled: boolean): void {
    const key = draftStorageKey(sessionId);
    const next = { ...drillBySessionRef.current };
    if (enabled && paramsRef.current.configMode !== 'live') next[key] = true;
    else delete next[key];
    drillBySessionRef.current = next;
    setDrillBySession(next);
  }

  function setSelectedProfileId(profileId: string | null): void {
    const key = draftStorageKey(paramsRef.current.selectedSessionIdRef.current);
    const next = { ...sessionProfilesRef.current, [key]: profileId };
    sessionProfilesRef.current = next;
    setSessionProfiles(next);
  }

  function settleAcceptedSubmission(
    sessionId: string,
    source: SubmissionSource,
    submittedAttachmentIds: string[],
    submittedRevision: number,
    expectedOperationKey?: string,
    consumeStagedAttachments = false,
  ): void {
    const currentPending = getPendingSubmission(pendingSubmitsRef.current, sessionId, source);
    const currentRecovery = pendingAdmissionRecoveriesRef.current[sessionId];
    if (expectedOperationKey && !isAdmissionOwner(currentRecovery, currentPending, expectedOperationKey)) {
      return;
    }
    const effectiveConsumeStaged = consumeStagedAttachments || Boolean(currentPending?.consumeStagedAttachments);
    if (!expectedOperationKey || currentPending?.operationKey === expectedOperationKey) {
      setPendingSubmission(sessionId, source, null);
    }
    if (!expectedOperationKey || currentRecovery?.operationKey === expectedOperationKey) {
      setAdmissionRecovery(sessionId, null);
      clearDismissedBanner(sessionId);
    }
    setDrafts((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    const removableIds = settleableAttachmentIds(source, submittedAttachmentIds, effectiveConsumeStaged);
    if (removableIds.length > 0) {
      paramsRef.current.attachmentsController.removeAttachmentsByIds(sessionId, removableIds);
    }
    if (shouldSettleDraftText(source, shouldClearDraftText(draftRevisionsRef.current, sessionId, submittedRevision))) {
      clearSessionDraftText(sessionId);
    }
  }

  /**
   * Unified admission-recovery workflow for `C0409` AND ambiguous network/5xx failures (P1 #1).
   * Preserves the original `operationKey`, queries `/operations/{operationKey}`, and adopts
   * matched runs through the SINGLE `adoptRun()` dispatcher (P1 #4).
   */
  async function runAdmissionReconciliation(
    sessionId: string,
    operationKey: string,
    options: {
      text: string;
      source: SubmissionSource;
      errorMessage: string;
      submittedAttachmentIds?: string[];
      submittedRevision?: number;
      fingerprint?: string;
      contractId?: string | null;
      optimisticMessage?: ChatMessage;
      rollbackOptimisticTitle?: () => void;
      /**
       * Set only when entering directly from `submit()` under the mutation lock, allowing a
       * newly ambiguous submission to supersede an earlier recovery banner if its pending slot
       * is still intact.
       */
      allowTakeover?: boolean;
    },
  ): Promise<boolean> {
    const p = paramsRef.current;
    const ownsSession = (): boolean => isAdmissionOwner(
      pendingAdmissionRecoveriesRef.current[sessionId],
      getPendingSubmission(pendingSubmitsRef.current, sessionId, options.source),
      operationKey,
    );
    const canEnter = options.allowTakeover
      ? getPendingSubmission(pendingSubmitsRef.current, sessionId, options.source)?.operationKey === operationKey
      : ownsSession();
    if (!canEnter) {
      return false;
    }

    const recoveryMeta = {
      ...(options.submittedRevision !== undefined ? { submittedRevision: options.submittedRevision } : {}),
      ...(options.submittedAttachmentIds !== undefined ? { submittedAttachmentIds: options.submittedAttachmentIds } : {}),
      ...(options.fingerprint !== undefined ? { fingerprint: options.fingerprint } : {}),
      ...(options.contractId !== undefined ? { contractId: options.contractId } : {}),
    };
    clearDismissedBanner(sessionId);
    setAdmissionRecovery(sessionId, {
      sessionId,
      operationKey,
      text: options.text,
      source: options.source,
      errorMessage: options.errorMessage,
      lastCheckedAt: new Date().toISOString(),
      status: 'CHECKING',
      ...recoveryMeta,
    });

    let matchedOperation: { runId: string; state: string; streamEpoch?: string | null } | null = null;
    try {
      const operation = await api.lookupOperation(sessionId, operationKey);
      const matched = matchOperationKey(operation, operationKey);
      if (p.mountedRef.current && matched) {
        matchedOperation = {
          runId: matched.runId,
          state: matched.state,
          streamEpoch: matched.streamEpoch ?? null,
        };
      }
    } catch {
      // Lookup itself can fail offline or return 5xx; keep operationKey for explicit retry.
    }

    if (!p.mountedRef.current || !ownsSession()) {
      return false;
    }

    if (matchedOperation) {
      if (options.submittedRevision !== undefined) {
        settleAcceptedSubmission(
          sessionId,
          options.source,
          options.submittedAttachmentIds ?? [],
          options.submittedRevision,
          operationKey,
        );
      } else {
        if (getPendingSubmission(pendingSubmitsRef.current, sessionId, options.source)?.operationKey === operationKey) {
          setPendingSubmission(sessionId, options.source, null);
        }
        if (pendingAdmissionRecoveriesRef.current[sessionId]?.operationKey === operationKey) {
          setAdmissionRecovery(sessionId, null);
        }
      }
      await p.adoptRun(sessionId, {
        runId: matchedOperation.runId,
        state: matchedOperation.state,
        streamEpoch: matchedOperation.streamEpoch ?? null,
        contractId: options.contractId ?? null,
        accepted: true,
        initialMessages: options.optimisticMessage ? [options.optimisticMessage] : [],
        hydrateSnapshot: true,
      });
      await Promise.all([
        p.loadTree(sessionId, false, true),
        p.loadSessions(false, true),
      ]);
      p.pushToast({
        variant: 'info',
        title: '已确认并接管提交记录',
        description: `操作键 ${operationKey} 已匹配到运行 ${matchedOperation.runId}`,
      });
      return true;
    }

    // Refresh authoritative session detail so sidebar/history reflect reality without discarding operationKey.
    try {
      const refreshed = await api.getSession(sessionId);
      if (!p.mountedRef.current || !ownsSession()) {
        return false;
      }
      p.setDetails((current) => ({ ...current, [sessionId]: refreshed }));
    } catch {
      // Session refresh failure keeps recovery banner visible with original operationKey.
    }

    if (!p.mountedRef.current || !ownsSession()) {
      return false;
    }

    options.rollbackOptimisticTitle?.();
    setAdmissionRecovery(sessionId, {
      sessionId,
      operationKey,
      text: options.text,
      source: options.source,
      errorMessage: options.errorMessage,
      lastCheckedAt: new Date().toISOString(),
      status: 'NOT_FOUND_UNCERTAIN',
      ...recoveryMeta,
    });
    return false;
  }

  /** Explicit user-triggered reconciliation button action for pending `C0409`/ambiguous admission. */
  async function reconcilePendingAdmission(sessionIdParam?: string): Promise<boolean> {
    const p = paramsRef.current;
    const sessionId = sessionIdParam ?? p.selectedSessionIdRef.current;
    if (!sessionId) return false;
    if (!p.tryAcquireSessionMutation(sessionId, 'submit')) {
      p.pushToast({
        variant: 'info',
        title: '正在处理中',
        description: '当前有提交或核查操作正在进行，请稍后再试',
      });
      return false;
    }
    try {
      const recovery = pendingAdmissionRecoveriesRef.current[sessionId];
      const preferredSource: SubmissionSource = recovery?.source ?? 'composer';
      const pendingForSource = getPendingSubmission(pendingSubmitsRef.current, sessionId, preferredSource)
        ?? getPendingSubmission(pendingSubmitsRef.current, sessionId, 'composer')
        ?? getPendingSubmission(pendingSubmitsRef.current, sessionId, 'shortcut');
      const operationKey = recovery?.operationKey ?? pendingForSource?.operationKey ?? null;
      if (!operationKey) return false;
      const source: SubmissionSource = recovery?.source ?? pendingForSource?.source ?? 'composer';
      const found = await runAdmissionReconciliation(sessionId, operationKey, {
        text: recovery?.text ?? pendingForSource?.text ?? '',
        source,
        errorMessage: recovery?.errorMessage ?? ADMISSION_OUTCOME_UNKNOWN_MESSAGE,
        submittedAttachmentIds: recovery?.submittedAttachmentIds ?? pendingForSource?.submittedAttachmentIds ?? [],
        submittedRevision: recovery?.submittedRevision ?? pendingForSource?.submittedRevision,
        fingerprint: recovery?.fingerprint ?? pendingForSource?.fingerprint,
        contractId: recovery?.contractId ?? pendingForSource?.contractId ?? null,
      });
      if (!found && isAdmissionOwner(
        pendingAdmissionRecoveriesRef.current[sessionId],
        getPendingSubmission(pendingSubmitsRef.current, sessionId, source),
        operationKey,
      )) {
        p.pushToast({
          variant: 'info',
          title: '仍未确认该次提交',
          description: '服务端暂未查询到对应运行记录，可稍后再次核查或确认放弃后重新发送',
        });
      }
      return found;
    } finally {
      p.releaseSessionMutation(sessionId);
    }
  }

  /**
   * Hides the uncertain-admission notice banner while preserving durable `operationKey` ownership
   * so an identical retry reuses the original key until reconciled, rejected, or abandoned.
   */
  function dismissPendingAdmission(sessionIdParam?: string): void {
    const sessionId = sessionIdParam ?? paramsRef.current.selectedSessionIdRef.current;
    if (!sessionId) return;
    const recovery = pendingAdmissionRecoveriesRef.current[sessionId];
    if (!recovery) return;
    markBannerDismissed(sessionId, recovery.operationKey);
  }

  async function submit(text: string, mode: ComposerMode = 'steer', options: StudioSubmitOptions = {}): Promise<boolean> {
    const p = paramsRef.current;
    const normalized = text.trim();
    const sessionIdBefore = p.selectedSessionIdRef.current;
    const source: SubmissionSource = options.source ?? 'composer';
    const submittedRevision = currentDraftRevision(draftRevisionsRef.current, sessionIdBefore);
    const selectedRuns = sessionIdBefore ? p.getCurrentRunIds(sessionIdBefore) : { active: null, suspended: null };
    const staged = p.attachmentsController.getAttachments(sessionIdBefore);
    const files = selectSubmissionFiles(source, options.files, staged.map((item) => item.file), Boolean(selectedRuns.active));
    const hasFiles = files.length > 0;
    if (!normalized && !hasFiles) return false;

    if (selectedRuns.suspended) {
      p.pushToast({
        variant: 'info',
        title: '当前会话正在等待处理',
        description: '请先处理上方待办卡片或取消本次运行，再发送新消息',
      });
      return false;
    }

    if (sessionIdBefore && selectedRuns.active) {
      if (hasFiles) {
        p.pushToast({
          variant: 'info',
          title: '运行中暂不支持附件',
          description: '请等待当前回复结束后再发送附件或结构化输出请求',
        });
        return false;
      }
      if (!normalized) return false;
      const runningSessionId = sessionIdBefore;
      const runningRunId = selectedRuns.active;
      const commandKeySlot = runCommandKeySlot(runningSessionId, runningRunId, mode, normalized);
      const commandKey = getOrCreateRunCommandKey(pendingCommandKeysRef.current, commandKeySlot, createOperationKey);
      try {
        p.ensureStream(runningSessionId, runningRunId);
        const response = validateRunCommandResponse(await api.sendRunCommand(runningSessionId, runningRunId, {
          type: mode === 'steer' ? 'STEER' : 'FOLLOW_UP',
          text: normalized,
          operationKey: commandKey,
        }), {
          sessionId: runningSessionId,
          runId: runningRunId,
          command: mode === 'steer' ? 'STEER' : 'FOLLOW_UP',
        });
        if (!response.accepted) {
          clearRunCommandKey(pendingCommandKeysRef.current, commandKeySlot);
          p.pushToast({
            variant: 'info',
            title: '运行命令未接收',
            description: `服务端返回状态：${response.state}`,
          });
          return false;
        }
        clearRunCommandKey(pendingCommandKeysRef.current, commandKeySlot);
        if (shouldSettleDraftText(source, shouldClearDraftText(draftRevisionsRef.current, runningSessionId, submittedRevision))) {
          clearSessionDraftText(runningSessionId);
        }
        const optimistic: ChatMessage = {
          entryId: `local-${commandKey}`,
          parentId: null,
          type: 'message',
          role: 'user',
          text: normalized,
          createdAt: new Date().toISOString(),
          pending: true,
        };
        p.commitStreams((current) => {
          const stream = current[runningSessionId];
          return stream?.runId === runningRunId
            ? {
              ...current,
              [runningSessionId]: {
                ...stream,
                messages: stream.messages.some((message) => message.entryId === optimistic.entryId)
                  ? stream.messages
                  : [...stream.messages, optimistic],
              },
            }
            : current;
        });
        p.pushToast({
          variant: 'success',
          title: mode === 'steer' ? '即时引导已送达' : '已加入后续队列',
          description: mode === 'steer' ? '将在当前工具轮结束后注入' : '当前回复结束后继续执行',
        });
        return true;
      } catch (error) {
        // Status-0 command failures are ambiguous; keep their key so an identical retry is idempotent.
        if (
          error instanceof ApiError
          && error.status >= 400
          && error.status < 500
          && !error.retryable
          && !isAdmissionOutcomeUnknownError(error)
          && !isOutcomeUnknownError(error)
        ) {
          clearRunCommandKey(pendingCommandKeysRef.current, commandKeySlot);
        }
        p.notifyError(error);
        return false;
      }
    }

    // Check per-session mutation lock before starting a new run (coordinates compact/branch/submit, P2 #16).
    if (sessionIdBefore && p.getSessionMutationKind(sessionIdBefore)) {
      const kind = p.getSessionMutationKind(sessionIdBefore);
      p.pushToast({
        variant: 'info',
        title: kind === 'compact' ? '上下文压缩中' : '当前有操作正在进行',
        description: '请等待当前操作完成后再发送新消息',
      });
      return false;
    }

    let targetSessionId = sessionIdBefore;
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
      const created = await p.createSession(fallbackTitle);
      if (!created) return false;
      targetSessionId = created.sessionId;
      p.attachmentsController.transferDrafts(sessionIdBefore, targetSessionId);
      transferSessionDraftText(sessionIdBefore, targetSessionId);
      moveSessionOutputSelection(sessionIdBefore, targetSessionId);
      transferSessionProfile(sessionIdBefore, targetSessionId);
      transferSessionDrill(sessionIdBefore, targetSessionId);
    }
    const effectiveTarget = targetSessionId;

    if (!p.tryAcquireSessionMutation(effectiveTarget, 'submit')) {
      p.pushToast({
        variant: 'info',
        title: '正在提交中',
        description: '请等待上一条请求确认后再发送',
      });
      return false;
    }

    try {
      if (normalized) {
        const currentTitle = p.detailsRef.current[effectiveTarget]?.title
          ?? p.sessionsRef.current.find((s) => s.sessionId === effectiveTarget)?.title
          ?? '';
        const titleChange = planOptimisticTitleChange(currentTitle, normalized);
        if (titleChange) {
          previousTitle = titleChange.previousTitle;
          optimisticTitle = titleChange.nextTitle;
          optimisticTitleApplied = true;
          optimisticTitleAppliedRevision = bumpTitleRevision(effectiveTarget);
          p.setSessions((current) => current.map((session) =>
            session.sessionId === effectiveTarget ? { ...session, title: titleChange.nextTitle } : session));
          p.setDetails((current) => {
            const detail = current[effectiveTarget];
            return detail ? { ...current, [effectiveTarget]: { ...detail, title: titleChange.nextTitle } } : current;
          });
        }
      }

      const sessionSelection = getSessionOutputSelection(sessionOutputSelectionsRef.current, effectiveTarget);
      const contractInput = options.outputContractId !== undefined
        ? options.outputContractId
        : sessionSelection.contractId;
      const contractId = contractInput && contractInput.trim() ? contractInput.trim() : null;
      const outputMode: OutputMode | undefined = options.outputMode
        ?? (options.outputContractId === null
          ? 'NONE'
          : contractId
            ? 'CONTRACT'
            : resolveSessionOutputMode(sessionSelection));
      const rawStrategy = options.outputStrategy ?? sessionSelection.strategy;
      const normalizedStrategy = rawStrategy && rawStrategy.trim() ? rawStrategy.trim().toUpperCase() : undefined;
      const strategy = outputMode === 'NONE'
        ? undefined
        : contractId
          ? (normalizedStrategy ?? 'AUTO')
          : (options.outputStrategy && normalizedStrategy && normalizedStrategy !== 'AUTO'
            ? normalizedStrategy
            : undefined);
      const profileKey = draftStorageKey(effectiveTarget);
      const selectedProfile = sessionProfilesRef.current[profileKey] ?? null;
      const drillEnabled = p.configMode !== 'live' && Boolean(drillBySessionRef.current[profileKey]);

      const fingerprint = await submissionFingerprint(
        normalized,
        files,
        contractId,
        strategy,
        selectedProfile,
        drillEnabled,
        outputMode,
      );
      if (files.length > 0 && fingerprint === null) {
        if (optimisticTitleApplied && previousTitle !== null && optimisticTitle !== null) {
          restoreSessionTitle(effectiveTarget, {
            previousTitle,
            optimisticTitle,
            appliedRevision: optimisticTitleAppliedRevision,
          });
        }
        p.pushToast({
          variant: 'error',
          title: '附件无法读取',
          description: '无法计算附件内容指纹，已取消本次提交以避免误复用操作键。请重新选择文件后重试。',
        });
        return false;
      }

      const consumeStaged = Boolean(options.consumeStagedAttachments);
      const usedStagedAttachments = computeUsedStagedAttachments(
        source,
        options.files,
        staged.map((item) => item.file),
        consumeStaged,
      );
      const submittedAttachmentIds = usedStagedAttachments ? staged.map((item) => item.id) : [];

      const existingPending = getPendingSubmission(pendingSubmitsRef.current, effectiveTarget, source);
      const operationKey = existingPending
        && existingPending.text === normalized
        && (!existingPending.fingerprint || existingPending.fingerprint === fingerprint)
        ? existingPending.operationKey
        : createOperationKey();
      setPendingSubmission(effectiveTarget, source, {
        operationKey,
        text: normalized,
        ...(fingerprint ? { fingerprint } : {}),
        submittedAttachmentIds,
        submittedRevision,
        contractId,
        source,
        ...(consumeStaged ? { consumeStagedAttachments: true } : {}),
      });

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
        const accepted = validateAcceptedRunResponse(await api.startRun(effectiveTarget, {
          ...(normalized ? { text: normalized } : {}),
          operationKey,
          mode: 'start',
          ...(selectedProfile ? { profileId: selectedProfile } : {}),
          ...(outputMode ? { outputMode } : {}),
          ...(contractId ? { outputContractId: contractId } : {}),
          ...(strategy ? { outputStrategy: strategy } : {}),
          ...(drillEnabled ? { drillOutcomeUnknown: true } : {}),
          ...(hasFiles ? { files } : {}),
        }), effectiveTarget, operationKey);
        if (drillEnabled) setDrillForSession(effectiveTarget, false);

        settleAcceptedSubmission(
          effectiveTarget,
          source,
          submittedAttachmentIds,
          submittedRevision,
          undefined,
          consumeStaged,
        );
        clearInputGuardrailNotices(effectiveTarget);

        // Adopt through the SINGLE shared dispatcher (P1 #4): handles ACCEPTED, RUNNING,
        // CANCEL_REQUESTED, SUSPENDED, OUTCOME_UNKNOWN, COMPLETED, FAILED, CANCELLED uniformly!
        await p.adoptRun(effectiveTarget, {
          runId: accepted.runId,
          state: accepted.state,
          streamEpoch: accepted.streamEpoch ?? null,
          cursor: accepted.cursor ?? null,
          profileId: accepted.profileId ?? selectedProfile,
          contractId,
          accepted: true,
          initialMessages: [optimistic],
          // Hydrate when the accepted state might already be terminal/parked (idempotent duplicate start).
          hydrateSnapshot: !['ACCEPTED', 'RUNNING'].includes(accepted.state.trim().toUpperCase()),
        });
        return true;
      } catch (error) {
        removeOptimisticDraft();
        // Tool OUTCOME_UNKNOWN (`B0400`) is strictly separate from admission recovery (`C0409`).
        if (isOutcomeUnknownError(error)) {
          rollbackOptimisticTitle();
          p.notifyError(error);
          return false;
        }
        // Unify C0409 AND ambiguous network/5xx into ONE admission-recovery workflow (P1 #1).
        const requiresAdmissionRecovery = requiresAdmissionReconciliation(error);
        if (!requiresAdmissionRecovery) {
          setPendingSubmission(effectiveTarget, source, null);
          setAdmissionRecovery(effectiveTarget, null);
          clearDismissedBanner(effectiveTarget);
          rollbackOptimisticTitle();
          const inputNotice = detectInputGuardrailNotice(error, normalized);
          if (inputNotice) {
            const existing = inputGuardrailNoticesRef.current[effectiveTarget] ?? [];
            const next = { ...inputGuardrailNoticesRef.current, [effectiveTarget]: [...existing, inputNotice] };
            inputGuardrailNoticesRef.current = next;
            setInputGuardrailNotices(next);
            return false;
          }
          p.notifyError(error);
          return false;
        }
        const reconciled = await runAdmissionReconciliation(effectiveTarget, operationKey, {
          text: normalized,
          source,
          errorMessage: isAdmissionOutcomeUnknownError(error)
            ? ADMISSION_OUTCOME_UNKNOWN_MESSAGE
            : errorMessage(error),
          submittedAttachmentIds,
          submittedRevision,
          ...(fingerprint ? { fingerprint } : {}),
          contractId,
          optimisticMessage: optimistic,
          rollbackOptimisticTitle,
          allowTakeover: true,
        });
        if (!reconciled) {
          p.pushToast({
            variant: 'error',
            title: isAdmissionOutcomeUnknownError(error) ? '启动结果未确认 — 请先核查状态' : errorTitle(error),
            description: `${isAdmissionOutcomeUnknownError(error) ? ADMISSION_OUTCOME_UNKNOWN_MESSAGE : errorMessage(error)}；已保留原操作键与草稿，可点击核查状态`,
          });
        }
        return reconciled;
      }
    } finally {
      p.releaseSessionMutation(effectiveTarget);
    }
  }

  function clearAdmissionStateForSession(sessionId: string): void {
    const nextPending = clearPendingSubmissionsForSession(pendingSubmitsRef.current, sessionId);
    pendingSubmitsRef.current = nextPending;
    setPendingSubmits(nextPending);
    if (Object.keys(nextPending).length > 0) sessionStorageSet(PENDING_SUBMISSIONS_KEY, JSON.stringify(nextPending));
    else sessionStorageRemove(PENDING_SUBMISSIONS_KEY);
    setAdmissionRecovery(sessionId, null);
    clearDismissedBanner(sessionId);
    clearInputGuardrailNotices(sessionId);

    const nextOutput = removeSessionOutputSelection(sessionOutputSelectionsRef.current, sessionId);
    if (nextOutput !== sessionOutputSelectionsRef.current) {
      sessionOutputSelectionsRef.current = nextOutput;
      setSessionOutputSelections(nextOutput);
    }
    const key = draftStorageKey(sessionId);
    if (key in sessionProfilesRef.current) {
      const nextProfiles = { ...sessionProfilesRef.current };
      delete nextProfiles[key];
      sessionProfilesRef.current = nextProfiles;
      setSessionProfiles(nextProfiles);
    }
    if (key in drillBySessionRef.current) {
      const nextDrill = { ...drillBySessionRef.current };
      delete nextDrill[key];
      drillBySessionRef.current = nextDrill;
      setDrillBySession(nextDrill);
    }
    setDrafts((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }

  const activeOutputSelection: SessionOutputSelection = getSessionOutputSelection(
    sessionOutputSelections,
    params.selectedSessionId,
  );
  const selectedProfileKey = draftStorageKey(params.selectedSessionId);
  const selectedProfileId = sessionProfiles[selectedProfileKey] ?? null;
  const drillOutcomeUnknown = params.configMode !== 'live' && Boolean(drillBySession[selectedProfileKey]);
  const rawPendingAdmissionRecovery = params.selectedSessionId
    ? (pendingAdmissionRecoveries[params.selectedSessionId] ?? null)
    : null;
  const dismissedKey = params.selectedSessionId
    ? (dismissedBannerKeys[params.selectedSessionId] ?? null)
    : null;
  const pendingAdmissionRecovery = isAdmissionBannerVisible(rawPendingAdmissionRecovery, dismissedKey)
    ? rawPendingAdmissionRecovery
    : null;
  const pendingDraft = params.selectedSessionId
    ? getPendingSubmission(pendingSubmits, params.selectedSessionId, 'composer')?.text ?? null
    : null;

  return {
    drafts,
    draftText: getSessionDraftText(params.selectedSessionId),
    setDraftText: (text: string) => setSessionDraftText(params.selectedSessionId, text),
    pendingDraft,
    pendingAdmissionRecovery,
    reconcilePendingAdmission,
    dismissPendingAdmission,
    inputGuardrailNotices: params.selectedSessionId
      ? (inputGuardrailNotices[params.selectedSessionId] ?? [])
      : [],
    dismissInputGuardrailNotice,
    selectedProfileId,
    setSelectedProfileId,
    selectedOutputMode: resolveSessionOutputMode(activeOutputSelection),
    selectedOutputContractId: activeOutputSelection.contractId,
    selectedOutputStrategy: activeOutputSelection.strategy,
    setSelectedOutputContract: selectOutputContract,
    setSelectedOutputPolicy,
    drillOutcomeUnknown,
    setDrillOutcomeUnknown: (enabled: boolean) => setDrillForSession(params.selectedSessionIdRef.current, enabled),
    bumpTitleRevision,
    submit,
    clearAdmissionStateForSession,
  };
}
