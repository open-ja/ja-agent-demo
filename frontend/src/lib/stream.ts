import type {
  AgentStreamEvent,
  ChatMessage,
  ConnectionState,
  StreamState,
  ToolCall,
  ToolCallStatus,
} from '../types';
import { mergeContextUsagePayload } from './contextBudget.ts';
import { compareDualCursor, formatDualCursor, isStreamGapEvent, normalizeDualCursor, parseDualCursor } from './dualCursor.ts';
import { normalizeWireBudget } from './wireDecoder.ts';

/** Create a stable local identity; sequence-based IDs make replayed frames idempotent. */
function localId(runId: string, kind: string, sequence?: number | string): string {
  return `stream-${runId}-${kind}-${sequence ?? 'live'}`;
}

function messageFromEvent(runId: string, event: AgentStreamEvent, role: string, sequence?: number | string): ChatMessage {
  return {
    entryId: localId(runId, role, sequence),
    parentId: null,
    type: role === 'system' ? 'compaction' : 'message',
    role,
    text: event.text ?? '',
    thinking: role === 'assistant' ? '' : null,
    toolCalls: role === 'assistant' ? [] : undefined,
    createdAt: event.timestamp ?? new Date().toISOString(),
    pending: true,
    streaming: role === 'assistant',
  };
}

/** Insert or patch a tool call on whichever assistant message owns its toolCallId. */
function upsertTool(state: StreamState, call: ToolCall, sequence?: number | string): StreamState {
  let found = false;
  let messages = state.messages.map((message) => {
    if (!message.toolCalls?.some((item) => item.id === call.id)) return message;
    found = true;
    return {
      ...message,
      toolCalls: message.toolCalls.map((item) => item.id === call.id ? { ...item, ...call } : item),
    };
  });
  if (found) return { ...state, messages };

  let targetId = state.currentMessageId;
  if (!targetId || !state.messages.some((message) => message.entryId === targetId && message.role === 'assistant')) {
    const latestAssistant = [...state.messages].reverse().find((message) => message.role === 'assistant');
    targetId = latestAssistant?.entryId ?? localId(state.runId, 'assistant', sequence);
  }
  const exists = state.messages.some((message) => message.entryId === targetId);
  if (!exists) {
    const created = messageFromEvent(state.runId, { timestamp: new Date().toISOString() }, 'assistant', sequence);
    created.entryId = targetId;
    created.toolCalls = [call];
    messages = [...state.messages, created];
  } else {
    messages = state.messages.map((message) => message.entryId === targetId
      ? { ...message, toolCalls: [...(message.toolCalls ?? []), call] }
      : message);
  }
  return { ...state, messages, currentMessageId: targetId };
}

/** Patch matching tool calls without touching unrelated messages; returns the same state when unchanged. */
function updateToolCalls(state: StreamState, updater: (call: ToolCall) => ToolCall | null): StreamState {
  let changed = false;
  const messages = state.messages.map((message) => {
    if (!message.toolCalls?.length) return message;
    let messageChanged = false;
    const toolCalls = message.toolCalls.map((call) => {
      const next = updater(call);
      if (!next || next === call) return call;
      messageChanged = true;
      changed = true;
      return next;
    });
    return messageChanged ? { ...message, toolCalls } : message;
  });
  return changed ? { ...state, messages } : state;
}

/** Apply exactly one serializer event to the ephemeral stream projection. */
function applyStreamEvent(state: StreamState, eventName: string, event: AgentStreamEvent): StreamState {
  // Use dual cursor / journalCursor as identity key when live sequence is absent or 0 so
  // consecutive journal replay frames never collide on `stream-<runId>-<role>-0`.
  const sequence: number | string | undefined = (typeof event.sequence === 'number' && event.sequence > 0)
    ? event.sequence
    : (event.cursor ?? event.journalCursor ?? event.sequence);
  const runId = state.runId;
  const normalizedName = eventName.trim().toLowerCase();

  if (normalizedName === 'stream.gap') {
    return { ...state, streamGap: true, connection: 'reconnecting' };
  }

  if (normalizedName === 'draft.reset') {
    const id = state.currentMessageId;
    if (!id) return { ...state, phase: 'DRAFT_RESET' };
    return {
      ...state,
      phase: 'DRAFT_RESET',
      messages: state.messages.map((message) =>
        message.entryId === id ? { ...message, text: '', thinking: '' } : message),
    };
  }

  if (normalizedName === 'budget.updated') {
    const budget = event.budget ?? normalizeWireBudget(event);
    return budget ? { ...state, budget } : state;
  }

  if (normalizedName === 'run.paused') {
    return {
      ...state,
      phase: 'PAUSED',
      suspended: false,
      paused: true,
      connection: event.deliveryMode === 'REPLAY' ? state.connection : 'closed',
    };
  }

  if (normalizedName === 'guardrail.triggered') {
    const existing = state.guardrailNotices ?? [];
    const notice = event.guardrailNotice ?? {
      stage: typeof event.stage === 'string' && event.stage.trim() ? event.stage.trim() : 'INPUT',
      guardrailName: typeof event.guardrailName === 'string' && event.guardrailName.trim()
        ? event.guardrailName.trim()
        : 'guardrail',
      action: typeof event.action === 'string' && event.action.trim() ? event.action.trim() : 'WARN',
      reason: typeof event.reason === 'string' ? event.reason : '',
      excerpt: typeof event.excerpt === 'string' ? event.excerpt : null,
      at: typeof event.at === 'string' && event.at ? event.at : (event.timestamp ?? new Date().toISOString()),
    };
    const duplicate = existing.some((item) =>
      item.stage === notice.stage
      && item.guardrailName === notice.guardrailName
      && item.action === notice.action
      && item.reason === notice.reason
      && (item.excerpt ?? null) === (notice.excerpt ?? null)
      && item.at === notice.at);
    return duplicate ? state : { ...state, guardrailNotices: [...existing, notice] };
  }

  if (normalizedName === 'sub_run.event_forwarded') {
    const existing = state.forwardedSubRunEvents ?? [];
    const liveEvent = event.subRunLiveEvent ?? {
      childSessionId: typeof event.childSessionId === 'string' ? event.childSessionId : '',
      childRunId: typeof event.childRunId === 'string' ? event.childRunId : '',
      eventType: typeof event.eventType === 'string' && event.eventType.trim() ? event.eventType.trim() : 'event',
      summary: typeof event.summary === 'string' ? event.summary : '',
      at: typeof event.at === 'string' && event.at ? event.at : (event.timestamp ?? new Date().toISOString()),
    };
    if (!liveEvent.childRunId && !liveEvent.childSessionId && !liveEvent.summary) return state;
    const duplicate = existing.some((item) =>
      item.childSessionId === liveEvent.childSessionId
      && item.childRunId === liveEvent.childRunId
      && item.eventType === liveEvent.eventType
      && item.summary === liveEvent.summary
      && item.at === liveEvent.at);
    if (duplicate) return state;
    const appended = [...existing, liveEvent];
    const capped = appended.length > 100 ? appended.slice(appended.length - 100) : appended;
    return { ...state, forwardedSubRunEvents: capped };
  }

  if (normalizedName.startsWith('loop_guard.')) {
    const existing = state.loopGuardNotices ?? [];
    const notice = event.notice ?? {
      turnIndex: typeof event.turnIndex === 'number' && Number.isFinite(event.turnIndex)
        ? event.turnIndex
        : (state.activeTurn ?? 0),
      kind: typeof event.kind === 'string' && event.kind.trim() ? event.kind.trim() : 'LOOP_GUARD',
      reason: typeof event.reason === 'string' ? event.reason : '',
      action: typeof event.action === 'string' ? event.action : '',
      at: typeof event.at === 'string' && event.at ? event.at : (event.timestamp ?? new Date().toISOString()),
    };
    const duplicate = existing.some((item) =>
      item.turnIndex === notice.turnIndex && item.kind === notice.kind && item.reason === notice.reason && item.at === notice.at);
    return duplicate ? state : { ...state, loopGuardNotices: [...existing, notice] };
  }

  if (normalizedName === 'tool.outcome_unknown' || normalizedName === 'run.outcome_unknown') {
    const outcome = event.unknownOutcome ?? null;
    const prev = state.unknownOutcomes ?? [];
    const unknownOutcomes = outcome
      ? (prev.some((item) => item.intentId === outcome.intentId)
        ? prev.map((item) => item.intentId === outcome.intentId && outcome.revision >= item.revision ? outcome : item)
        : [...prev, outcome])
      : prev;
    // Per-tool unknown is audit evidence while siblings may still run; only run.outcome_unknown transitions phase.
    const isRunOutcomeUnknown = normalizedName === 'run.outcome_unknown';
    let next: StreamState = {
      ...state,
      unknownOutcomes,
      ...(isRunOutcomeUnknown
        ? {
          phase: 'OUTCOME_UNKNOWN',
          error: event.errorMessage ?? event.error ?? state.error,
        }
        : {}),
    };
    if (event.toolCallId) {
      next = upsertTool(next, {
        id: event.toolCallId,
        name: event.toolName ?? outcome?.toolName ?? 'tool',
        status: 'outcome_unknown',
        intentId: event.intentId ?? outcome?.intentId,
        batchId: event.batchId ?? outcome?.batchId,
        callIndex: event.callIndex ?? outcome?.callIndex,
      }, sequence);
    }
    return next;
  }

  if (normalizedName === 'tool.outcome_resolved') {
    const prev = state.unknownOutcomes ?? [];
    const filtered = prev.filter((item) => {
      if (event.intentId && item.intentId === event.intentId) return false;
      if (event.batchId && event.callIndex !== undefined && item.batchId === event.batchId && item.callIndex === event.callIndex) return false;
      if (event.toolCallId && item.toolCallId === event.toolCallId) return false;
      return true;
    });
    const nextPhase = filtered.length === 0 && state.phase === 'OUTCOME_UNKNOWN' ? 'OUTCOME_RESOLVED' : state.phase;
    const next = filtered.length === prev.length && nextPhase === state.phase
      ? state
      : { ...state, unknownOutcomes: filtered, phase: nextPhase };
    if (event.toolCallId) {
      return updateToolCalls(next, (call) =>
        call.id === event.toolCallId && call.status === 'outcome_unknown'
          ? { ...call, status: event.disposition === 'CONFIRM_FAILED' ? 'error' : 'success' }
          : null);
    }
    return next;
  }

  if (
    normalizedName === 'suspension.opened'
    || normalizedName === 'suspension.updated'
    || normalizedName === 'suspension.item_resolved'
    || normalizedName === 'suspension.resolved'
  ) {
    const incoming = event.suspension ?? null;
    const current = state.suspension ?? null;
    // Patch a single item emitted by real AgentEventWireCodec `suspension.item_resolved`.
    let effectiveBatch = incoming;
    if (!effectiveBatch && normalizedName === 'suspension.item_resolved' && event.suspensionItem && current) {
      const nextRev = typeof event.batchRevision === 'number' && Number.isFinite(event.batchRevision)
        ? event.batchRevision
        : current.revision;
      if (current.batchId === (event.batchId ?? current.batchId) && (current.state === 'OUTCOME_UNKNOWN' ? nextRev > current.revision : nextRev >= current.revision)) {
        const patched = event.suspensionItem;
        const found = current.items.some((item) => item.itemId === patched.itemId);
        effectiveBatch = {
          ...current,
          revision: nextRev,
          items: found
            ? current.items.map((item) => item.itemId === patched.itemId ? patched : item)
            : [...current.items, patched],
        };
      } else {
        return state;
      }
    }
    // Monotonic (batchId, revision) guard; equal-revision snapshots never clear an OUTCOME_UNKNOWN lock.
    const canApply = !effectiveBatch || !current || effectiveBatch.batchId !== current.batchId
      || (current.state === 'OUTCOME_UNKNOWN' ? effectiveBatch.revision > current.revision : effectiveBatch.revision >= current.revision);
    if (!canApply) return state;
    let next: StreamState = {
      ...state,
      suspension: effectiveBatch ?? current,
      suspended: normalizedName === 'suspension.resolved'
        ? false
        : event.deliveryMode === 'REPLAY'
          ? state.suspended
          : true,
      connection: event.deliveryMode === 'REPLAY'
        ? state.connection
        : normalizedName === 'suspension.resolved' ? 'connected' : 'closed',
    };
    const itemsToSync = effectiveBatch?.items ?? (event.suspensionItem ? [event.suspensionItem] : []);
    for (const item of itemsToSync) {
      if (item.kind === 'APPROVAL' && item.approval) {
        const toolStatus: ToolCallStatus = item.state === 'PENDING' || item.state === 'WAITING'
          ? 'awaiting_approval'
          : item.state === 'DENIED' || item.state === 'CANCELLED'
            ? 'denied'
            : item.state === 'EXPIRED'
              ? 'expired'
              : 'pending';
        next = upsertTool(next, {
          id: item.approval.toolCallId,
          name: item.approval.toolName,
          status: toolStatus,
          intentId: item.intentId ?? undefined,
          batchId: effectiveBatch?.batchId ?? event.batchId,
          callIndex: item.callIndex,
        }, sequence);
      } else if (item.kind === 'INPUT' && item.input) {
        const isOpen = item.state === 'PENDING' || item.state === 'WAITING';
        const nextStatus: ToolCallStatus = isOpen
          ? 'awaiting_input'
          : item.state === 'ANSWERED'
            ? 'success'
            : item.state === 'EXPIRED'
              ? 'expired'
              : 'denied';
        // Patch the real ask_user tool call in place instead of synthesizing `input-<itemId>`
        // which never matches the model's toolCallId and creates a duplicate card.
        const latestAssistant = [...next.messages].reverse().find((message) => message.role === 'assistant');
        const assistantCalls = latestAssistant?.toolCalls ?? [];
        const matchedCall = (item.intentId ? assistantCalls.find((call) => call.intentId === item.intentId) : undefined)
          ?? assistantCalls.find((call) => call.name === 'ask_user' && !call.intentId && call.status !== 'success' && call.status !== 'error');
        if (matchedCall) {
          next = updateToolCalls(next, (call) =>
            call.id === matchedCall.id
              ? {
                ...call,
                status: nextStatus,
                progress: isOpen ? item.input!.title : undefined,
                intentId: item.intentId ?? call.intentId,
                batchId: effectiveBatch?.batchId ?? event.batchId ?? call.batchId,
                callIndex: item.callIndex ?? call.callIndex,
              }
              : null);
        } else if (isOpen) {
          next = upsertTool(next, {
            id: `input-${item.itemId}`,
            name: 'ask_user',
            status: 'awaiting_input',
            progress: item.input.title,
            intentId: item.intentId ?? undefined,
            batchId: effectiveBatch?.batchId ?? event.batchId,
            callIndex: item.callIndex,
          }, sequence);
        }
      } else if (item.kind === 'EXTERNAL_CALL' && item.externalCall) {
        const isOpen = item.state === 'PENDING' || item.state === 'WAITING';
        const isErrorAnswer = item.answer?.isError === true || item.answer?.externalIsError === true;
        const toolStatus: ToolCallStatus = isOpen
          ? 'awaiting_input'
          : item.state === 'ANSWERED'
            ? (isErrorAnswer ? 'error' : 'success')
            : item.state === 'EXPIRED'
              ? 'expired'
              : 'denied';
        next = upsertTool(next, {
          id: item.externalCall.toolCallId || `ext-${item.itemId}`,
          name: item.externalCall.toolName,
          arguments: item.externalCall.arguments,
          status: toolStatus,
          progress: isOpen ? '等待客户端工具执行并回传…' : undefined,
          intentId: item.intentId ?? undefined,
          batchId: effectiveBatch?.batchId ?? event.batchId,
          callIndex: item.callIndex,
        }, sequence);
      }
    }
    return next;
  }

  if (normalizedName === 'suspension.closed' || normalizedName === 'suspension.expired') {
    return {
      ...state,
      suspension: null,
      suspended: event.deliveryMode === 'REPLAY' ? state.suspended : false,
    };
  }

  if (normalizedName === 'turn.started') {
    const activeTurn = typeof event.turnIndex === 'number' && Number.isFinite(event.turnIndex)
      ? event.turnIndex
      : (state.activeTurn ?? 0) + 1;
    return { ...state, activeTurn, phase: 'TURN_RUNNING' };
  }

  if (normalizedName === 'run.started' || normalizedName === 'run.accepted') {
    return { ...state, connection: 'connected', streamGap: false, error: null };
  }

  if (normalizedName === 'message.start') {
    const role = event.messageType ?? 'assistant';
    if (role === 'user') {
      const duplicate = [...state.messages].reverse().find((message) =>
        message.role === 'user' && message.pending && message.text === (event.text ?? ''),
      );
      if (duplicate) {
        return {
          ...state,
          messages: state.messages.map((message) => message.entryId === duplicate.entryId ? { ...message, pending: false } : message),
        };
      }
      const created = messageFromEvent(runId, event, 'user', sequence);
      return { ...state, messages: [...state.messages, created] };
    }
    if (role === 'assistant') {
      const created = messageFromEvent(runId, event, 'assistant', sequence);
      const exists = state.messages.some((message) => message.entryId === created.entryId);
      return {
        ...state,
        currentMessageId: created.entryId,
        messages: exists
          ? state.messages.map((message) => message.entryId === created.entryId ? { ...message, ...created } : message)
          : [...state.messages, created],
      };
    }
    if (role === 'tool' && event.toolCallId) {
      return upsertTool(state, {
        id: event.toolCallId,
        name: event.toolName ?? 'tool',
        result: event.text,
        isError: event.isError,
        durationMillis: event.durationMillis,
        status: event.isError ? 'error' : 'success',
      }, sequence);
    }
    return state;
  }

  if (normalizedName === 'message.delta') {
    const deltaType = event.deltaType;
    if (deltaType === 'error') {
      return { ...state, error: event.error ?? event.errorMessage ?? event.text ?? '模型响应失败' };
    }
    if (deltaType === 'tool_call_start' && event.toolCallId) {
      const next = upsertTool(state, {
        id: event.toolCallId,
        name: event.toolName ?? 'tool',
        status: 'preparing',
      }, sequence);
      return { ...next, currentMessageId: next.currentMessageId ?? state.currentMessageId };
    }
    if (deltaType === 'tool_call_end' && event.toolCallId) {
      return upsertTool(state, {
        id: event.toolCallId,
        name: event.toolName ?? 'tool',
        arguments: event.arguments,
        status: 'pending',
      }, sequence);
    }
    if (deltaType === 'tool_call_delta') {
      return state;
    }
    if (deltaType === 'done') {
      const id = state.currentMessageId;
      return {
        ...state,
        messages: state.messages.map((message) => message.entryId === id
          ? { ...message, text: event.text ?? message.text, streaming: false, pending: false }
          : message),
      };
    }
    if (deltaType !== 'text_delta' && deltaType !== 'thinking_delta') return state;

    let targetId = state.currentMessageId;
    if (!targetId || !state.messages.some((message) => message.entryId === targetId && message.role === 'assistant')) {
      targetId = localId(runId, 'assistant', 'live');
      const created = messageFromEvent(runId, event, 'assistant');
      created.entryId = targetId;
      return {
        ...state,
        currentMessageId: targetId,
        messages: [...state.messages, {
          ...created,
          text: deltaType === 'text_delta' ? event.delta ?? '' : '',
          thinking: deltaType === 'thinking_delta' ? event.delta ?? '' : '',
        }],
      };
    }
    return {
      ...state,
      messages: state.messages.map((message) => {
        if (message.entryId !== targetId) return message;
        return deltaType === 'text_delta'
          ? { ...message, text: `${message.text ?? ''}${event.delta ?? ''}`, streaming: true, pending: true }
          : { ...message, thinking: `${message.thinking ?? ''}${event.delta ?? ''}`, streaming: true, pending: true };
      }),
    };
  }

  if (normalizedName === 'message.end') {
    const role = typeof event.messageType === 'string' ? event.messageType.trim().toLowerCase() : '';
    if (role === 'user') {
      return {
        ...state,
        messages: state.messages.map((message) => message.role === 'user' && message.pending && message.text === (event.text ?? message.text)
          ? { ...message, pending: false }
          : message),
      };
    }
    if (role === 'tool') {
      // Tool-role message.end frames must NEVER overwrite the assistant's streaming text (P2 #22).
      if (!event.toolCallId) return state;
      return upsertTool(state, {
        id: event.toolCallId,
        name: event.toolName ?? 'tool',
        ...(event.text !== undefined ? { result: event.text } : {}),
        ...(event.isError !== undefined ? { isError: event.isError, status: event.isError ? 'error' : 'success' } : {}),
        ...(event.durationMillis !== undefined ? { durationMillis: event.durationMillis } : {}),
      }, sequence);
    }
    if (role && role !== 'assistant') {
      return state;
    }
    const id = state.currentMessageId;
    return {
      ...state,
      messages: state.messages.map((message) => message.entryId === id && message.role === 'assistant'
        ? { ...message, text: event.text ?? message.text, streaming: false, pending: false }
        : message),
    };
  }

  if ((normalizedName === 'tool.start' || normalizedName === 'tool.started' || normalizedName === 'tool.execution_start') && event.toolCallId) {
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? 'tool',
      arguments: event.arguments,
      status: 'running',
      startedAt: Date.now(),
      progress: undefined,
      result: undefined,
      ...(event.executionKey ? { executionKey: event.executionKey } : {}),
    }, sequence);
  }

  if ((normalizedName === 'tool.update' || normalizedName === 'tool.progress' || normalizedName === 'tool.execution_update') && event.toolCallId) {
    const progress = event.text ?? (event.details === undefined ? undefined : JSON.stringify(event.details));
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? 'tool',
      status: 'running',
      progress,
    }, sequence);
  }

  if ((normalizedName === 'tool.end' || normalizedName === 'tool.completed' || normalizedName === 'tool.execution_end' || normalizedName === 'tool.failed') && event.toolCallId) {
    const allCalls = state.messages.flatMap((message) => message.toolCalls ?? []);
    const existing = (event.executionKey
      ? allCalls.find((call) => call.executionKey === event.executionKey)
      : undefined)
      ?? allCalls.find((call) => call.id === event.toolCallId);
    const alreadySettled = Boolean(
      existing
      && (existing.status === 'success'
        || existing.status === 'error'
        || existing.status === 'denied'
        || existing.status === 'expired'),
    );
    // Idempotency guard: a journal REPLAY (or duplicate executionKey) arriving after a settled
    // live `tool.execution_end` must neither duplicate the tool card nor clobber live metadata.
    if (alreadySettled && (event.deliveryMode === 'REPLAY' || (event.executionKey && existing?.executionKey === event.executionKey))) {
      return state;
    }
    // Denied/expired tools keep their approval outcome even if the backend also emits an error result.
    const preservedStatus = existing?.status === 'denied' || existing?.status === 'expired' ? existing.status : undefined;
    const incomingResult = event.details ?? event.text;
    const incomingDuration = event.durationMillis ?? (existing?.startedAt ? Date.now() - existing.startedAt : undefined);
    return upsertTool(state, {
      id: existing?.id ?? event.toolCallId,
      name: event.toolName ?? existing?.name ?? 'tool',
      status: preservedStatus ?? (event.isError ? 'error' : 'success'),
      result: incomingResult !== undefined ? incomingResult : existing?.result,
      isError: event.isError,
      progress: undefined,
      durationMillis: incomingDuration !== undefined ? incomingDuration : existing?.durationMillis,
      ...(event.executionKey ?? existing?.executionKey ? { executionKey: event.executionKey ?? existing?.executionKey } : {}),
    }, sequence);
  }

  if (normalizedName === 'run.suspended') {
    // Live pause closes the current SSE segment; REPLAY pause keeps reading until resumed/EOF.
    const nextSuspension = event.suspension ?? state.suspension ?? null;
    return {
      ...state,
      suspended: true,
      suspension: nextSuspension,
      connection: event.deliveryMode === 'REPLAY' ? state.connection : 'closed',
    };
  }

  if (normalizedName === 'run.resumed') {
    const suspensionItemStates = new Map<string, string>();
    for (const item of state.suspension?.items ?? []) {
      if (item.kind === 'APPROVAL' && item.approval?.toolCallId) {
        suspensionItemStates.set(item.approval.toolCallId, item.state);
      }
    }
    const blocked = (status: string | undefined): boolean =>
      status === 'DENIED' || status === 'EXPIRED' || status === 'CANCELLED';
    const withRunningTools = updateToolCalls(state, (call) => {
      if (!state.suspension && call.status !== 'awaiting_approval' && call.status !== 'pending') return null;
      const itemState = suspensionItemStates.get(call.id);
      if (blocked(itemState) || call.status === 'denied' || call.status === 'expired') return null;
      const inBatch = suspensionItemStates.has(call.id);
      const shouldRun = call.status === 'awaiting_approval' || (inBatch && call.status === 'pending');
      if (!shouldRun) return null;
      return { ...call, status: 'running', startedAt: call.startedAt ?? Date.now() };
    });
    return {
      ...withRunningTools,
      phase: 'RUNNING',
      suspended: false,
      paused: false,
      suspension: null,
      connection: 'connected',
      error: null,
    };
  }

  if (normalizedName === 'output.correction_requested') {
    const rawAttempt = Number(event.attempt);
    const attempt = Number.isFinite(rawAttempt) ? rawAttempt : 1;
    return {
      ...state,
      correctionStatus: `正在校验并重新生成结构化结果（第 ${attempt} 次）`,
    };
  }

  if (normalizedName === 'model.call_started' || normalizedName === 'model.call_ended' || normalizedName === 'sub_run.ended') {
    // Telemetry sub-run/model lifecycle events are rendered by dedicated panels, never as chat messages.
    return state;
  }

  if (normalizedName === 'context.usage_updated') {
    const contextUsage = mergeContextUsagePayload(event, state.contextUsage);
    return { ...state, contextUsage };
  }

  if (normalizedName === 'context.compaction_started') {
    return {
      ...state,
      isCompacting: true,
      compactingTrigger: typeof event.trigger === 'string' ? event.trigger : 'auto',
      compactingTokensBefore: typeof event.tokensBefore === 'number' ? event.tokensBefore : null,
    };
  }

  if (
    normalizedName === 'context.compaction_failed'
    || normalizedName === 'context.compaction_skipped'
    || normalizedName === 'context.compaction_cancelled'
  ) {
    return {
      ...state,
      isCompacting: false,
      compactingTrigger: null,
      compactingTokensBefore: null,
    };
  }

  if (normalizedName === 'context.compacted' || normalizedName === 'context.compaction_ended') {
    const outcomeStatus = typeof event.outcome === 'string' && event.outcome.trim()
      ? event.outcome.trim().toUpperCase()
      : 'APPLIED';
    if (outcomeStatus !== 'APPLIED') {
      // Non-APPLIED outcomes (SKIPPED / FAILED / CANCELLED) clear the active flag without
      // inserting a misleading compaction card into the transcript.
      return {
        ...state,
        isCompacting: false,
        compactingTrigger: null,
        compactingTokensBefore: null,
      };
    }
    const created = messageFromEvent(runId, event, 'system', sequence);
    const details = event.details && typeof event.details === 'object'
      ? event.details as Record<string, unknown>
      : undefined;
    const entryId = typeof event.entryId === 'string' && event.entryId.trim()
      ? event.entryId.trim()
      : created.entryId;
    const compactionMessage: ChatMessage = {
      ...created,
      entryId,
      type: 'compaction',
      role: 'compaction',
      text: '',
      streaming: false,
      pending: false,
      compaction: {
        summary: event.summary ?? '',
        firstKeptEntryId: event.firstKeptEntryId ?? '',
        tokensBefore: event.tokensBefore ?? 0,
        tokensAfter: event.tokensAfter ?? 0,
        ...(typeof details?.trigger === 'string' ? { trigger: details.trigger } : typeof event.trigger === 'string' ? { trigger: event.trigger } : {}),
        ...(typeof details?.strategy === 'string' ? { strategy: details.strategy } : typeof event.strategy === 'string' ? { strategy: event.strategy } : {}),
        ...(typeof details?.splitTurn === 'boolean' ? { splitTurn: details.splitTurn } : {}),
        ...(typeof details?.removedMessages === 'number' ? { removedMessages: details.removedMessages } : {}),
        ...(typeof details?.retainedMessages === 'number' ? { retainedMessages: details.retainedMessages } : {}),
        ...(typeof details?.durationMillis === 'number' ? { durationMillis: details.durationMillis } : {}),
        ...(typeof details?.customInstructions === 'string' ? { customInstructions: details.customInstructions } : {}),
      },
    };
    const duplicate = state.messages.some((message) => isMatchingCompaction(message, compactionMessage));
    return {
      ...state,
      isCompacting: false,
      compactingTrigger: null,
      compactingTokensBefore: null,
      messages: duplicate ? state.messages : [...state.messages, compactionMessage],
    };
  }

  if (
    normalizedName === 'run.completed'
    || normalizedName === 'run.failed'
    || normalizedName === 'run.cancelled'
  ) {
    const isFailed = normalizedName === 'run.failed';
    const isCompleted = normalizedName === 'run.completed';
    return {
      ...state,
      connection: 'closed',
      terminal: true,
      phase: isCompleted ? 'COMPLETED' : isFailed ? 'FAILED' : 'CANCELLED',
      suspended: false,
      paused: false,
      streamGap: false,
      suspension: null,
      correctionStatus: null,
      isCompacting: false,
      compactingTrigger: null,
      compactingTokensBefore: null,
      structuredOutput: event.structuredOutput ?? state.structuredOutput ?? null,
      error: isFailed ? event.error ?? event.errorMessage ?? '运行失败' : state.error,
      messages: state.messages.map((message) => ({
        ...message,
        text: isCompleted && message.entryId === state.currentMessageId && event.text ? event.text : message.text,
        streaming: false,
        pending: false,
      })),
    };
  }

  return state;
}

/**
 * Deduplicates incoming frames via canonical dual-cursor comparison (`journalCursor:epoch:liveSeq`)
 * whenever present so consecutive journal replay frames with `liveSequence = 0` (`10:100:0`,
 * `11:100:0`, ...) are all accepted, falling back to epoch-scoped numeric `sequence` only when
 * no dual cursor is supplied.
 */
export function reduceStreamEvent(state: StreamState, eventName: string, event: AgentStreamEvent): StreamState {
  // Gap frames signal missing history; keep cursors and epoch unchanged until recovery completes.
  if (isStreamGapEvent(eventName) || isStreamGapEvent(event.type)) {
    return applyStreamEvent(state, eventName, event);
  }
  const incomingEpoch = typeof event.streamEpoch === 'string' && event.streamEpoch ? event.streamEpoch : null;
  let working = state;
  let epochChanged = false;
  if (incomingEpoch) {
    if (working.streamEpoch && working.streamEpoch !== incomingEpoch) {
      epochChanged = true;
      working = { ...working, streamEpoch: incomingEpoch, lastSequence: undefined, lastCursor: null };
    } else if (!working.streamEpoch) {
      working = { ...working, streamEpoch: incomingEpoch };
    }
  }

  const effectiveEpoch = incomingEpoch ?? working.streamEpoch ?? null;
  const fallbackLiveSeq = typeof event.liveSequence === 'number' && Number.isFinite(event.liveSequence)
    ? event.liveSequence
    : (typeof event.sequence === 'number' && Number.isFinite(event.sequence) ? event.sequence : 0);
  const incomingCursor = normalizeDualCursor(event.cursor, effectiveEpoch)
    ?? (typeof event.journalCursor === 'number' && Number.isFinite(event.journalCursor) && effectiveEpoch
      ? formatDualCursor(event.journalCursor, effectiveEpoch, fallbackLiveSeq)
      : null);

  const sequence = typeof event.sequence === 'number' && Number.isFinite(event.sequence)
    ? event.sequence
    : undefined;

  if (incomingCursor) {
    const currentCursor = normalizeDualCursor(working.lastCursor, working.streamEpoch);
    const cmp = compareDualCursor(currentCursor, incomingCursor);
    if (cmp === 'epoch-changed') {
      epochChanged = true;
      working = { ...working, lastSequence: undefined, lastCursor: null };
    } else if (cmp === 'duplicate') {
      return state;
    }
    const parsedIncoming = parseDualCursor(incomingCursor);
    if (parsedIncoming && (!working.streamEpoch || working.streamEpoch !== parsedIncoming.epoch)) {
      working = { ...working, streamEpoch: parsedIncoming.epoch };
    }
  } else if (!epochChanged && sequence !== undefined && typeof working.lastSequence === 'number' && sequence <= working.lastSequence) {
    return state;
  }

  const next = applyStreamEvent(working, eventName, event);
  if (incomingCursor) {
    const parsed = parseDualCursor(incomingCursor);
    // Keep journal-only replay frames (`liveSeq = 0`) from pinning `lastSequence` to 0.
    const liveSeq = parsed && parsed.liveSeq > 0 ? parsed.liveSeq : undefined;
    const prevSeq = epochChanged ? undefined : next.lastSequence;
    const nextSeq = liveSeq !== undefined
      ? (prevSeq === undefined ? liveSeq : Math.max(prevSeq, liveSeq))
      : prevSeq;
    return {
      ...next,
      lastCursor: incomingCursor,
      transportCursor: incomingCursor,
      lastSequence: nextSeq,
    };
  }
  if (sequence === undefined) return next;
  const previous = epochChanged ? undefined : next.lastSequence;
  return { ...next, lastSequence: previous === undefined ? sequence : Math.max(previous, sequence) };
}

/**
 * Identifies duplicate compaction projections between live SSE frames and persisted history.
 * Ephemeral stream IDs differ from durable store entry IDs, so matching also compares the
 * boundary anchor plus exact token accounting.
 */
function isMatchingCompaction(existing: ChatMessage, incoming: ChatMessage): boolean {
  if (!existing.compaction || !incoming.compaction) return false;
  if (existing.entryId === incoming.entryId) return true;
  const a = existing.compaction;
  const b = incoming.compaction;
  return Boolean(
    a.firstKeptEntryId
    && b.firstKeptEntryId
    && a.firstKeptEntryId === b.firstKeptEntryId
    && a.tokensBefore === b.tokensBefore
    && a.tokensAfter === b.tokensAfter,
  );
}

/** Keeps the authoritative persisted compaction entry while backfilling optional live metadata. */
function mergeCompactionMessage(existing: ChatMessage, incoming: ChatMessage): ChatMessage {
  const existingEphemeral = existing.entryId.startsWith('stream-') || existing.entryId.startsWith('local-');
  const incomingEphemeral = incoming.entryId.startsWith('stream-') || incoming.entryId.startsWith('local-');
  const preferred = !existingEphemeral && incomingEphemeral ? existing : incoming;
  const fallback = preferred === existing ? incoming : existing;
  return {
    ...fallback,
    ...preferred,
    compaction: {
      ...fallback.compaction!,
      ...preferred.compaction!,
      summary: preferred.compaction!.summary || fallback.compaction!.summary,
    },
  };
}

/** Merge authoritative history with ephemeral output and collapse standalone tool results into their cards (O(n) indexed). */
export function mergeMessages(persisted: ChatMessage[], drafts: ChatMessage[], streamed: ChatMessage[]): ChatMessage[] {
  const isSameUserContent = (a: ChatMessage, b: ChatMessage): boolean =>
    a.role === 'user'
    && !a.pending
    && a.text === b.text
    && (a.attachments?.length ?? 0) === (b.attachments?.length ?? 0);
  const lastPersisted = persisted.at(-1);
  let lastPersistedUser: ChatMessage | undefined;
  for (let i = persisted.length - 1; i >= 0; i -= 1) {
    if (!persisted[i].pending && persisted[i].role === 'user') {
      lastPersistedUser = persisted[i];
      break;
    }
  }
  const streamHasNonUser = streamed.some((item) => item.role !== 'user');
  const isOptimisticPendingUser = (message: ChatMessage): boolean =>
    Boolean(message.pending)
    && message.role === 'user'
    && (message.entryId.startsWith('local-') || message.entryId.startsWith('stream-'));

  const compactionBoundaryKey = (message: ChatMessage): string | null => {
    const c = message.compaction;
    if (!c || !c.firstKeptEntryId) return null;
    return `${c.firstKeptEntryId}|${c.tokensBefore}|${c.tokensAfter}`;
  };

  const combined: ChatMessage[] = [];
  const indexByEntryId = new Map<string, number>();
  const indexByCompactionKey = new Map<string, number>();

  const registerIndices = (message: ChatMessage, idx: number): void => {
    indexByEntryId.set(message.entryId, idx);
    const cKey = compactionBoundaryKey(message);
    if (cKey) indexByCompactionKey.set(cKey, idx);
  };

  const pushMessage = (message: ChatMessage, source: 'persisted' | 'draft' | 'stream'): void => {
    if (source === 'draft' && isOptimisticPendingUser(message)) {
      // Only suppress a pre-202 draft when the persisted tail is already this exact prompt so
      // intentionally repeating an earlier prompt after an assistant reply is preserved.
      if (lastPersisted && isSameUserContent(lastPersisted, message)) return;
    } else if (source === 'stream' && isOptimisticPendingUser(message)) {
      const matchesTail = Boolean(lastPersisted && isSameUserContent(lastPersisted, message));
      const matchesRunTurn = streamHasNonUser && Boolean(lastPersistedUser && isSameUserContent(lastPersistedUser, message));
      if (matchesTail || matchesRunTurn) return;
    }
    if (message.compaction) {
      const byEntry = indexByEntryId.get(message.entryId);
      const cKey = compactionBoundaryKey(message);
      const byBoundary = cKey !== null ? indexByCompactionKey.get(cKey) : undefined;
      const matchedCompactionIndex = byEntry !== undefined && combined[byEntry]?.compaction
        ? byEntry
        : (byBoundary !== undefined && isMatchingCompaction(combined[byBoundary], message) ? byBoundary : undefined);
      if (matchedCompactionIndex !== undefined) {
        const merged = mergeCompactionMessage(combined[matchedCompactionIndex], message);
        combined[matchedCompactionIndex] = merged;
        registerIndices(merged, matchedCompactionIndex);
        return;
      }
    }
    const existingIndex = indexByEntryId.get(message.entryId);
    if (existingIndex !== undefined) {
      const merged = { ...combined[existingIndex], ...message };
      combined[existingIndex] = merged;
      registerIndices(merged, existingIndex);
    } else {
      const nextIdx = combined.length;
      combined.push(message);
      registerIndices(message, nextIdx);
    }
  };

  for (const message of persisted) pushMessage(message, 'persisted');
  for (const message of drafts) pushMessage(message, 'draft');
  for (const message of streamed) pushMessage(message, 'stream');

  const results = new Map<string, ChatMessage>();
  const toolCallIds = new Set<string>();
  for (const message of combined) {
    if (message.toolCallId && (message.role === 'tool' || message.type === 'tool')) {
      results.set(message.toolCallId, message);
    }
    if (message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        toolCallIds.add(call.id);
      }
    }
  }

  return combined
    .filter((message) => !(
      message.toolCallId
      && results.has(message.toolCallId)
      && toolCallIds.has(message.toolCallId)
      && (message.role === 'tool' || message.type === 'tool')
    ))
    .map((message) => {
      if (!message.toolCalls?.length) return message;
      let changed = false;
      const toolCalls = message.toolCalls.map((call): ToolCall => {
        const result = results.get(call.id);
        if (!result || call.result !== undefined) return call;
        changed = true;
        return {
          ...call,
          result: result.text,
          isError: result.isError,
          durationMillis: result.durationMillis,
          status: result.isError ? 'error' : 'success',
        };
      });
      return changed ? { ...message, toolCalls } : message;
    });
}

export function emptyStream(sessionId: string, runId: string, connection: ConnectionState = 'connecting'): StreamState {
  return {
    sessionId,
    runId,
    messages: [],
    currentMessageId: null,
    connection,
    error: null,
    terminal: false,
    transportExhausted: false,
    streamEpoch: null,
    lastCursor: null,
    transportCursor: null,
    streamGap: false,
    suspended: false,
    paused: false,
    suspension: null,
    budget: null,
    unknownOutcomes: [],
    loopGuardNotices: [],
    phase: null,
    activeTurn: 0,
    revision: 0,
    correctionStatus: null,
    structuredOutput: null,
    contextUsage: null,
    isCompacting: false,
    compactingTrigger: null,
    compactingTokensBefore: null,
  };
}
