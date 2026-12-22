import type {
  AgentStreamEvent,
  ChatMessage,
  ConnectionState,
  StreamState,
  ToolCall,
  ToolCallStatus,
} from '../types';
import { mergeContextUsagePayload } from './contextBudget.ts';

/** Create a stable local identity; sequence-based IDs make replayed frames idempotent. */
function localId(runId: string, kind: string, sequence?: number | string): string {
  return `stream-${runId}-${kind}-${sequence ?? 'live'}`;
}

function messageFromEvent(runId: string, event: AgentStreamEvent, role: string, sequence?: number): ChatMessage {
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
function upsertTool(state: StreamState, call: ToolCall, sequence?: number): StreamState {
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
  const sequence = event.sequence;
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
    const budget = event.budget ?? null;
    return budget ? { ...state, budget } : state;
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
    let next: StreamState = {
      ...state,
      unknownOutcomes,
      phase: 'OUTCOME_UNKNOWN',
      error: event.errorMessage ?? event.error ?? state.error,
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

  if (
    normalizedName === 'suspension.opened'
    || normalizedName === 'suspension.updated'
    || normalizedName === 'suspension.item_resolved'
    || normalizedName === 'suspension.resolved'
  ) {
    const incoming = event.suspension ?? null;
    const current = state.suspension ?? null;
    // Monotonic (batchId, revision) guard; equal-revision snapshots never clear an OUTCOME_UNKNOWN lock.
    const canApply = !incoming || !current || incoming.batchId !== current.batchId
      || (current.state === 'OUTCOME_UNKNOWN' ? incoming.revision > current.revision : incoming.revision >= current.revision);
    if (!canApply) return state;
    let next: StreamState = {
      ...state,
      suspension: incoming ?? current,
      suspended: normalizedName === 'suspension.resolved' ? false : true,
      connection: normalizedName === 'suspension.resolved' ? 'connected' : 'closed',
    };
    if (incoming) {
      for (const item of incoming.items) {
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
            batchId: incoming.batchId,
            callIndex: item.callIndex,
          }, sequence);
        } else if (item.kind === 'INPUT' && item.input && (item.state === 'PENDING' || item.state === 'WAITING')) {
          next = upsertTool(next, {
            id: `input-${item.itemId}`,
            name: 'ask_user',
            status: 'awaiting_input',
            progress: item.input.title,
          }, sequence);
        }
      }
    }
    return next;
  }

  if (normalizedName === 'suspension.closed' || normalizedName === 'suspension.expired') {
    return { ...state, suspension: null, suspended: false };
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
    const role = event.messageType;
    if (role === 'user') {
      return {
        ...state,
        messages: state.messages.map((message) => message.role === 'user' && message.pending && message.text === (event.text ?? message.text)
          ? { ...message, pending: false }
          : message),
      };
    }
    const id = state.currentMessageId;
    return {
      ...state,
      messages: state.messages.map((message) => message.entryId === id
        ? { ...message, text: event.text ?? message.text, streaming: false, pending: false }
        : message),
    };
  }

  if ((normalizedName === 'tool.started' || normalizedName === 'tool.execution_start') && event.toolCallId) {
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? 'tool',
      arguments: event.arguments,
      status: 'running',
      startedAt: Date.now(),
      progress: undefined,
      result: undefined,
    }, sequence);
  }

  if ((normalizedName === 'tool.progress' || normalizedName === 'tool.execution_update') && event.toolCallId) {
    const progress = event.text ?? (event.details === undefined ? undefined : JSON.stringify(event.details));
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? 'tool',
      status: 'running',
      progress,
    }, sequence);
  }

  if ((normalizedName === 'tool.completed' || normalizedName === 'tool.execution_end' || normalizedName === 'tool.failed') && event.toolCallId) {
    const existing = state.messages.flatMap((message) => message.toolCalls ?? []).find((call) => call.id === event.toolCallId);
    // Denied/expired tools keep their approval outcome even if the backend also emits an error result.
    const preservedStatus = existing?.status === 'denied' || existing?.status === 'expired' ? existing.status : undefined;
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? existing?.name ?? 'tool',
      status: preservedStatus ?? (event.isError ? 'error' : 'success'),
      result: event.details ?? event.text,
      isError: event.isError,
      progress: undefined,
      durationMillis: event.durationMillis ?? (existing?.startedAt ? Date.now() - existing.startedAt : undefined),
    }, sequence);
  }

  if (normalizedName === 'run.suspended') {
    // Non-terminal pause: preserve history and suspension batch, close the current SSE segment.
    const nextSuspension = event.suspension ?? state.suspension ?? null;
    return { ...state, suspended: true, suspension: nextSuspension, connection: 'closed' };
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
      suspended: false,
      pendingApproval: null,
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

  if (normalizedName === 'context.compaction_failed') {
    return {
      ...state,
      isCompacting: false,
      compactingTrigger: null,
      compactingTokensBefore: null,
    };
  }

  if (normalizedName === 'context.compacted' || normalizedName === 'context.compaction_ended') {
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
      suspended: false,
      streamGap: false,
      pendingApproval: null,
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
 * Scope sequence deduplication by streamEpoch: replay of an already-applied sequence inside the
 * same epoch returns the identical state, while a new epoch resets the local high-water mark.
 */
export function reduceStreamEvent(state: StreamState, eventName: string, event: AgentStreamEvent): StreamState {
  const incomingEpoch = typeof event.streamEpoch === 'string' && event.streamEpoch ? event.streamEpoch : null;
  let working = state;
  let epochChanged = false;
  if (incomingEpoch) {
    if (working.streamEpoch && working.streamEpoch !== incomingEpoch) {
      epochChanged = true;
      working = { ...working, streamEpoch: incomingEpoch, lastSequence: undefined };
    } else if (!working.streamEpoch) {
      working = { ...working, streamEpoch: incomingEpoch };
    }
  }

  const sequence = typeof event.sequence === 'number' && Number.isFinite(event.sequence)
    ? event.sequence
    : undefined;
  if (!epochChanged && sequence !== undefined && typeof working.lastSequence === 'number' && sequence <= working.lastSequence) {
    return state;
  }

  const next = applyStreamEvent(working, eventName, event);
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

/** Merge authoritative history with ephemeral output and collapse standalone tool results into their cards. */
export function mergeMessages(persisted: ChatMessage[], drafts: ChatMessage[], streamed: ChatMessage[]): ChatMessage[] {
  const combined: ChatMessage[] = [];
  for (const message of [...persisted, ...drafts, ...streamed]) {
    const previous = combined.at(-1);
    if (message.pending && message.role === 'user' && previous && !previous.pending && previous.role === 'user' && previous.text === message.text) {
      continue;
    }
    if (message.compaction) {
      const matchedCompactionIndex = combined.findIndex((item) => isMatchingCompaction(item, message));
      if (matchedCompactionIndex >= 0) {
        combined[matchedCompactionIndex] = mergeCompactionMessage(combined[matchedCompactionIndex], message);
        continue;
      }
    }
    const existingIndex = combined.findIndex((item) => item.entryId === message.entryId);
    if (existingIndex >= 0) combined[existingIndex] = { ...combined[existingIndex], ...message };
    else combined.push(message);
  }

  const results = new Map<string, ChatMessage>();
  for (const message of combined) {
    if (message.toolCallId && (message.role === 'tool' || message.type === 'tool')) {
      results.set(message.toolCallId, message);
    }
  }
  const hasCall = (id: string): boolean => combined.some((message) => message.toolCalls?.some((call) => call.id === id));

  return combined
    .filter((message) => !(message.toolCallId && results.has(message.toolCallId) && hasCall(message.toolCallId) && (message.role === 'tool' || message.type === 'tool')))
    .map((message) => {
      if (!message.toolCalls?.length) return message;
      return {
        ...message,
        toolCalls: message.toolCalls.map((call) => {
          const result = results.get(call.id);
          if (!result || call.result !== undefined) return call;
          return {
            ...call,
            result: result.text,
            isError: result.isError,
            durationMillis: result.durationMillis,
            status: result.isError ? 'error' : 'success',
          };
        }),
      };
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
    streamEpoch: null,
    lastCursor: null,
    streamGap: false,
    suspended: false,
    pendingApproval: null,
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
