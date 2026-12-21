import type { AgentStreamEvent, ChatMessage, ConnectionState, StreamState, ToolCall } from '../types';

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

/** Apply exactly one serializer event to the ephemeral stream projection. */
export function reduceStreamEvent(state: StreamState, eventName: string, event: AgentStreamEvent): StreamState {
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
    return upsertTool(state, {
      id: event.toolCallId,
      name: event.toolName ?? existing?.name ?? 'tool',
      status: event.isError ? 'error' : 'success',
      result: event.details ?? event.text,
      isError: event.isError,
      progress: undefined,
      durationMillis: event.durationMillis ?? (existing?.startedAt ? Date.now() - existing.startedAt : undefined),
    }, sequence);
  }

  if (eventName === 'context_compacted') {
    const created = messageFromEvent(runId, event, 'system', sequence);
    const compactionMessage: ChatMessage = {
      ...created,
      type: 'compaction',
      text: '',
      streaming: false,
      compaction: {
        summary: event.summary ?? '',
        firstKeptEntryId: event.firstKeptEntryId ?? '',
        tokensBefore: event.tokensBefore ?? 0,
        tokensAfter: event.tokensAfter ?? 0,
      },
    };
    return {
      ...state,
      messages: state.messages.some((message) => message.entryId === created.entryId)
        ? state.messages
        : [...state.messages, compactionMessage],
    };
  }

  if (eventName === 'run_completed' || eventName === 'run_failed') {
    return {
      ...state,
      connection: 'closed',
      terminal: true,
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

/** Merge authoritative history with ephemeral output and collapse standalone tool results into their cards. */
export function mergeMessages(persisted: ChatMessage[], drafts: ChatMessage[], streamed: ChatMessage[]): ChatMessage[] {
  const combined: ChatMessage[] = [];
  for (const message of [...persisted, ...drafts, ...streamed]) {
    const previous = combined.at(-1);
    if (message.pending && message.role === 'user' && previous && !previous.pending && previous.role === 'user' && previous.text === message.text) {
      continue;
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
  return { sessionId, runId, messages: [], currentMessageId: null, connection, error: null, terminal: false };
}
