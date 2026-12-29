import type {
  AgentStreamEvent,
  GuardrailNotice,
  LoopGuardNotice,
  RunBudgetView,
  RunSnapshot,
  SessionContextUsage,
  SubRunLiveEvent,
  SuspensionBatch,
  UnknownOutcome,
} from '../types.ts';
import { compareDualCursor, isStreamGapEvent, normalizeDualCursor } from '../lib/dualCursor.ts';
import { mergeContextUsagePayload } from '../lib/contextBudget.ts';
import { normalizeWireBudget } from '../lib/wireDecoder.ts';

/**
 * Pure Ja 1.0.0 run-snapshot reducer.
 *
 * Applies one server event onto an immutable `RunSnapshot`, enforcing:
 * - dual-cursor idempotency & epoch reset awareness (`journalCursor:epoch:liveSeq`);
 * - monotonic snapshot `revision` guards so stale frames never regress state;
 * - zero optimistic completion on `run.accepted` or `suspension.*` transitions.
 *
 * Kept free of DOM/React imports so Node 24 executes unit tests directly.
 *
 * @author kongweiguang
 */

function normalizeEventType(event: AgentStreamEvent, explicitName?: string): string {
  const raw = explicitName ?? event.type ?? '';
  return raw.trim().toLowerCase();
}

function isSameNotice(a: LoopGuardNotice, b: LoopGuardNotice): boolean {
  return a.turnIndex === b.turnIndex && a.kind === b.kind && a.at === b.at && a.reason === b.reason;
}

function extractLoopGuardNotice(event: AgentStreamEvent, fallbackTurn: number): LoopGuardNotice | null {
  if (event.notice && typeof event.notice === 'object') {
    const notice = event.notice;
    return {
      turnIndex: typeof notice.turnIndex === 'number' && Number.isFinite(notice.turnIndex) ? notice.turnIndex : fallbackTurn,
      kind: typeof notice.kind === 'string' && notice.kind.trim() ? notice.kind.trim() : 'LOOP_GUARD',
      reason: typeof notice.reason === 'string' ? notice.reason : '',
      action: typeof notice.action === 'string' ? notice.action : '',
      at: typeof notice.at === 'string' && notice.at ? notice.at : (event.timestamp ?? new Date().toISOString()),
    };
  }
  const reason = typeof event.reason === 'string' ? event.reason.trim() : '';
  const action = typeof event.action === 'string' ? event.action.trim() : '';
  const kind = typeof event.kind === 'string' && event.kind.trim() ? event.kind.trim() : 'LOOP_GUARD';
  if (!reason && !action) return null;
  return {
    turnIndex: typeof event.turnIndex === 'number' && Number.isFinite(event.turnIndex) ? event.turnIndex : fallbackTurn,
    kind,
    reason,
    action,
    at: typeof event.at === 'string' && event.at ? event.at : (event.timestamp ?? new Date().toISOString()),
  };
}

const MAX_SUB_RUN_LIVE_EVENTS = 100;

function isSameGuardrailNotice(a: GuardrailNotice, b: GuardrailNotice): boolean {
  return a.stage === b.stage
    && a.guardrailName === b.guardrailName
    && a.action === b.action
    && a.reason === b.reason
    && (a.excerpt ?? null) === (b.excerpt ?? null)
    && a.at === b.at;
}

function extractGuardrailNotice(event: AgentStreamEvent): GuardrailNotice | null {
  if (event.guardrailNotice && typeof event.guardrailNotice === 'object') {
    const notice = event.guardrailNotice;
    return {
      stage: typeof notice.stage === 'string' && notice.stage.trim() ? notice.stage.trim() : 'INPUT',
      guardrailName: typeof notice.guardrailName === 'string' && notice.guardrailName.trim()
        ? notice.guardrailName.trim()
        : 'guardrail',
      action: typeof notice.action === 'string' && notice.action.trim() ? notice.action.trim() : 'WARN',
      reason: typeof notice.reason === 'string' ? notice.reason : '',
      excerpt: typeof notice.excerpt === 'string' ? notice.excerpt : null,
      at: typeof notice.at === 'string' && notice.at ? notice.at : (event.timestamp ?? new Date().toISOString()),
    };
  }
  const guardrailName = typeof event.guardrailName === 'string' ? event.guardrailName.trim() : '';
  const reason = typeof event.reason === 'string' ? event.reason.trim() : '';
  if (!guardrailName && !reason) return null;
  return {
    stage: typeof event.stage === 'string' && event.stage.trim() ? event.stage.trim() : 'INPUT',
    guardrailName: guardrailName || 'guardrail',
    action: typeof event.action === 'string' && event.action.trim() ? event.action.trim() : 'WARN',
    reason: typeof event.reason === 'string' ? event.reason : '',
    excerpt: typeof event.excerpt === 'string' ? event.excerpt : null,
    at: typeof event.at === 'string' && event.at ? event.at : (event.timestamp ?? new Date().toISOString()),
  };
}

function isSameSubRunLiveEvent(a: SubRunLiveEvent, b: SubRunLiveEvent): boolean {
  return a.childSessionId === b.childSessionId
    && a.childRunId === b.childRunId
    && a.eventType === b.eventType
    && a.summary === b.summary
    && a.at === b.at;
}

function extractSubRunLiveEvent(event: AgentStreamEvent): SubRunLiveEvent | null {
  if (event.subRunLiveEvent && typeof event.subRunLiveEvent === 'object') {
    const live = event.subRunLiveEvent;
    if (!live.childRunId && !live.childSessionId && !live.summary) return null;
    return {
      childSessionId: typeof live.childSessionId === 'string' ? live.childSessionId : '',
      childRunId: typeof live.childRunId === 'string' ? live.childRunId : '',
      eventType: typeof live.eventType === 'string' && live.eventType.trim() ? live.eventType.trim() : 'event',
      summary: typeof live.summary === 'string' ? live.summary : '',
      at: typeof live.at === 'string' && live.at ? live.at : (event.timestamp ?? new Date().toISOString()),
    };
  }
  const childRunId = typeof event.childRunId === 'string' ? event.childRunId.trim() : '';
  const childSessionId = typeof event.childSessionId === 'string' ? event.childSessionId.trim() : '';
  const summary = typeof event.summary === 'string' ? event.summary : '';
  if (!childRunId && !childSessionId && !summary) return null;
  return {
    childSessionId,
    childRunId,
    eventType: typeof event.eventType === 'string' && event.eventType.trim() ? event.eventType.trim() : 'event',
    summary,
    at: typeof event.at === 'string' && event.at ? event.at : (event.timestamp ?? new Date().toISOString()),
  };
}

function shouldApplySuspension(current: SuspensionBatch | null, incoming: SuspensionBatch | null): boolean {
  if (!incoming) return true;
  if (!current) return true;
  if (incoming.batchId !== current.batchId) return true;
  return incoming.revision >= current.revision;
}

function upsertUnknownOutcome(list: UnknownOutcome[], incoming: UnknownOutcome): UnknownOutcome[] {
  const index = list.findIndex((item) => item.intentId === incoming.intentId);
  if (index < 0) return [...list, incoming];
  if (incoming.revision < list[index].revision) return list;
  const next = [...list];
  next[index] = incoming;
  return next;
}

function mergeBudget(current: RunBudgetView | null, incoming: unknown): RunBudgetView | null {
  if (!incoming || typeof incoming !== 'object') return current;
  const normalized = normalizeWireBudget(incoming);
  const candidate = (normalized ?? incoming) as Partial<RunBudgetView>;
  const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const nullableNum = (value: unknown, fallback: number | null): number | null => {
    if (value === null) return null;
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };
  const nullableAmount = (
    value: unknown,
    fallback: number | string | null,
  ): number | string | null => {
    if (value === null) return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return value.trim();
    return fallback;
  };
  const nullableStr = (value: unknown, fallback: string | null): string | null => {
    if (value === null) return null;
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  };

  const turnCount = nullableNum(candidate.turnCount, current?.turnCount ?? null);
  return {
    maxModelCalls: nullableNum(candidate.maxModelCalls, current?.maxModelCalls ?? null),
    maxToolCalls: nullableNum(candidate.maxToolCalls, current?.maxToolCalls ?? null),
    maxTotalTokens: nullableNum(candidate.maxTotalTokens, current?.maxTotalTokens ?? null),
    maxWallTimeSeconds: nullableNum(candidate.maxWallTimeSeconds, current?.maxWallTimeSeconds ?? null),
    maxCostAmount: nullableAmount(candidate.maxCostAmount, current?.maxCostAmount ?? null),
    maxCostCurrency: nullableStr(candidate.maxCostCurrency, current?.maxCostCurrency ?? null),
    usedModelCalls: num(candidate.usedModelCalls, current?.usedModelCalls ?? 0),
    usedToolCalls: num(candidate.usedToolCalls, current?.usedToolCalls ?? 0),
    usedInputTokens: num(candidate.usedInputTokens, current?.usedInputTokens ?? 0),
    usedOutputTokens: num(candidate.usedOutputTokens, current?.usedOutputTokens ?? 0),
    usedTotalTokens: num(candidate.usedTotalTokens, current?.usedTotalTokens ?? 0),
    elapsedMillis: num(candidate.elapsedMillis, current?.elapsedMillis ?? 0),
    estimatedCostAmount: nullableAmount(candidate.estimatedCostAmount, current?.estimatedCostAmount ?? null),
    estimatedCostCurrency: nullableStr(candidate.estimatedCostCurrency, current?.estimatedCostCurrency ?? null),
    ...(turnCount !== null ? { turnCount } : {}),
    unknownUsagePresent: typeof candidate.unknownUsagePresent === 'boolean'
      ? candidate.unknownUsagePresent
      : (current?.unknownUsagePresent ?? false),
    exhausted: typeof candidate.exhausted === 'boolean'
      ? candidate.exhausted
      : (current?.exhausted ?? false),
  };
}

/** Creates a minimal accepted snapshot immediately after HTTP 202 without fabricating completion. */
export function createAcceptedRunSnapshot(input: {
  sessionId: string;
  runId: string;
  state?: string;
  streamEpoch?: string | null;
  cursor?: string | number | null;
  profileId?: string | null;
  timestamp?: string;
}): RunSnapshot {
  const now = input.timestamp ?? new Date().toISOString();
  const streamEpoch = typeof input.streamEpoch === 'string' && input.streamEpoch.trim()
    ? input.streamEpoch.trim()
    : null;
  return {
    sessionId: input.sessionId,
    runId: input.runId,
    state: input.state || 'ACCEPTED',
    phase: 'ACCEPTED',
    revision: 0,
    profileId: input.profileId ?? null,
    model: null,
    streamEpoch,
    lastCursor: normalizeDualCursor(input.cursor, streamEpoch),
    activeTurn: 0,
    turnCount: 0,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    errorCode: null,
    errorMessage: null,
    budget: null,
    contextUsage: null,
    suspension: null,
    children: [],
    unknownOutcomes: [],
    output: null,
    loopGuardNotices: [],
    guardrailNotices: [],
    forwardedSubRunEvents: [],
    isSynthetic: true,
  };
}

/**
 * Reduces a single Ja 1.0.0 SSE event into the authoritative `RunSnapshot` projection.
 * Handles `run.*`, `turn.*`, `model.*`, `message.*`, `draft.reset`, `tool.*`,
 * `suspension.*`, `budget.updated`, `loop_guard.*`, `context.*`, and `stream.gap`.
 */
export function reduceRunEvent(
  snapshot: RunSnapshot,
  event: AgentStreamEvent,
  explicitEventName?: string,
): RunSnapshot {
  const type = normalizeEventType(event, explicitEventName);
  if (!type) return snapshot;

  const incomingEpoch = typeof event.streamEpoch === 'string' && event.streamEpoch.trim()
    ? event.streamEpoch.trim()
    : null;

  // Dual-cursor duplicate/epoch guard runs before any field mutation.
  const currentCursor = normalizeDualCursor(snapshot.lastCursor, snapshot.streamEpoch);
  const incomingCursor = normalizeDualCursor(event.cursor, incomingEpoch ?? snapshot.streamEpoch);
  if (incomingCursor) {
    const cmp = compareDualCursor(currentCursor, incomingCursor);
    if (cmp === 'duplicate') return snapshot;
  }

  // Revision guard prevents stale snapshots/events from regressing authoritative state.
  const incomingRevision = typeof event.revision === 'number' && Number.isFinite(event.revision)
    ? event.revision
    : null;
  if (incomingRevision !== null && incomingRevision < snapshot.revision) {
    return snapshot;
  }

  const updatedAt = typeof event.timestamp === 'string' && event.timestamp ? event.timestamp : snapshot.updatedAt;
  const currentStateUpper = (snapshot.state ?? '').trim().toUpperCase();
  const isCurrentTerminal = currentStateUpper === 'COMPLETED'
    || currentStateUpper === 'FAILED'
    || currentStateUpper === 'CANCELLED';
  const isReplay = event.deliveryMode === 'REPLAY';

  // Stream gaps signal missing history; never advance cursor/epoch/revision before resync succeeds.
  if (isStreamGapEvent(type)) {
    return { ...snapshot, updatedAt, phase: 'RESYNC_REQUIRED' };
  }

  let next: RunSnapshot = {
    ...snapshot,
    updatedAt,
    ...(incomingEpoch ? { streamEpoch: incomingEpoch } : {}),
    ...(incomingCursor ? { lastCursor: incomingCursor } : {}),
    ...(incomingRevision !== null ? { revision: incomingRevision } : {}),
  };

  // Late REPLAY frames must never regress an already-terminal run back into active/waiting states.
  if (
    isReplay
    && isCurrentTerminal
    && type !== 'budget.updated'
    && !type.startsWith('loop_guard.')
    && type !== 'guardrail.triggered'
    && type !== 'sub_run.event_forwarded'
  ) {
    return next;
  }

  // run.* lifecycle events
  if (type === 'run.accepted') {
    if (currentStateUpper === 'CANCEL_REQUESTED') return next;
    return {
      ...next,
      state: event.state || 'ACCEPTED',
      phase: event.phase ?? 'ACCEPTED',
      errorCode: null,
      errorMessage: null,
    };
  }
  if (type === 'run.started') {
    if (currentStateUpper === 'CANCEL_REQUESTED') return next;
    return {
      ...next,
      state: event.state || 'RUNNING',
      phase: event.phase ?? 'RUNNING',
      errorCode: null,
      errorMessage: null,
    };
  }
  if (type === 'run.suspended') {
    if (isReplay && currentStateUpper === 'CANCEL_REQUESTED') return next;
    const incomingSuspension = event.suspension ?? null;
    return {
      ...next,
      state: event.state || 'SUSPENDED',
      phase: event.phase ?? 'SUSPENDED',
      suspension: shouldApplySuspension(next.suspension, incomingSuspension)
        ? (incomingSuspension ?? next.suspension)
        : next.suspension,
    };
  }
  if (type === 'run.paused') {
    if (currentStateUpper === 'CANCEL_REQUESTED') return next;
    return {
      ...next,
      state: 'PAUSED',
      phase: 'PAUSED',
    };
  }
  if (type === 'run.resumed') {
    if (currentStateUpper === 'CANCEL_REQUESTED') return next;
    return {
      ...next,
      state: event.state || 'RUNNING',
      phase: event.phase ?? 'RUNNING',
      suspension: null,
      errorCode: null,
      errorMessage: null,
    };
  }
  if (type === 'run.outcome_unknown') {
    const unknownOutcomes = event.unknownOutcome
      ? upsertUnknownOutcome(next.unknownOutcomes, event.unknownOutcome)
      : next.unknownOutcomes;
    return {
      ...next,
      state: 'OUTCOME_UNKNOWN',
      phase: 'OUTCOME_UNKNOWN',
      unknownOutcomes,
      errorCode: event.errorCode ?? next.errorCode,
      errorMessage: event.errorMessage ?? event.error ?? next.errorMessage,
    };
  }
  if (type === 'run.completed') {
    return {
      ...next,
      state: event.state || 'COMPLETED',
      phase: 'COMPLETED',
      suspension: null,
      completedAt: updatedAt,
      output: event.structuredOutput ?? next.output,
    };
  }
  if (type === 'run.cancel_requested') {
    // Non-terminal cooperative cancellation: keep completedAt null until CANCELLED is confirmed.
    return {
      ...next,
      state: 'CANCEL_REQUESTED',
      phase: event.phase ?? 'CANCEL_REQUESTED',
      completedAt: null,
      errorMessage: event.reason ?? event.errorMessage ?? next.errorMessage,
    };
  }
  if (type === 'run.cancelled' || type === 'run.aborted') {
    return {
      ...next,
      state: 'CANCELLED',
      phase: 'CANCELLED',
      suspension: null,
      completedAt: updatedAt,
      errorMessage: event.reason ?? event.errorMessage ?? event.error ?? next.errorMessage,
    };
  }
  if (type === 'run.failed') {
    return {
      ...next,
      state: event.state || 'FAILED',
      phase: 'FAILED',
      suspension: null,
      completedAt: updatedAt,
      errorCode: event.errorCode ?? next.errorCode,
      errorMessage: event.errorMessage ?? event.error ?? next.errorMessage,
    };
  }
  if (type === 'run.state_changed') {
    return {
      ...next,
      state: event.state || next.state,
      phase: event.phase ?? event.state ?? next.phase,
    };
  }

  // turn.* events
  if (type === 'turn.started') {
    const turnIndex = typeof event.turnIndex === 'number' && Number.isFinite(event.turnIndex)
      ? event.turnIndex
      : next.activeTurn + 1;
    return {
      ...next,
      phase: 'TURN_RUNNING',
      activeTurn: turnIndex,
      turnCount: Math.max(next.turnCount, turnIndex + 1),
    };
  }
  if (type === 'turn.completed' || type === 'turn.end') {
    const turnIndex = typeof event.turnIndex === 'number' && Number.isFinite(event.turnIndex)
      ? event.turnIndex
      : next.activeTurn;
    return {
      ...next,
      phase: 'TURN_COMPLETED',
      turnCount: Math.max(next.turnCount, turnIndex + 1),
    };
  }
  if (type === 'turn.failed') {
    return {
      ...next,
      phase: 'TURN_FAILED',
      errorMessage: event.errorMessage ?? event.error ?? next.errorMessage,
    };
  }

  // model.* events
  if (type === 'model.started' || type === 'model.call_started') {
    return {
      ...next,
      phase: 'MODEL_STREAMING',
      model: typeof event.model === 'string' && event.model.trim() ? event.model.trim() : next.model,
    };
  }
  if (type === 'model.completed' || type === 'model.call_ended') {
    return {
      ...next,
      phase: event.phase ?? 'MODEL_COMPLETED',
      model: typeof event.model === 'string' && event.model.trim() ? event.model.trim() : next.model,
    };
  }
  if (type === 'model.failed') {
    return {
      ...next,
      phase: 'MODEL_FAILED',
      errorMessage: event.errorMessage ?? event.error ?? next.errorMessage,
    };
  }

  // message.* & draft.reset events
  if (type === 'message.start') {
    return { ...next, phase: 'GENERATING' };
  }
  if (type === 'message.delta') {
    return { ...next, phase: 'STREAMING' };
  }
  if (type === 'message.end') {
    return { ...next, phase: 'MESSAGE_COMPLETE' };
  }
  if (type === 'draft.reset') {
    return { ...next, phase: 'DRAFT_RESET' };
  }

  // tool.* events
  if (type === 'tool.start' || type === 'tool.started' || type === 'tool.execution_start') {
    return { ...next, phase: 'TOOL_EXECUTING' };
  }
  if (type === 'tool.update' || type === 'tool.progress' || type === 'tool.execution_update') {
    return { ...next, phase: 'TOOL_EXECUTING' };
  }
  if (type === 'tool.end' || type === 'tool.completed' || type === 'tool.execution_end') {
    if (isReplay && currentStateUpper === 'OUTCOME_UNKNOWN') return next;
    return { ...next, phase: event.isError ? 'TOOL_FAILED' : 'TOOL_COMPLETED' };
  }
  if (type === 'tool.failed') {
    return { ...next, phase: 'TOOL_FAILED' };
  }
  if (type === 'tool.outcome_unknown') {
    // Per-tool audit evidence only: keep run state/phase unchanged until authoritative run.outcome_unknown arrives.
    const unknownOutcomes = event.unknownOutcome
      ? upsertUnknownOutcome(next.unknownOutcomes, event.unknownOutcome)
      : next.unknownOutcomes;
    return {
      ...next,
      unknownOutcomes,
    };
  }
  if (type === 'tool.outcome_resolved') {
    const remaining = next.unknownOutcomes.filter((item) => {
      if (event.intentId && item.intentId === event.intentId) return false;
      if (event.batchId && event.callIndex !== undefined && item.batchId === event.batchId && item.callIndex === event.callIndex) return false;
      if (event.toolCallId && item.toolCallId === event.toolCallId) return false;
      return true;
    });
    return {
      ...next,
      unknownOutcomes: remaining,
      phase: remaining.length === 0 ? 'OUTCOME_RESOLVED' : 'OUTCOME_UNKNOWN',
    };
  }

  // suspension.* events
  if (type === 'suspension.item_resolved') {
    const incomingSuspension = event.suspension ?? null;
    if (incomingSuspension) {
      if (!shouldApplySuspension(next.suspension, incomingSuspension)) return next;
      return { ...next, suspension: incomingSuspension, phase: 'SUSPENSION_ITEM_RESOLVED' };
    }
    if (event.suspensionItem && next.suspension) {
      const current = next.suspension;
      const nextRev = typeof event.batchRevision === 'number' && Number.isFinite(event.batchRevision)
        ? event.batchRevision
        : current.revision;
      if (event.batchId && event.batchId !== current.batchId) return next;
      if (nextRev < current.revision) return next;
      const patched = event.suspensionItem;
      const found = current.items.some((item) => item.itemId === patched.itemId);
      return {
        ...next,
        phase: 'SUSPENSION_ITEM_RESOLVED',
        suspension: {
          ...current,
          revision: nextRev,
          items: found
            ? current.items.map((item) => item.itemId === patched.itemId ? patched : item)
            : [...current.items, patched],
        },
      };
    }
    return next;
  }
  if (type === 'suspension.opened' || type === 'suspension.updated' || type === 'suspension.resolved') {
    if (isReplay && currentStateUpper === 'CANCEL_REQUESTED') return next;
    const incomingSuspension = event.suspension ?? null;
    if (!shouldApplySuspension(next.suspension, incomingSuspension)) return next;
    return {
      ...next,
      state: currentStateUpper === 'CANCEL_REQUESTED'
        ? next.state
        : (event.state || (type === 'suspension.resolved' ? 'RUNNING' : 'SUSPENDED')),
      phase: type.replace('.', '_').toUpperCase(),
      suspension: incomingSuspension ?? next.suspension,
    };
  }
  if (type === 'suspension.closed' || type === 'suspension.expired') {
    return {
      ...next,
      suspension: null,
      phase: type.replace('.', '_').toUpperCase(),
    };
  }

  // budget.updated event
  if (type === 'budget.updated') {
    const payload = event.budget ?? (event as Record<string, unknown>);
    const budget = mergeBudget(next.budget, payload);
    return budget ? { ...next, budget } : next;
  }

  // loop_guard.* events
  if (type.startsWith('loop_guard.')) {
    const notice = extractLoopGuardNotice(event, next.activeTurn);
    if (!notice) return next;
    const exists = next.loopGuardNotices.some((item) => isSameNotice(item, notice));
    if (exists) return next;
    return { ...next, loopGuardNotices: [...next.loopGuardNotices, notice] };
  }

  // guardrail.triggered event
  if (type === 'guardrail.triggered') {
    const notice = extractGuardrailNotice(event);
    if (!notice) return next;
    const existing = next.guardrailNotices ?? [];
    if (existing.some((item) => isSameGuardrailNotice(item, notice))) return next;
    return { ...next, guardrailNotices: [...existing, notice] };
  }

  // sub_run.event_forwarded event (capped at 100 entries per run)
  if (type === 'sub_run.event_forwarded') {
    const liveEvent = extractSubRunLiveEvent(event);
    if (!liveEvent) return next;
    const existing = next.forwardedSubRunEvents ?? [];
    if (existing.some((item) => isSameSubRunLiveEvent(item, liveEvent))) return next;
    const appended = [...existing, liveEvent];
    const capped = appended.length > MAX_SUB_RUN_LIVE_EVENTS
      ? appended.slice(appended.length - MAX_SUB_RUN_LIVE_EVENTS)
      : appended;
    return { ...next, forwardedSubRunEvents: capped };
  }

  // context.* events
  if (type === 'context.usage_updated') {
    const contextUsage = mergeContextUsagePayload(event, next.contextUsage) as SessionContextUsage;
    return { ...next, contextUsage };
  }
  if (type === 'context.compacted' || type === 'context.compaction_ended') {
    const outcomeStatus = typeof event.outcome === 'string' && event.outcome.trim()
      ? event.outcome.trim().toUpperCase()
      : 'APPLIED';
    if (outcomeStatus === 'SKIPPED') return { ...next, phase: 'CONTEXT_COMPACTION_SKIPPED' };
    if (outcomeStatus === 'FAILED') return { ...next, phase: 'CONTEXT_COMPACTION_FAILED' };
    if (outcomeStatus === 'CANCELLED') return { ...next, phase: 'CONTEXT_COMPACTION_CANCELLED' };
    return { ...next, phase: 'CONTEXT_COMPACTED' };
  }
  if (type === 'context.compaction_skipped') {
    return { ...next, phase: 'CONTEXT_COMPACTION_SKIPPED' };
  }
  if (type === 'context.compaction_failed') {
    return { ...next, phase: 'CONTEXT_COMPACTION_FAILED' };
  }
  if (type === 'context.compaction_cancelled') {
    return { ...next, phase: 'CONTEXT_COMPACTION_CANCELLED' };
  }

  return next;
}
