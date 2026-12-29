/* SPDX-License-Identifier: Apache-2.0 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, errorMessage, errorTitle } from '../lib/api';
import {
  ADMISSION_OUTCOME_UNKNOWN_MESSAGE,
  OUTCOME_UNKNOWN_MESSAGE,
  isAdmissionOutcomeUnknownError,
  isOutcomeUnknownError,
} from '../lib/errorCodes.ts';
import { deriveRunInteractionState, canMutateSessionState } from '../lib/runInteractionState.ts';
import type { RunInteractionState } from '../lib/runInteractionState.ts';
import { mergeMessages } from '../lib/stream';
import type {
  AttachmentDraftController,
  ChatMessage,
  ChildRun,
  CompactOutcome,
  ComposerMode,
  ConfigTestResult,
  ConnectionState,
  GuardrailNotice,
  LoopGuardNotice,
  OpenedChildSession,
  OutcomeDispositionRequest,
  OutputContract,
  OutputMode,
  PendingAdmissionRecovery,
  ProfileSummary,
  RunBudgetView,
  RunSnapshot,
  SessionContextUsage,
  SessionDetail,
  SessionSummary,
  SessionTree,
  SubRunLiveEvent,
  SuspensionBatch,
  SuspensionSubmitRequest,
  TerminalFailure,
  ToolOutputSlice,
  UnknownOutcome,
  WaitChildrenResponse,
} from '../types';
import { useToast } from '../components/ui/ToastProvider';
import { useAttachments } from './useAttachments';
import { useChildRuns } from './useChildRuns';
import type { WaitChildrenOptions } from './useChildRuns';
import { useConfigController } from './useConfigController';
import { useRunActions } from './useRunActions';
import { useRunAdmission } from './useRunAdmission';
import type { StudioSubmitOptions } from './useRunAdmission';
import { useRunLifecycle } from './useRunLifecycle';
import { useSessionCatalog } from './useSessionCatalog';
import { useSuspensionActions } from './useSuspensionActions';
import type { SuspensionActionOutcome } from './useSuspensionActions';

export type { StudioSubmitOptions, WaitChildrenOptions };
export type ActionOutcome = SuspensionActionOutcome;

export interface StudioContextValue {
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  sessionsError: string | null;
  selectedSessionId: string | null;
  selectedSession?: SessionSummary;
  detail?: SessionDetail;
  tree?: SessionTree;
  messages: ChatMessage[];
  /** Monotonic revision bumped when merged message content changes (avoids full-history serialization). */
  contentRevision: number;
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
  configGeneration: ReturnType<typeof useConfigController>['configGeneration'];
  saving: boolean;
  health: ReturnType<typeof useConfigController>['health'];
  settingsDraft: ReturnType<typeof useConfigController>['settingsDraft'];
  updateSettingsDraft: ReturnType<typeof useConfigController>['updateSettingsDraft'];
  resetSettingsDraft: ReturnType<typeof useConfigController>['resetSettingsDraft'];
  lastLiveDraft: ReturnType<typeof useConfigController>['lastLiveDraft'];
  setLastLiveDraft: ReturnType<typeof useConfigController>['setLastLiveDraft'];
  credentialDraft: ReturnType<typeof useConfigController>['credentialDraft'];
  updateApiKeyDraft: ReturnType<typeof useConfigController>['updateApiKeyDraft'];
  updateClearApiKeyDraft: ReturnType<typeof useConfigController>['updateClearApiKeyDraft'];
  clearUnsavedCredential: ReturnType<typeof useConfigController>['clearUnsavedCredential'];
  validateConfig: ReturnType<typeof useConfigController>['validateConfig'];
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
  guardrailNotices: GuardrailNotice[];
  dismissGuardrailNotice: (at?: string) => void;
  forwardedSubRunEvents: SubRunLiveEvent[];
  streamGap: boolean;
  /** True when SSE retry/gap recovery exhausted while the backend run may still be active. */
  transportExhausted: boolean;
  /** Unresolved C0409 / ambiguous admission recovery (strictly separate from tool OUTCOME_UNKNOWN). */
  pendingAdmissionRecovery: PendingAdmissionRecovery | null;
  reconcilePendingAdmission: (sessionId?: string) => Promise<boolean>;
  dismissPendingAdmission: (sessionId?: string) => void;
  /** Sanitized persistent failure summary retained across reloads until dismissed or replaced. */
  terminalFailure: TerminalFailure | null;
  dismissTerminalFailure: (sessionId?: string) => void;
  /** Explicitly opened internal child session kept isolated from catalog refreshes. */
  openedChildSession: OpenedChildSession | null;
  openChildSession: (info: OpenedChildSession) => void;
  returnToParentSession: () => void;
  isRunning: boolean;
  isPaused: boolean;
  isWaitingApproval: boolean;
  canMutateSession: boolean;
  interactionState: RunInteractionState;
  connection: ConnectionState;
  streamError: string | null;
  correctionStatus: string | null;
  pendingDraft: string | null;
  draftText: string;
  setDraftText: (text: string) => void;
  outputContracts: OutputContract[];
  selectedOutputMode: OutputMode;
  selectedOutputContractId: string | null;
  selectedOutputStrategy: string;
  setSelectedOutputContract: (contractId: string | null, strategy?: string) => void;
  setSelectedOutputPolicy: (mode: OutputMode, contractId: string | null, strategy?: string) => void;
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
  waitChildren: (
    timeoutSeconds?: number,
    requireAll?: boolean,
    options?: WaitChildrenOptions,
  ) => Promise<WaitChildrenResponse | null>;
  cancelChild: (childRunId: string) => Promise<boolean>;
  refreshChildren: (sessionId?: string, parentRunId?: string) => Promise<void>;
  abortRun: () => Promise<void>;
  pauseRun: (reason?: string) => Promise<boolean>;
  resumeRun: (reason?: string) => Promise<boolean>;
  loadToolOutput: (
    outputId: string,
    options?: { startLine?: number; maxLines?: number; query?: string },
  ) => Promise<ToolOutputSlice>;
  branchTo: (targetEntryId: string) => Promise<boolean>;
  compactSession: (customInstructions?: string) => Promise<CompactOutcome>;
  refreshConfig: () => Promise<void>;
  saveConfig: ReturnType<typeof useConfigController>['saveConfig'];
  testConfig: () => Promise<ConfigTestResult>;
}

const StudioContext = createContext<StudioContextValue | null>(null);

/**
 * Thin orchestrator composing catalog, config, lifecycle, admission, suspension, child-run,
 * and run-action hooks into one cohesive `StudioContextValue`.
 *
 * @author kongweiguang
 */
export function StudioProvider({ children }: { children: ReactNode }) {
  const { pushToast } = useToast();
  const mountedRef = useRef(true);
  const [outputContracts, setOutputContracts] = useState<OutputContract[]>([]);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);

  // Late-bound refs break circular callback dependencies cleanly without stale closures.
  const syncChildrenFromDetailRef = useRef<(sessionId: string, children: ChildRun[] | undefined) => void>(() => undefined);
  const syncChildrenFromSnapshotRef = useRef<(sessionId: string, parentRunId: string, children: ChildRun[] | undefined) => void>(() => undefined);
  const refreshSessionApprovalsRef = useRef<(sessionId: string, notify?: boolean) => Promise<void>>(async () => undefined);
  const blockingRunRef = useRef<(sessionId: string) => string | null>(() => null);
  const clearStreamRef = useRef<(sessionId: string) => void>(() => undefined);
  const deleteSessionCleanupRef = useRef<(sessionId: string) => void>(() => undefined);
  const adoptRunRef = useRef<(sessionId: string, target: { runId: string; state?: string | null; streamEpoch?: string | null; hydrateSnapshot?: boolean; silent?: boolean; allowResume?: boolean }) => Promise<RunSnapshot | null>>(async () => null);
  const isTransportExhaustedRef = useRef<(runId: string) => boolean>(() => false);
  const canCancelRef = useRef<(sessionId: string) => boolean>(() => false);

  function notifyError(error: unknown): void {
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

  const catalog = useSessionCatalog({
    onSessionDetailLoaded: (sessionId, detail) => {
      syncChildrenFromDetailRef.current(sessionId, detail.children);
    },
    onActiveRun: (sessionId, runId, streamEpoch, runState) => {
      void adoptRunRef.current(sessionId, {
        runId,
        state: runState ?? null,
        streamEpoch: streamEpoch ?? null,
        hydrateSnapshot: false,
        silent: true,
        allowResume: !isTransportExhaustedRef.current(runId),
      });
    },
    getActiveRun: (sessionId) => blockingRunRef.current(sessionId),
    onClearStream: (sessionId) => clearStreamRef.current(sessionId),
    onDeleteSession: (sessionId) => deleteSessionCleanupRef.current(sessionId),
  });

  const configController = useConfigController();
  const configGeneration = configController.configGeneration;
  const configSyncGenRef = useRef(0);
  const { sessions, sessionsRef, selectedSessionId, selectedSessionIdRef, detailsRef, setDetails } = catalog;
  const attachmentsController = useAttachments(selectedSessionId, configController.config?.modelCapabilities);

  const lifecycle = useRunLifecycle({
    mountedRef,
    selectedSessionIdRef,
    sessionsRef,
    detailsRef,
    contextUsagesRef: catalog.contextUsagesRef,
    setSessions: catalog.setSessions,
    setDetails: catalog.setDetails,
    advanceLifecycleGeneration: catalog.advanceLifecycleGeneration,
    currentLifecycleGeneration: catalog.currentLifecycleGeneration,
    isLifecycleGenerationCurrent: catalog.isLifecycleGenerationCurrent,
    loadSession: catalog.loadSession,
    loadSessions: catalog.loadSessions,
    loadTree: catalog.loadTree,
    loadContextUsage: catalog.loadContextUsage,
    applyContextUsageUpdate: catalog.applyContextUsageUpdate,
    syncChildrenFromSnapshotRef,
    refreshSessionApprovalsRef,
    pushToast,
  });

  blockingRunRef.current = lifecycle.blockingRunForSession;
  clearStreamRef.current = lifecycle.clearSessionStream;
  adoptRunRef.current = lifecycle.adoptRun;
  isTransportExhaustedRef.current = lifecycle.isTransportExhausted;

  const childRuns = useChildRuns({
    mountedRef,
    selectedSessionId,
    selectedSessionIdRef,
    detailsRef,
    runSnapshotsRef: lifecycle.runSnapshotsRef,
    getCurrentRunIds: lifecycle.currentRunIdsForSession,
    loadSession: catalog.loadSession,
    loadSessions: catalog.loadSessions,
    refreshRunSnapshot: lifecycle.refreshRunSnapshot,
    pushToast,
    notifyError,
  });

  syncChildrenFromDetailRef.current = childRuns.syncChildrenFromDetail;
  syncChildrenFromSnapshotRef.current = childRuns.syncChildrenFromSnapshot;

  const admission = useRunAdmission({
    mountedRef,
    selectedSessionId,
    selectedSessionIdRef,
    sessionsRef,
    detailsRef,
    configMode: configController.config?.mode,
    attachmentsController,
    createSession: catalog.createSession,
    setSessions: catalog.setSessions,
    setDetails: catalog.setDetails,
    tryAcquireSessionMutation: catalog.tryAcquireSessionMutation,
    releaseSessionMutation: catalog.releaseSessionMutation,
    getSessionMutationKind: catalog.getSessionMutationKind,
    getCurrentRunIds: lifecycle.currentRunIdsForSession,
    commitStreams: lifecycle.commitStreams,
    ensureStream: lifecycle.ensureStream,
    adoptRun: lifecycle.adoptRun,
    loadSessions: catalog.loadSessions,
    loadTree: catalog.loadTree,
    pushToast,
    notifyError,
  });

  const runActions = useRunActions({
    selectedSessionIdRef,
    detailsRef,
    runSnapshotsRef: lifecycle.runSnapshotsRef,
    setDetails,
    getCurrentRunIds: lifecycle.currentRunIdsForSession,
    getCanCancel: (sessionId) => canCancelRef.current(sessionId),
    getManager: lifecycle.getRunManager,
    refreshRunSnapshot: lifecycle.refreshRunSnapshot,
    refreshSessionSnapshot: lifecycle.refreshSessionSnapshot,
    pushToast,
    notifyError,
  });

  // Derive authoritative view state for the selected session.
  const selectedSession = sessions.find((session) => session.sessionId === selectedSessionId);
  const detail = selectedSessionId ? catalog.details[selectedSessionId] : undefined;
  const tree = selectedSessionId ? catalog.trees[selectedSessionId] : undefined;
  const stream = selectedSessionId ? lifecycle.streams[selectedSessionId] : undefined;
  const liveStream = stream && !stream.terminal ? stream : undefined;
  const detailSuspendedId = detail ? detail.suspendedRunId ?? null : selectedSession?.suspendedRunId ?? null;
  const suspendedRunId = liveStream?.suspended
    ? liveStream.runId
    : liveStream?.paused
      ? null
      : liveStream && liveStream.runId === detailSuspendedId
        ? null
        : detailSuspendedId;
  const activeRunId = liveStream
    ? (liveStream.suspended || liveStream.paused ? null : liveStream.runId)
    : (detail ? detail.activeRunId ?? null : selectedSession?.activeRunId ?? null);
  const pausedRunId = liveStream?.paused
    ? liveStream.runId
    : (detail?.runState ?? selectedSession?.runState ?? '').trim().toUpperCase() === 'PAUSED'
      ? (detail?.latestRunId ?? selectedSession?.latestRunId ?? null)
      : null;
  const runSnapshot = selectedSessionId ? lifecycle.runSnapshots[selectedSessionId] ?? null : null;
  const displayedRunId = activeRunId ?? suspendedRunId ?? pausedRunId ?? detail?.latestRunId ?? runSnapshot?.runId ?? null;
  const snapshotMatchesDisplayed = Boolean(runSnapshot && displayedRunId && runSnapshot.runId === displayedRunId);
  const suspension = snapshotMatchesDisplayed
    ? (runSnapshot!.suspension ?? null)
    : (liveStream?.suspension ?? detail?.suspension ?? null);
  const runBudget = snapshotMatchesDisplayed
    ? (runSnapshot!.budget ?? liveStream?.budget ?? null)
    : (liveStream?.budget ?? null);
  const unknownOutcomes = snapshotMatchesDisplayed
    ? (runSnapshot!.unknownOutcomes ?? [])
    : (liveStream?.unknownOutcomes ?? []);
  const loopGuardNotices = snapshotMatchesDisplayed
    ? (runSnapshot!.loopGuardNotices ?? [])
    : (liveStream?.loopGuardNotices ?? []);
  const runGuardrailNotices = snapshotMatchesDisplayed
    ? (runSnapshot!.guardrailNotices ?? liveStream?.guardrailNotices ?? [])
    : (liveStream?.guardrailNotices ?? []);
  const guardrailNotices = useMemo(
    () => (admission.inputGuardrailNotices.length > 0
      ? [...runGuardrailNotices, ...admission.inputGuardrailNotices]
      : runGuardrailNotices),
    [runGuardrailNotices, admission.inputGuardrailNotices],
  );
  const forwardedSubRunEvents = snapshotMatchesDisplayed
    ? (runSnapshot!.forwardedSubRunEvents ?? liveStream?.forwardedSubRunEvents ?? [])
    : (liveStream?.forwardedSubRunEvents ?? []);
  const effectiveRunState = snapshotMatchesDisplayed
    ? (runSnapshot!.state ?? detail?.runState ?? selectedSession?.runState ?? null)
    : (detail?.runState ?? selectedSession?.runState ?? null);

  const interactionState = deriveRunInteractionState({
    activeRunId,
    suspendedRunId,
    runState: effectiveRunState,
    isRunning: Boolean(activeRunId),
    suspension,
    unknownOutcomes,
    pendingSuspensionCount: selectedSession?.pendingSuspensionCount ?? 0,
    hasSession: Boolean(selectedSessionId),
  });
  const isRunning = Boolean(activeRunId) && interactionState.kind !== 'paused';
  const isPaused = interactionState.kind === 'paused';
  const isWaitingApproval = interactionState.isBlocked;
  const isCompacting = selectedSessionId
    ? Boolean(catalog.compactingBySessionId[selectedSessionId]) || Boolean(liveStream?.isCompacting)
    : false;
  const canMutateSession = canMutateSessionState({
    isRunning,
    isPaused,
    isWaitingApproval,
    isCompacting,
    interactionKind: interactionState.kind,
  });
  canCancelRef.current = (sessionId) => (
    sessionId === selectedSessionIdRef.current ? interactionState.canCancel : true
  );

  const suspensionActions = useSuspensionActions({
    mountedRef,
    selectedSessionId,
    selectedSessionIdRef,
    suspendedRunId,
    suspension,
    interactionKind: interactionState.kind,
    detailsRef,
    setDetails,
    runSnapshotsRef: lifecycle.runSnapshotsRef,
    getCurrentRunIds: lifecycle.currentRunIdsForSession,
    commitRunSnapshots: lifecycle.commitRunSnapshots,
    applyAuthoritativeSnapshot: lifecycle.applyAuthoritativeSnapshot,
    clearParkedStreamMessages: lifecycle.clearParkedStreamMessages,
    markRunResumed: lifecycle.markRunResumed,
    refreshRunSnapshot: lifecycle.refreshRunSnapshot,
    refreshSessionSnapshot: lifecycle.refreshSessionSnapshot,
    loadSession: catalog.loadSession,
    loadTree: catalog.loadTree,
    loadSessions: catalog.loadSessions,
    runSnapshotGuardRef: lifecycle.runSnapshotGuardRef,
    pushToast,
    notifyError,
  });

  refreshSessionApprovalsRef.current = suspensionActions.refreshSessionApprovals;
  deleteSessionCleanupRef.current = (sessionId: string) => {
    lifecycle.handleDeletedSession(sessionId);
    admission.clearAdmissionStateForSession(sessionId);
    attachmentsController.clearSession(sessionId);
    childRuns.clearChildrenForSession(sessionId);
    suspensionActions.clearSuspensionStateForSession(sessionId);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const syncGen = configSyncGenRef.current + 1;
    configSyncGenRef.current = syncGen;
    let cancelled = false;
    const isCurrent = (): boolean => !cancelled && configSyncGenRef.current === syncGen;
    const loadContractsAndProfiles = async (): Promise<void> => {
      const [contractsResult, capabilitiesResult, profilesResult] = await Promise.allSettled([
        api.getOutputContracts(),
        api.getCapabilities(),
        api.getProfiles(),
      ]);
      if (!isCurrent()) return;
      if (profilesResult.status === 'fulfilled' && Array.isArray(profilesResult.value)) {
        setProfiles(profilesResult.value);
      }
      if (contractsResult.status === 'fulfilled' && Array.isArray(contractsResult.value)) {
        setOutputContracts(contractsResult.value);
      } else if (capabilitiesResult.status === 'fulfilled' && Array.isArray(capabilitiesResult.value?.outputContracts)) {
        setOutputContracts(capabilitiesResult.value.outputContracts ?? []);
      }
    };
    void loadContractsAndProfiles();
    // Re-fetch active session context usage when runtime config (model/window/compact threshold) changes.
    if (configGeneration > 0 && selectedSessionIdRef.current) {
      void catalog.loadContextUsage(selectedSessionIdRef.current, true);
    }
    return () => { cancelled = true; };
  }, [configGeneration]);

  // Load authoritative RunSnapshot whenever the selected session exposes an active, suspended, or latest run.
  useEffect(() => {
    if (!selectedSessionId) return;
    const sessionDetail = catalog.details[selectedSessionId];
    const runId = sessionDetail?.activeRunId ?? sessionDetail?.suspendedRunId ?? sessionDetail?.latestRunId ?? null;
    if (!runId) return;
    const existing = lifecycle.runSnapshotsRef.current[selectedSessionId];
    const detailState = (sessionDetail?.runState ?? '').trim().toUpperCase();
    const existingState = (existing?.state ?? '').trim().toUpperCase();
    if (!existing?.isSynthetic && existing?.runId === runId && (!detailState || detailState === existingState)) return;
    const stateDiverged = Boolean(detailState && existing?.runId === runId && detailState !== existingState);
    void lifecycle.refreshRunSnapshot(selectedSessionId, runId, stateDiverged ? { syncStreamState: true } : undefined);
  }, [selectedSessionId, catalog.details]);

  const persistedMessages = detail?.messages;
  const draftMessages = selectedSessionId ? admission.drafts[selectedSessionId] : undefined;
  const streamedMessages = stream?.messages;
  const messages = useMemo(
    () => mergeMessages(persistedMessages ?? [], draftMessages ?? [], streamedMessages ?? []),
    [persistedMessages, draftMessages, streamedMessages],
  );
  const contentRevision = (persistedMessages?.length ?? 0) * 1000
    + (draftMessages?.length ?? 0) * 100
    + lifecycle.streamContentRevision;

  const terminalFailure = selectedSessionId
    ? (lifecycle.terminalFailures[selectedSessionId] ?? null)
    : null;

  const value: StudioContextValue = {
    sessions,
    sessionsLoading: catalog.sessionsLoading,
    sessionsError: catalog.sessionsError,
    selectedSessionId,
    selectedSession,
    detail,
    tree,
    messages,
    contentRevision,
    detailLoading: selectedSessionId ? catalog.detailLoading[selectedSessionId] ?? false : false,
    treeLoading: selectedSessionId ? catalog.treeLoading[selectedSessionId] ?? false : false,
    detailError: selectedSessionId ? catalog.detailErrors[selectedSessionId] ?? null : null,
    treeError: selectedSessionId ? catalog.treeErrors[selectedSessionId] ?? null : null,
    contextUsage: selectedSessionId ? liveStream?.contextUsage ?? catalog.contextUsages[selectedSessionId] ?? null : null,
    contextUsageLoading: selectedSessionId ? catalog.contextUsageLoading[selectedSessionId] ?? false : false,
    compactingBySessionId: catalog.compactingBySessionId,
    compacting: selectedSessionId ? Boolean(catalog.compactingBySessionId[selectedSessionId]) : false,
    isCompacting,
    ...configController,
    profiles,
    selectedProfileId: admission.selectedProfileId,
    setSelectedProfileId: admission.setSelectedProfileId,
    drillOutcomeUnknown: admission.drillOutcomeUnknown,
    setDrillOutcomeUnknown: admission.setDrillOutcomeUnknown,
    activeRunId,
    suspendedRunId,
    runSnapshot,
    runBudget,
    suspension,
    unknownOutcomes,
    loopGuardNotices,
    guardrailNotices,
    dismissGuardrailNotice: admission.dismissInputGuardrailNotice,
    forwardedSubRunEvents,
    streamGap: Boolean(liveStream?.streamGap),
    transportExhausted: Boolean(liveStream?.transportExhausted),
    pendingAdmissionRecovery: admission.pendingAdmissionRecovery,
    reconcilePendingAdmission: admission.reconcilePendingAdmission,
    dismissPendingAdmission: admission.dismissPendingAdmission,
    terminalFailure,
    dismissTerminalFailure: lifecycle.dismissTerminalFailure,
    openedChildSession: catalog.openedChildSession,
    openChildSession: catalog.openChildSession,
    returnToParentSession: catalog.returnToParentSession,
    isRunning,
    isPaused,
    isWaitingApproval,
    canMutateSession,
    interactionState,
    connection: stream?.connection ?? (activeRunId ? 'connecting' : 'idle'),
    streamError: stream?.error ?? null,
    correctionStatus: liveStream?.correctionStatus ?? null,
    pendingDraft: admission.pendingDraft,
    draftText: admission.draftText,
    setDraftText: admission.setDraftText,
    outputContracts,
    selectedOutputMode: admission.selectedOutputMode,
    selectedOutputContractId: admission.selectedOutputContractId,
    selectedOutputStrategy: admission.selectedOutputStrategy,
    setSelectedOutputContract: admission.setSelectedOutputContract,
    setSelectedOutputPolicy: admission.setSelectedOutputPolicy,
    attachments: attachmentsController,
    children: childRuns.activeSessionChildren,
    selectSession: catalog.setSelectedSessionId,
    createSession: catalog.createSession,
    renameSession: async (sessionId: string, title: string) => {
      const result = await catalog.renameSession(sessionId, title);
      if (result) admission.bumpTitleRevision(sessionId);
      return result;
    },
    deleteSession: catalog.deleteSession,
    refreshSessions: async () => {
      await catalog.loadSessions(true);
      const sessionId = selectedSessionIdRef.current;
      if (sessionId) await lifecycle.refreshSessionSnapshot(sessionId);
    },
    refreshSession: async () => {
      const sessionId = selectedSessionIdRef.current;
      if (!sessionId) return;
      await catalog.loadSession(sessionId, true);
      await Promise.all([
        suspensionActions.refreshSessionApprovals(sessionId),
        lifecycle.refreshRunSnapshot(sessionId),
      ]);
    },
    refreshRunSnapshot: lifecycle.refreshRunSnapshot,
    manualResync: lifecycle.manualResync,
    refreshTree: async () => { if (selectedSessionId) await catalog.loadTree(selectedSessionId, true); },
    refreshContextUsage: async () => { if (selectedSessionId) await catalog.loadContextUsage(selectedSessionId, false); },
    submit: admission.submit,
    submitSuspensionItem: suspensionActions.submitSuspensionItem,
    resolveUnknownOutcome: suspensionActions.resolveUnknownOutcome,
    refreshApprovals: suspensionActions.refreshApprovals,
    spawnChild: childRuns.spawnChild,
    waitChildren: childRuns.waitChildren,
    cancelChild: childRuns.cancelChild,
    refreshChildren: childRuns.refreshChildren,
    abortRun: runActions.abortRun,
    pauseRun: runActions.pauseRun,
    resumeRun: runActions.resumeRun,
    loadToolOutput: async (outputId, options) => {
      const sessionId = selectedSessionIdRef.current;
      if (!sessionId) throw new Error('未选择会话');
      return api.getToolOutput(sessionId, outputId, options);
    },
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
