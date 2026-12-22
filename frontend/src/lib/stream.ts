import type {
  AgentStreamEvent,
  ApprovalStatus,
  ChatMessage,
  ConnectionState,
  StreamState,
  ToolCall,
  ToolCallStatus,
} from '../types';
import {
  isApprovalResolutionForCurrentBatch,
  isStaleApprovalSnapshot,
  shouldApplyApprovalBatch,
} from './approvalBatchGuard.ts';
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

/** Translate an approval state into the tool-card lifecycle so HITL is visible on both projections. */
function approvalToToolStatus(status: ApprovalStatus): ToolCallStatus {
  switch (status) {
    case 'PENDING':
      return 'awaiting_approval';
    case 'APPROVED':
      return 'pending';
    case 'DENIED':
      return 'denied';
    case 'EXPIRED':
      return 'expired';
    case 'CANCELLED':
      return 'denied';
    default:
      return 'awaiting_approval';
  }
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

  if (eventName === 'run_started') {
    return { ...state, connection: 'connected', error: null };
  }

  if (eventName === 'message_start') {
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

  if (eventName === 'message_delta') {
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

  if (eventName === 'message_end') {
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

  if (eventName === 'tool_start' && event.toolCallId) {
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

  if (eventName === 'tool_update' && event.toolCallId) {
    const progress = event.text ?? (event.details === undefined ? undefined : JSON.stringify(event.details));
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? 'tool',
      status: 'running',
      progress,
    }, sequence);
  }

  if (eventName === 'tool_end' && event.toolCallId) {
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

  if (eventName === 'approval_requested') {
    const batch = event.batch;
    if (!batch || !Array.isArray(batch.approvals)) return state;
    // P1-06: monotonic (runId, batchId, batchVersion) guard BEFORE touching tools or batch —
    // a stale snapshot can never regress the stream projection.
    if (!shouldApplyApprovalBatch(state.pendingApproval, batch)) return state;
    const byToolCall = new Map(batch.approvals.map((item) => [item.toolCallId, item]));
    let next = updateToolCalls(state, (call) => {
      const item = byToolCall.get(call.id);
      if (!item) return null;
      const status = approvalToToolStatus(item.status);
      if (call.status === status && call.approvalId === item.approvalId && call.approvalStatus === item.status) return null;
      return {
        ...call,
        name: call.name && call.name !== 'tool' ? call.name : item.toolName,
        status,
        approvalId: item.approvalId,
        approvalStatus: item.status,
      };
    });
    // Reconnect snapshots can arrive after tool_call_end was missed, so ensure every tool card exists.
    for (const item of batch.approvals) {
      const exists = next.messages.some((message) => message.toolCalls?.some((call) => call.id === item.toolCallId));
      if (exists) continue;
      next = upsertTool(next, {
        id: item.toolCallId,
        name: item.toolName,
        status: approvalToToolStatus(item.status),
        approvalId: item.approvalId,
        approvalStatus: item.status,
      }, sequence);
    }
    return { ...next, pendingApproval: batch };
  }

  if (eventName === 'approval_resolved') {
    const approval = event.approval;
    const batchVersion = typeof event.batchVersion === 'number' ? event.batchVersion : undefined;
    const currentBatch = state.pendingApproval ?? null;
    // P1-06: reject a resolution for another batch or an approvalId outside this batch BEFORE
    // mutating batchVersion, approvals or tool calls.
    if (!isApprovalResolutionForCurrentBatch(currentBatch, event.batchId, approval)) return state;
    // P1-06/P1-07: reject stale resolutions BEFORE mutating tools or batchVersion, and never
    // let an equal-version snapshot clear a fail-safe OUTCOME_UNKNOWN lock.
    if (isStaleApprovalSnapshot(currentBatch, {
      runId: typeof event.runId === 'string' ? event.runId : undefined,
      batchId: event.batchId ?? approval?.batchId,
      batchVersion,
    })) return state;
    let pendingApproval = currentBatch;
    if (currentBatch) {
      // Membership was validated above, so a resolution updates its existing item in place;
      // it can never append a foreign approval while advancing the current batchVersion.
      const approvals = approval
        ? currentBatch.approvals.map((item) => item.approvalId === approval.approvalId ? { ...item, ...approval } : item)
        : currentBatch.approvals;
      pendingApproval = {
        ...currentBatch,
        batchVersion: batchVersion ?? currentBatch.batchVersion,
        approvals,
      };
    }
    const withBatch = pendingApproval !== currentBatch ? { ...state, pendingApproval } : state;
    return updateToolCalls(withBatch, (call) => {
      if (!approval || call.id !== approval.toolCallId) return null;
      const status = approvalToToolStatus(approval.status);
      if (call.status === status && call.approvalId === approval.approvalId && call.approvalStatus === approval.status) {
        return null;
      }
      return { ...call, status, approvalId: approval.approvalId, approvalStatus: approval.status };
    });
  }

  if (eventName === 'run_suspended') {
    // Non-terminal pause: preserve history and approval batch, close the current SSE segment.
    return { ...state, suspended: true, connection: 'closed' };
  }

  if (eventName === 'run_resumed') {
    const batch = state.pendingApproval ?? null;
    const batchStatusByToolCall = new Map((batch?.approvals ?? []).map((item) => [item.toolCallId, item.status]));
    const blocked = (status: ApprovalStatus | undefined): boolean =>
      status === 'DENIED' || status === 'EXPIRED' || status === 'CANCELLED';
    const withRunningTools = updateToolCalls(state, (call) => {
      if (!batch && call.status !== 'awaiting_approval' && call.status !== 'pending') return null;
      if (blocked(call.approvalStatus) || blocked(batchStatusByToolCall.get(call.id))) return null;
      const inBatch = batchStatusByToolCall.has(call.id) || Boolean(call.approvalId);
      const shouldRun = call.status === 'awaiting_approval'
        || (inBatch && (call.status === 'pending' || call.approvalStatus === 'APPROVED'));
      if (!shouldRun) return null;
      return { ...call, status: 'running', startedAt: call.startedAt ?? Date.now() };
    });
    return {
      ...withRunningTools,
      suspended: false,
      pendingApproval: null,
      connection: 'connected',
      error: null,
    };
  }

  if (eventName === 'output_correction_requested') {
    const rawAttempt = Number(event.attempt);
    const attempt = Number.isFinite(rawAttempt) ? rawAttempt : 1;
    return {
      ...state,
      correctionStatus: `正在校验并重新生成结构化结果（第 ${attempt} 次）`,
    };
  }

  if (eventName === 'model_call_started' || eventName === 'model_call_ended' || eventName === 'sub_run_ended') {
    // Telemetry sub-run/model lifecycle events are rendered by dedicated panels, never as chat messages.
    return state;
  }

  if (eventName === 'context_usage_updated') {
    const contextUsage = mergeContextUsagePayload(event, state.contextUsage);
    return { ...state, contextUsage };
  }

  if (eventName === 'context_compaction_started') {
    return {
      ...state,
      isCompacting: true,
      compactingTrigger: typeof event.trigger === 'string' ? event.trigger : 'auto',
      compactingTokensBefore: typeof event.tokensBefore === 'number' ? event.tokensBefore : null,
    };
  }

  if (eventName === 'context_compaction_failed') {
    return {
      ...state,
      isCompacting: false,
      compactingTrigger: null,
      compactingTokensBefore: null,
    };
  }

  if (eventName === 'context_compacted') {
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

  if (eventName === 'run_completed' || eventName === 'run_failed') {
    return {
      ...state,
      connection: 'closed',
      terminal: true,
      suspended: false,
      pendingApproval: null,
      correctionStatus: null,
      isCompacting: false,
      compactingTrigger: null,
      compactingTokensBefore: null,
      structuredOutput: event.structuredOutput ?? state.structuredOutput ?? null,
      error: eventName === 'run_failed' ? event.error ?? event.errorMessage ?? '运行失败' : state.error,
      messages: state.messages.map((message) => ({
        ...message,
        text: eventName === 'run_completed' && message.entryId === state.currentMessageId && event.text ? event.text : message.text,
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
    suspended: false,
    pendingApproval: null,
    correctionStatus: null,
    structuredOutput: null,
    contextUsage: null,
    isCompacting: false,
    compactingTrigger: null,
    compactingTokensBefore: null,
  };
}
