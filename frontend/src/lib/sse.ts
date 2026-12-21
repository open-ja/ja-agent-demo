import { fetchEventSource } from '@microsoft/fetch-event-source';
import type { AgentStreamEvent } from '../types';
import { ApiError, responseToApiError } from './api';

interface ConsumeOptions {
  runId: string;
  afterSequence: number;
  signal: AbortSignal;
  onSequence: (sequence: number) => void;
  onOpen: () => void;
  onEvent: (eventName: string, event: AgentStreamEvent) => boolean | void;
}

/**
 * Consume a finite or long-lived SSE response via @microsoft/fetch-event-source.
 * Returning false from onEvent marks a terminal event and aborts the linked request controller;
 * EOF and errors are returned/thrown to RunStreamManager, which owns the single backoff loop.
 */
export async function consumeRunEvents(options: ConsumeOptions): Promise<'terminal' | 'eof'> {
  const { runId, afterSequence, signal, onSequence, onOpen, onEvent } = options;
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

  // The library resolves its promise on input abort, so link the caller signal and terminal
  // stop signal through one controller while keeping the terminal outcome in a local flag.
  const requestController = new AbortController();
  const abortRequest = (): void => requestController.abort();
  signal.addEventListener('abort', abortRequest, { once: true });
  let terminal = false;

  try {
    await fetchEventSource(`/api/v1/runs/${encodeURIComponent(runId)}/events?afterSequence=${afterSequence}`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Last-Event-ID': String(afterSequence),
      },
      credentials: 'same-origin',
      signal: requestController.signal,
      openWhenHidden: true,
      async onopen(response) {
        if (!response.ok) throw await responseToApiError(response);
        const contentType = response.headers.get('content-type');
        if (!contentType?.toLowerCase().startsWith('text/event-stream')) {
          throw new ApiError(`事件流响应格式错误（Content-Type: ${contentType ?? 'unknown'}）`, response.status);
        }
        onOpen();
      },
      onmessage(ev) {
        if (terminal) return;
        let payload: AgentStreamEvent;
        try {
          const parsed = JSON.parse(ev.data) as unknown;
          payload = parsed && typeof parsed === 'object' ? parsed as AgentStreamEvent : { text: ev.data };
        } catch {
          payload = { text: ev.data };
        }
        const sequence = Number(payload.sequence ?? (ev.id || undefined));
        if (Number.isFinite(sequence)) onSequence(Math.max(afterSequence, sequence));
        const eventName = payload.type ?? (ev.event || 'message');
        if (onEvent(eventName, payload) === false) {
          terminal = true;
          requestController.abort();
        }
      },
      onclose() {
        // Normal EOF: resolve 'eof' so RunStreamManager reconnects with afterSequence backoff.
      },
      onerror(error) {
        // Re-throw to disable the library's internal retry timer; the manager is the only retry loop.
        throw error;
      },
    });
    if (signal.aborted && !terminal) throw new DOMException('Aborted', 'AbortError');
    return terminal ? 'terminal' : 'eof';
  } catch (error) {
    if (signal.aborted && !terminal) throw new DOMException('Aborted', 'AbortError');
    throw error;
  } finally {
    signal.removeEventListener('abort', abortRequest);
  }
}

/** Abortable backoff prevents a disconnected backend from creating a tight reconnect loop. */
export function waitForReconnect(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    const onAbort = (): void => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
