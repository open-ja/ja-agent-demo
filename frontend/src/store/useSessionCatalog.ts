/* SPDX-License-Identifier: Apache-2.0 */
/** @author kongweiguang */
import { useEffect, useRef, useState } from 'react';
import type { SetStateAction } from 'react';
import { ApiError, api, errorMessage, errorTitle } from '../lib/api';
import {
  compactionSavedPercent,
  compactionSkipMessage,
  formatTokensCompact,
} from '../lib/contextBudget';
import { isAdmissionOutcomeUnknownError, isOutcomeUnknownError } from '../lib/errorCodes.ts';
import { isSubscribableRunState } from '../lib/runInteractionState.ts';
import { createOperationKey, sessionStorageGet, sessionStorageRemove, sessionStorageSet, storageGet, storageSet } from '../lib/utils';
import { normalizeSessionDetail, normalizeSessionSummary, resolveCompactionStatus, validateSessionDetailResponse } from '../lib/wireNormalizers.ts';
import type {
  CompactOutcome,
  OpenedChildSession,
  SessionContextUsage,
  SessionDetail,
  SessionSummary,
  SessionTree,
} from '../types';
import { useToast } from '../components/ui/ToastProvider';
import { SessionLifecycleGeneration } from './sessionLifecycleGeneration.ts';
import {
  ForegroundLoadCounter,
  GenerationGuard,
  mergeDetailIntoSummary,
  shouldRedirectMissingSelection,
} from './catalogGuards.ts';

interface CatalogOptions {
  /** streamEpoch and runState are forwarded so recovery guards epoch and non-subscribable states. */
  onActiveRun: (sessionId: string, runId: string, streamEpoch?: string | null, runState?: string | null) => void;
  /** Called whenever a session detail loads so run-adoption and child-collection stay authoritative. */
  onSessionDetailLoaded?: (sessionId: string, detail: SessionDetail) => void;
  getActiveRun: (sessionId: string) => string | null;
  onClearStream: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

export const PENDING_COMPACTIONS_KEY = 'ja-studio-pending-compactions';

export interface PendingCompaction {
  operationKey: string;
  instructions: string;
}

export type PendingCompactions = Record<string, PendingCompaction>;

/** Normalizes compaction custom instructions consistently across key matching and API payloads. */
export function normalizeCompactionInstructions(value?: string): string {
  return (value ?? '').trim();
}

/** Reads durable per-session manual compaction keys from sessionStorage safely. */
export function readPendingCompactions(): PendingCompactions {
  const raw = sessionStorageGet(PENDING_COMPACTIONS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const next: PendingCompactions = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const candidate = value as { operationKey?: unknown; instructions?: unknown };
      if (typeof candidate.operationKey === 'string' && candidate.operationKey && typeof candidate.instructions === 'string') {
        next[sessionId] = {
          operationKey: candidate.operationKey,
          instructions: candidate.instructions,
        };
      }
    }
    return next;
  } catch {
    return {};
  }
}

/** Persists or removes durable manual compaction keys in sessionStorage. */
export function writePendingCompactions(pending: PendingCompactions): void {
  if (Object.keys(pending).length > 0) {
    sessionStorageSet(PENDING_COMPACTIONS_KEY, JSON.stringify(pending));
  } else {
    sessionStorageRemove(PENDING_COMPACTIONS_KEY);
  }
}

/** Reuses the existing compaction operationKey when retrying identical normalized instructions. */
export function resolveCompactionOperationKey(
  existing: PendingCompaction | undefined,
  normalizedInstructions: string,
  createKey: () => string,
): string {
  if (existing && existing.instructions === normalizedInstructions && existing.operationKey) {
    return existing.operationKey;
  }
  return createKey();
}

/**
 * Retains the manual compaction operationKey across ambiguous transport/server failures
 * (network error, timeout, C0409, B0400, 408, 429, 5xx) and clears only on definitive 4xx failures.
 */
export function shouldRetainCompactionKeyOnError(error: unknown): boolean {
  if (isAdmissionOutcomeUnknownError(error) || isOutcomeUnknownError(error)) return true;
  if (!(error instanceof ApiError)) return true;
  if (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500) {
    return true;
  }
  if (error.status >= 400 && error.status < 500) {
    return Boolean(error.retryable);
  }
  return true;
}

/** Session catalog owns history, selection, opened child isolation, and branch/compact mutations. */
export function useSessionCatalog(options: CatalogOptions) {
  const { pushToast } = useToast();
  const optionsRef = useRef(options);
  const mountedRef = useRef(true);
  const [sessions, setSessionsState] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionIdState] = useState<string | null>(() => storageGet('ja-studio-session') || null);
  const [openedChildSession, setOpenedChildSessionState] = useState<OpenedChildSession | null>(null);
  const [details, setDetailsState] = useState<Record<string, SessionDetail>>({});
  const [trees, setTrees] = useState<Record<string, SessionTree>>({});
  const [contextUsages, setContextUsages] = useState<Record<string, SessionContextUsage>>({});
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [contextUsageLoading, setContextUsageLoading] = useState<Record<string, boolean>>({});
  const [compactingBySessionId, setCompactingBySessionId] = useState<Record<string, boolean>>({});
  const [mutatingBySessionId, setMutatingBySessionId] = useState<Record<string, boolean>>({});
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const sessionsRef = useRef(sessions);
  const detailsRef = useRef(details);
  const contextUsagesRef = useRef(contextUsages);
  const selectedSessionIdRef = useRef(selectedSessionId);
  const openedChildSessionRef = useRef<OpenedChildSession | null>(openedChildSession);
  const loadSequenceRef = useRef<Record<string, number>>({});
  const appliedSequenceRef = useRef<Record<string, number>>({});
  const lifecycleGenerationRef = useRef(new SessionLifecycleGeneration());
  const contextSequenceRef = useRef<Record<string, number>>({});
  const treeSequenceRef = useRef<Record<string, number>>({});
  const appliedTreeSequenceRef = useRef<Record<string, number>>({});
  const compactingRef = useRef<Record<string, boolean>>({});
  const pendingCompactionsRef = useRef<PendingCompactions | null>(null);
  if (pendingCompactionsRef.current === null) {
    pendingCompactionsRef.current = readPendingCompactions();
  }
  /** Shared per-session mutation lock coordinating submit, branchTo, and compactSession (P2 #16). */
  const sessionMutationsRef = useRef<Record<string, string>>({});
  /** Monotonic generation for catalog-wide loads; stale responses are dropped (P1-06). */
  const catalogGuardRef = useRef(new GenerationGuard());
  /** Foreground counters so superseded requests never leave loading spinners stuck (P2 #24). */
  const sessionsFgRef = useRef(new ForegroundLoadCounter());
  const detailFgRef = useRef(new ForegroundLoadCounter());
  const treeFgRef = useRef(new ForegroundLoadCounter());
  const contextFgRef = useRef(new ForegroundLoadCounter());
  optionsRef.current = options;
  selectedSessionIdRef.current = selectedSessionId;
  openedChildSessionRef.current = openedChildSession;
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

  function setOpenedChildSession(next: OpenedChildSession | null): void {
    openedChildSessionRef.current = next;
    setOpenedChildSessionState(next);
  }

  function setSelectedSessionId(next: string | null): void {
    const activeChild = openedChildSessionRef.current;
    if (activeChild && next !== activeChild.childSessionId) {
      setOpenedChildSession(null);
    }
    if (selectedSessionIdRef.current === next) return;
    selectedSessionIdRef.current = next;
    setSelectedSessionIdState(next);
  }

  /** Opens an internal child session while keeping it protected from catalog refreshes (P2 #12). */
  function openChildSession(info: OpenedChildSession): void {
    setOpenedChildSession(info);
    selectedSessionIdRef.current = info.childSessionId;
    setSelectedSessionIdState(info.childSessionId);
  }

  /** Returns from an inspected child session back to its originating parent session (P2 #12). */
  function returnToParentSession(): void {
    const activeChild = openedChildSessionRef.current;
    if (!activeChild) return;
    const parentId = activeChild.parentSessionId;
    setOpenedChildSession(null);
    selectedSessionIdRef.current = parentId;
    setSelectedSessionIdState(parentId);
  }

  /** Attempts to acquire the per-session mutation lock (`compact` / `branch` / `submit`). */
  function tryAcquireSessionMutation(sessionId: string, kind: 'compact' | 'branch' | 'submit'): boolean {
    if (sessionMutationsRef.current[sessionId]) return false;
    sessionMutationsRef.current[sessionId] = kind;
    setMutatingBySessionId((current) => ({ ...current, [sessionId]: true }));
    return true;
  }

  function releaseSessionMutation(sessionId: string): void {
    if (!(sessionId in sessionMutationsRef.current)) return;
    delete sessionMutationsRef.current[sessionId];
    if (mountedRef.current) {
      setMutatingBySessionId((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
    }
  }

  function getSessionMutationKind(sessionId: string): string | null {
    return sessionMutationsRef.current[sessionId] ?? null;
  }

  function notifyError(error: unknown): void {
    pushToast({ variant: 'error', title: errorTitle(error), description: errorMessage(error) });
  }

  /** Advances one session to reject details started before an authoritative lifecycle transition. */
  function advanceLifecycleGeneration(sessionId: string): number {
    return lifecycleGenerationRef.current.advance(sessionId);
  }

  /** Reads the current per-session generation captured by delayed lifecycle hydration. */
  function currentLifecycleGeneration(sessionId: string): number {
    return lifecycleGenerationRef.current.current(sessionId);
  }

  /** Checks whether a delayed lifecycle hydration still belongs to the current run transition. */
  function isLifecycleGenerationCurrent(sessionId: string, generation: number): boolean {
    return lifecycleGenerationRef.current.isCurrent(sessionId, generation);
  }

  function setPendingCompaction(sessionId: string, entry: PendingCompaction | null): void {
    const current = pendingCompactionsRef.current ?? {};
    const next = { ...current };
    if (entry) next[sessionId] = entry;
    else delete next[sessionId];
    pendingCompactionsRef.current = next;
    writePendingCompactions(next);
  }

  /** Invalidates any in-flight catalog load so a stale response cannot overwrite newer state. */
  function invalidateCatalog(): void {
    catalogGuardRef.current.invalidate();
  }

  async function loadSessions(notify = false, background = false): Promise<SessionSummary[] | undefined> {
    const seq = catalogGuardRef.current.begin();
    const releaseFg = !background ? sessionsFgRef.current.begin() : null;
    if (releaseFg) setSessionsLoading(true);
    try {
      const result = await api.getSessions();
      if (!mountedRef.current) return result;
      // Drop stale responses: a newer loadSessions or a mutation has already been applied.
      if (catalogGuardRef.current.isStale(seq)) return undefined;
      const normalized = (Array.isArray(result) ? result : []).map(normalizeSessionSummary);
      setSessions(() => normalized);
      setSessionsError(null);
      const currentSelected = selectedSessionIdRef.current;
      if (shouldRedirectMissingSelection(currentSelected, normalized, openedChildSessionRef.current)) {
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
      if (releaseFg) {
        const stillLoading = releaseFg();
        if (mountedRef.current) setSessionsLoading(stillLoading);
      }
    }
  }

  async function loadSession(
    sessionId: string,
    notify = false,
    background = false,
    options?: { skipActiveAdopt?: boolean },
  ): Promise<boolean> {
    const lifecycleGeneration = lifecycleGenerationRef.current.current(sessionId);
    const sequence = (loadSequenceRef.current[sessionId] ?? 0) + 1;
    loadSequenceRef.current[sessionId] = sequence;
    const releaseFg = !background ? detailFgRef.current.begin(sessionId) : null;
    if (releaseFg) setDetailLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getSession(sessionId);
      if (!mountedRef.current) return false;
      if (!lifecycleGenerationRef.current.isCurrent(sessionId, lifecycleGeneration)) return false;
      // A newer request already applied detail; do not overwrite it with this older snapshot.
      if (sequence < (appliedSequenceRef.current[sessionId] ?? 0)) return true;
      const validated = validateSessionDetailResponse(result, sessionId);
      const normalized = normalizeSessionDetail(validated);
      appliedSequenceRef.current[sessionId] = sequence;
      const previousDetail = detailsRef.current[sessionId];
      const previousRunIds = new Set([
        previousDetail?.activeRunId,
        previousDetail?.suspendedRunId,
        previousDetail?.latestRunId,
      ].filter((runId): runId is string => Boolean(runId)));
      const nextRunIds = [normalized.activeRunId, normalized.suspendedRunId, normalized.latestRunId]
        .filter((runId): runId is string => Boolean(runId));
      if (nextRunIds.some((runId) => !previousRunIds.has(runId))) {
        advanceLifecycleGeneration(sessionId);
      }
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
      optionsRef.current.onSessionDetailLoaded?.(sessionId, normalized);
      // Only genuinely subscribable active runs may auto-open SSE; OUTCOME_UNKNOWN/SUSPENDED stay parked.
      if (
        normalized.activeRunId
        && !normalized.suspendedRunId
        && isSubscribableRunState(normalized.runState)
        && options?.skipActiveAdopt !== true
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
        if (!lifecycleGenerationRef.current.isCurrent(sessionId, lifecycleGeneration)) return false;
        // Server confirmed an explicitly opened child session was deleted -> return cleanly to parent.
        const activeChild = openedChildSessionRef.current;
        if (error instanceof ApiError && error.status === 404 && activeChild?.childSessionId === sessionId) {
          pushToast({ variant: 'info', title: '子会话已不可用', description: '已返回父会话' });
          returnToParentSession();
          return false;
        }
        if (loadSequenceRef.current[sessionId] === sequence && !background) {
          setDetailErrors((current) => ({ ...current, [sessionId]: errorMessage(error) }));
        }
        if (notify) notifyError(error);
      }
      return false;
    } finally {
      if (releaseFg) {
        const stillLoading = releaseFg();
        if (mountedRef.current) {
          setDetailLoading((current) => ({ ...current, [sessionId]: stillLoading }));
        }
      }
    }
  }

  async function loadTree(sessionId: string, notify = false, background = false): Promise<boolean> {
    const sequence = (treeSequenceRef.current[sessionId] ?? 0) + 1;
    treeSequenceRef.current[sessionId] = sequence;
    const releaseFg = !background ? treeFgRef.current.begin(sessionId) : null;
    if (releaseFg) setTreeLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getTree(sessionId);
      if (!mountedRef.current) return false;
      // Sequence guard drops pre-branch responses without discarding initial loads when detail discovers latestRunId.
      if (sequence < (appliedTreeSequenceRef.current[sessionId] ?? 0)) return true;
      appliedTreeSequenceRef.current[sessionId] = sequence;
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
      if (releaseFg) {
        const stillLoading = releaseFg();
        if (mountedRef.current) {
          setTreeLoading((current) => ({ ...current, [sessionId]: stillLoading }));
        }
      }
    }
  }

  /**
   * Fetches context token usage for one session using a monotonic per-session sequence guard so
   * stale HTTP snapshots never overwrite fresher `context_usage_updated` SSE pushes.
   */
  async function loadContextUsage(sessionId: string, background = false): Promise<SessionContextUsage | undefined> {
    const seq = (contextSequenceRef.current[sessionId] ?? 0) + 1;
    contextSequenceRef.current[sessionId] = seq;
    const releaseFg = !background ? contextFgRef.current.begin(sessionId) : null;
    if (releaseFg) setContextUsageLoading((current) => ({ ...current, [sessionId]: true }));
    try {
      const result = await api.getSessionContext(sessionId);
      if (!mountedRef.current || contextSequenceRef.current[sessionId] !== seq) return undefined;
      setContextUsages((current) => ({ ...current, [sessionId]: result }));
      return result;
    } catch {
      return undefined;
    } finally {
      if (releaseFg) {
        const stillLoading = releaseFg();
        if (mountedRef.current) {
          setContextUsageLoading((current) => ({ ...current, [sessionId]: stillLoading }));
        }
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
      const created = normalizeSessionSummary(await api.createSession(title));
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
          suspension: null,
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
      const updated = normalizeSessionSummary(await api.renameSession(sessionId, normalized));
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
    advanceLifecycleGeneration(sessionId);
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
      setPendingCompaction(sessionId, null);
      releaseSessionMutation(sessionId);
      setCompactingBySessionId((current) => {
        if (!(sessionId in current)) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      if (openedChildSessionRef.current?.parentSessionId === sessionId || openedChildSessionRef.current?.childSessionId === sessionId) {
        setOpenedChildSession(null);
      }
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
    const activeMutation = getSessionMutationKind(sessionId);
    if (activeMutation) {
      pushToast({
        variant: 'info',
        title: activeMutation === 'compact' ? '上下文压缩中' : '当前有操作正在进行',
        description: '请等待当前操作结束后再切换分支',
      });
      return false;
    }
    if (!tryAcquireSessionMutation(sessionId, 'branch')) return false;
    try {
      const result = normalizeSessionDetail(await api.branchSession(sessionId, targetEntryId));
      // Invalidate any in-flight history response started before the branch switch committed.
      const nextSeq = (loadSequenceRef.current[sessionId] ?? 0) + 1;
      loadSequenceRef.current[sessionId] = nextSeq;
      appliedSequenceRef.current[sessionId] = nextSeq;
      const nextTreeSeq = (treeSequenceRef.current[sessionId] ?? 0) + 1;
      treeSequenceRef.current[sessionId] = nextTreeSeq;
      appliedTreeSequenceRef.current[sessionId] = nextTreeSeq;
      advanceLifecycleGeneration(sessionId);
      setDetails((current) => ({ ...current, [sessionId]: result }));
      setSessions((current) => current.map((session) => session.sessionId === sessionId ? mergeDetailIntoSummary(session, result) : session));
      optionsRef.current.onSessionDetailLoaded?.(sessionId, result);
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
    } finally {
      releaseSessionMutation(sessionId);
    }
  }

  /**
   * Executes manual compaction behind the per-session mutation lock and returns a typed
   * `CompactOutcome` so Composer clears `/compact` drafts strictly on `APPLIED` (P2 #16/#17).
   */
  async function compactSession(customInstructions?: string): Promise<CompactOutcome> {
    const sessionId = selectedSessionIdRef.current;
    if (!sessionId) return { ok: false, status: 'FAILED', message: '未选择会话' };
    if (compactingRef.current[sessionId]) return { ok: false, status: 'CANCELLED', message: '压缩正在进行中' };
    if (optionsRef.current.getActiveRun(sessionId)) {
      pushToast({ variant: 'info', title: '运行中暂不能压缩', description: '请等待当前回复结束或审批处理完成，或先停止运行' });
      return { ok: false, status: 'SKIPPED', message: '运行中暂不能压缩' };
    }
    if (!tryAcquireSessionMutation(sessionId, 'compact')) {
      pushToast({ variant: 'info', title: '当前有操作正在进行', description: '请等待当前操作完成后再执行压缩' });
      return { ok: false, status: 'SKIPPED', message: '当前有操作正在进行' };
    }
    compactingRef.current[sessionId] = true;
    setCompactingBySessionId((current) => ({ ...current, [sessionId]: true }));
    const normalizedInstructions = normalizeCompactionInstructions(customInstructions);
    const existingPending = pendingCompactionsRef.current?.[sessionId];
    const operationKey = resolveCompactionOperationKey(existingPending, normalizedInstructions, createOperationKey);
    setPendingCompaction(sessionId, { operationKey, instructions: normalizedInstructions });
    try {
      const result = await api.compactSession(sessionId, {
        operationKey,
        ...(normalizedInstructions ? { customInstructions: normalizedInstructions } : {}),
      });
      // Any definitive HTTP response (APPLIED / SKIPPED / CANCELLED / FAILED) settles this operationKey.
      setPendingCompaction(sessionId, null);
      const status = resolveCompactionStatus(result);
      // Only clear ephemeral stream when compaction actually modified history and no run started meanwhile.
      if (status === 'APPLIED' && !optionsRef.current.getActiveRun(sessionId)) {
        optionsRef.current.onClearStream(sessionId);
      }
      await Promise.all([
        loadSession(sessionId, false, true),
        loadTree(sessionId, false, true),
        loadSessions(false, true),
        loadContextUsage(sessionId, true),
      ]);
      if (status === 'APPLIED') {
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
        return { ok: true, status: 'APPLIED', result };
      }
      if (status === 'SKIPPED') {
        const skip = compactionSkipMessage(result.skipReason, result.reason);
        pushToast({
          variant: 'info',
          title: skip.title,
          description: skip.description,
        });
        return { ok: false, status: 'SKIPPED', message: skip.description, result };
      }
      if (status === 'CANCELLED') {
        const msg = result.reason?.trim() || '本次压缩在完成前已取消，输入内容已保留';
        pushToast({ variant: 'info', title: '上下文压缩已取消', description: msg });
        return { ok: false, status: 'CANCELLED', message: msg, result };
      }
      const failMsg = result.reason?.trim() || '摘要生成失败，输入内容已保留，请稍后重试';
      pushToast({ variant: 'error', title: '上下文压缩失败', description: failMsg });
      return { ok: false, status: 'FAILED', message: failMsg, result };
    } catch (error) {
      if (!shouldRetainCompactionKeyOnError(error)) {
        setPendingCompaction(sessionId, null);
      }
      const msg = errorMessage(error);
      notifyError(error);
      return { ok: false, status: 'FAILED', message: msg };
    } finally {
      delete compactingRef.current[sessionId];
      releaseSessionMutation(sessionId);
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

  useEffect(() => {
    // Do not persist ephemeral internal child-session IDs across hard reloads.
    if (openedChildSessionRef.current?.childSessionId === selectedSessionId) return;
    storageSet('ja-studio-session', selectedSessionId ?? '');
  }, [selectedSessionId]);

  return {
    sessions,
    sessionsRef,
    setSessions,
    sessionsLoading,
    sessionsError,
    selectedSessionId,
    selectedSessionIdRef,
    setSelectedSessionId,
    openedChildSession,
    openedChildSessionRef,
    openChildSession,
    returnToParentSession,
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
    mutatingBySessionId,
    detailErrors,
    treeErrors,
    loadSessions,
    loadSession,
    advanceLifecycleGeneration,
    currentLifecycleGeneration,
    isLifecycleGenerationCurrent,
    loadTree,
    loadContextUsage,
    applyContextUsageUpdate,
    createSession,
    renameSession,
    deleteSession,
    branchTo,
    compactSession,
    tryAcquireSessionMutation,
    releaseSessionMutation,
    getSessionMutationKind,
    invalidateCatalog,
  };
}
