import { fetchEventSource } from '@microsoft/fetch-event-source';
import type { AgentStreamEvent } from '../types';
import { ApiError, responseToApiError } from './api.ts';
import { isRetryableError } from './errorCodes.ts';
import { compareDualCursor, isStreamGapEvent, normalizeDualCursor, parseDualCursor, resolveLastEventId } from './dualCursor.ts';
import { decodeWireEvent } from './wireDecoder.ts';
import {
  forgetRunStreamEpoch,
  getRunStreamEpoch,
  rememberRunStreamEpoch,
} from './streamEpochCache.ts';

export { forgetRunStreamEpoch } from './streamEpochCache.ts';

export type RunStreamOutcome = 'terminal' | 'eof' | 'suspended' | 'paused' | 'outcome-unknown' | 'epoch-reset' | 'gap';

export interface ConsumeOptions {
  /** Session ID for the canonical Ja 1.0.0 `/sessions/{sid}/runs/{rid}/events` stream URL. */
  sessionId: string;
  runId: string;
  afterSequence: number;
  /** Canonical dual-cursor token (`journalCursor:epoch:liveSeq`) for Last-Event-ID replay. */
  afterCursor?: string | null;
  /** Last known stream epoch; a changed epoch resets replay cursors and triggers a store refresh. */
  streamEpoch?: string | null;
  signal: AbortSignal;
  onSequence: (sequence: number) => void;
  /** Persists the latest canonical dual cursor alongside sequence/epoch. */
  onCursor?: (cursor: string) => void;
  onOpen: () => void;
  onEvent: (eventName: string, event: AgentStreamEvent) => boolean | void;
  /** Delivered after a `run.suspended` / `suspension.opened` frame. */
  onSuspended?: (event: AgentStreamEvent) => void;
  /** Delivered after a live `run.paused` frame (or unresolved replayed pause at EOF). */
  onPaused?: (event: AgentStreamEvent) => void;
  /** Delivered after an authoritative `run.outcome_unknown` frame (or unresolved replayed wait at EOF) so the manager parks without reconnecting. */
  onOutcomeUnknown?: (event: AgentStreamEvent) => void;
  /** Delivered when the server signals a dropped replay window requiring full snapshot resync. */
  onGap?: (event: AgentStreamEvent) => void;
  /** Invoked when a reconnect observes a server epoch different from the previously seen one. */
  onEpochChange?: (newEpoch: string) => void;
  /**
   * Invoked on FIRST epoch discovery — including when the header reveals an epoch and the
   * previously known epoch was null. The manager persists (afterSequence, streamEpoch) together.
   */
  onEpochDiscovered?: (newEpoch: string, previousEpoch: string | null) => void;
}

/** Builds a stable correlation key shared by `tool.outcome_unknown` and `tool.outcome_resolved`. */
function unknownWaitKey(event: AgentStreamEvent): string | null {
  if (typeof event.toolCallId === 'string' && event.toolCallId.trim()) return event.toolCallId.trim();
  if (typeof event.batchId === 'string' && event.batchId.trim() && event.callIndex !== undefined) {
    return `${event.batchId.trim()}:${event.callIndex}`;
  }
  return null;
}

/**
 * Consume a finite or long-lived SSE response via @microsoft/fetch-event-source.
 * Returning false from onEvent marks a terminal event. Live `run.suspended` and authoritative
 * `run.outcome_unknown` frames end the current connection cleanly (non-terminal pause);
 * `tool.outcome_unknown` stays open as per-intent audit evidence on both LIVE and REPLAY streams
 * so sibling tools can finish (and clean EOF without `run.outcome_unknown` reconnects as `'eof'`).
 * Replayed wait milestones (`deliveryMode === 'REPLAY'`) keep reading so historical waits that
 * have since progressed continue through `run.resumed` / `tool.outcome_resolved` to completion;
 * they park only if the server closes the stream at EOF with that wait still unresolved.
 */
export async function consumeRunEvents(options: ConsumeOptions): Promise<RunStreamOutcome> {
  const {
    sessionId,
    runId,
    afterSequence,
    afterCursor,
    signal,
    onSequence,
    onCursor,
    onOpen,
    onEvent,
    onSuspended,
    onPaused,
    onOutcomeUnknown,
    onGap,
    onEpochChange,
    onEpochDiscovered,
  } = options;
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

  // The library resolves its promise on input abort, so link the caller signal and terminal
  // stop signal through one controller while keeping the terminal outcome in a local flag.
  const requestController = new AbortController();
  const abortRequest = (): void => requestController.abort();
  signal.addEventListener('abort', abortRequest, { once: true });
  let terminal = false;
  let suspended = false;
  let paused = false;
  let outcomeUnknown = false;
  let gapDetected = false;
  /** Tracks unresolved wait milestones received during REPLAY so EOF parks only when still waiting. */
  let lastReplayedWait: { kind: 'suspended' | 'paused' | 'outcome-unknown'; payload: AgentStreamEvent } | null = null;
  const replayedUnknownKeys = new Set<string>();
  /** Set when a stale-epoch request must be aborted so the manager reconnects from zero (P1-03). */
  let epochReset = false;
  const requestedEpoch = typeof options.streamEpoch === 'string' && options.streamEpoch ? options.streamEpoch : null;
  const cursorEpoch = parseDualCursor(afterCursor)?.epoch ?? null;
  let streamEpoch: string | null = requestedEpoch ?? cursorEpoch ?? getRunStreamEpoch(runId);
  if (requestedEpoch) rememberRunStreamEpoch(runId, requestedEpoch);
  else if (cursorEpoch) rememberRunStreamEpoch(runId, cursorEpoch);
  let highWaterSequence: number | null = afterSequence > 0 ? afterSequence : null;
  let highWaterCursor: string | null = typeof afterCursor === 'string' && afterCursor.trim() ? afterCursor.trim() : null;
  const lastEventId = resolveLastEventId(highWaterCursor, streamEpoch, afterSequence);
  if (!sessionId || !sessionId.trim()) {
    throw new ApiError('缺少 sessionId，无法建立事件流订阅', 400);
  }
  const streamUrl = `/api/v1/sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events${
    highWaterCursor
      ? `?afterCursor=${encodeURIComponent(highWaterCursor)}`
      : afterSequence > 0
        ? `?afterCursor=${encodeURIComponent(lastEventId)}`
        : ''
  }`;

  /** Adopts a newly discovered epoch, resetting the high-water mark and notifying the manager. */
  const adoptEpoch = (incomingEpoch: string, source: 'header' | 'payload'): void => {
    const previousEpoch = streamEpoch;
    if (previousEpoch === incomingEpoch) return;
    const isFirstDiscovery = previousEpoch === null;
    const isMismatch = previousEpoch !== null && previousEpoch !== incomingEpoch;
    streamEpoch = incomingEpoch;
    rememberRunStreamEpoch(runId, incomingEpoch);
    if (isMismatch) {
      // A restarted server replays from a fresh sequence space; reset local high-water first.
      highWaterSequence = null;
      highWaterCursor = null;
      onEpochChange?.(incomingEpoch);
      if (afterSequence > 0 || Boolean(typeof afterCursor === 'string' && afterCursor.trim())) {
        // P1-03: this request was opened with the OLD epoch's afterSequence, so the server has
        // already excluded every event <= afterSequence from THIS response. Resetting local
        // bookkeeping cannot recover them — abort the stale request immediately so the manager
        // recreates the subscription from sequence 0 under the new epoch.
        epochReset = true;
        requestController.abort();
      }
    }
    // Notify on FIRST discovery too (previous was null) so the manager persists the epoch
    // alongside the cursor — otherwise a later reconnect could reuse a stale afterSequence.
    if (isFirstDiscovery || isMismatch) {
      onEpochDiscovered?.(incomingEpoch, previousEpoch);
    }
    void source;
  };

  try {
    await fetchEventSource(streamUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Last-Event-ID': lastEventId,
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
        // Inspect the authoritative epoch header BEFORE any payload arrives. If it differs from
        // the stored cursor's epoch, the manager resets afterSequence to 0 and reconnects cleanly.
        const headerEpoch = response.headers.get('X-Ja-Stream-Epoch');
        if (headerEpoch && headerEpoch.trim()) {
          adoptEpoch(headerEpoch.trim(), 'header');
        }
        onOpen();
      },
      onmessage(ev) {
        if (terminal || suspended || paused || outcomeUnknown || gapDetected) return;
        let rawParsed: unknown;
        try {
          rawParsed = JSON.parse(ev.data) as unknown;
        } catch {
          rawParsed = ev.data;
        }
        const decoded = decodeWireEvent(rawParsed, ev.event || undefined, ev.id || undefined);
        const payload = decoded.event;
        const eventName = decoded.eventName;
        const payloadEpoch = typeof payload.streamEpoch === 'string' && payload.streamEpoch.trim()
          ? payload.streamEpoch.trim()
          : null;
        const rawCursor = normalizeDualCursor(payload.cursor, payloadEpoch ?? streamEpoch)
          ?? (typeof ev.id === 'string' && ev.id.includes(':') ? ev.id.trim() : null);
        const parsedCursor = parseDualCursor(rawCursor);

        const incomingEpoch = payloadEpoch ?? parsedCursor?.epoch ?? null;
        if (incomingEpoch) {
          adoptEpoch(incomingEpoch, 'payload');
          // P1-03: a payload-triggered mismatch aborted this stale request and zeroed the
          // manager's cursor. Stop BEFORE sequence/event handling so this same frame cannot
          // call onSequence and overwrite that zero before the from-zero reconnection.
          if (epochReset) return;
        }
        if (isStreamGapEvent(eventName)) {
          gapDetected = true;
          onGap?.(payload);
          onEvent(eventName, payload);
          requestController.abort();
          return;
        }
        if (rawCursor && parsedCursor) {
          const cmp = compareDualCursor(highWaterCursor, rawCursor);
          if (cmp === 'duplicate') return;
          highWaterCursor = parsedCursor.raw;
          payload.cursor = parsedCursor.raw;
          onCursor?.(parsedCursor.raw);
          const derivedSeq = Number(payload.sequence ?? parsedCursor.liveSeq);
          if (Number.isFinite(derivedSeq)) {
            highWaterSequence = highWaterSequence === null ? derivedSeq : Math.max(highWaterSequence, derivedSeq);
            onSequence(derivedSeq);
          }
        } else {
          const sequence = Number(payload.sequence ?? (ev.id || undefined));
          if (Number.isFinite(sequence)) {
            if (highWaterSequence !== null && sequence <= highWaterSequence) return;
            highWaterSequence = sequence;
            onSequence(sequence);
          }
        }
        if (onEvent(eventName, payload) === false) {
          terminal = true;
          requestController.abort();
          return;
        }
        const normalizedLower = eventName.trim().toLowerCase();
        if (
          normalizedLower === 'run.completed'
          || normalizedLower === 'run.failed'
          || normalizedLower === 'run.cancelled'
        ) {
          // Canonical terminal events always end both REPLAY and LIVE streams cleanly.
          lastReplayedWait = null;
          replayedUnknownKeys.clear();
          terminal = true;
          requestController.abort();
          return;
        }
        const isReplay = payload.deliveryMode === 'REPLAY';
        if (normalizedLower === 'tool.outcome_unknown') {
          if (isReplay) {
            // Historical REPLAY per-intent evidence: record the key supplementally only;
            // do not set lastReplayedWait so clean EOF without authoritative run.outcome_unknown
            // reconnects ('eof') while sibling tools continue running (P1-04).
            const key = unknownWaitKey(payload);
            if (key) replayedUnknownKeys.add(key);
          }
          // On both REPLAY and LIVE streams, tool.outcome_unknown is per-intent audit evidence only;
          // wait for authoritative run.outcome_unknown so slow sibling tools can finish executing.
          return;
        }
        if (normalizedLower === 'run.outcome_unknown') {
          if (isReplay) {
            // Historical REPLAY wait milestone: track every authoritative unknown toolCallId so a
            // partial tool.outcome_resolved never clears the wait while siblings stay unresolved.
            if (Array.isArray(payload.toolCallIds)) {
              for (const rawId of payload.toolCallIds) {
                if (typeof rawId === 'string' && rawId.trim()) {
                  replayedUnknownKeys.add(rawId.trim());
                }
              }
            }
            lastReplayedWait = { kind: 'outcome-unknown', payload };
            return;
          }
          // Live authoritative parked wait for manual ledger reconciliation; never reconnect-loop on an unknown side effect.
          outcomeUnknown = true;
          onOutcomeUnknown?.(payload);
          requestController.abort();
          return;
        }
        if (normalizedLower === 'run.suspended') {
          if (isReplay) {
            // Historical REPLAY pause: keep reading until resumed/terminal or authoritative server EOF.
            lastReplayedWait = { kind: 'suspended', payload };
            return;
          }
          // Live durable pause; reconnecting now would only hammer an idle stream.
          suspended = true;
          onSuspended?.(payload);
          requestController.abort();
          return;
        }
        if (normalizedLower === 'run.paused') {
          if (isReplay) {
            // Historical REPLAY pause: keep reading until resumed/terminal or authoritative server EOF.
            lastReplayedWait = { kind: 'paused', payload };
            return;
          }
          // Live cooperative pause; backend closes SSE cleanly on run.paused so park without reconnecting.
          paused = true;
          onPaused?.(payload);
          requestController.abort();
          return;
        }
        if (normalizedLower === 'tool.outcome_resolved') {
          const key = unknownWaitKey(payload);
          if (key) replayedUnknownKeys.delete(key);
          else replayedUnknownKeys.clear();
          if (lastReplayedWait?.kind === 'outcome-unknown' && replayedUnknownKeys.size === 0) {
            lastReplayedWait = null;
          }
          return;
        }
        if (normalizedLower === 'run.resumed' || normalizedLower === 'suspension.resolved') {
          // Authoritative resume/resolution clears both suspended and outcome-unknown replay waits.
          lastReplayedWait = null;
          replayedUnknownKeys.clear();
          return;
        }
        if (
          normalizedLower === 'run.started'
          || normalizedLower === 'turn.started'
          || normalizedLower === 'message.start'
          || normalizedLower === 'message.delta'
          || normalizedLower === 'tool.start'
          || normalizedLower === 'tool.started'
          || normalizedLower === 'tool.execution_start'
          || normalizedLower === 'tool.end'
          || normalizedLower === 'tool.completed'
          || normalizedLower === 'tool.execution_end'
          || normalizedLower === 'tool.failed'
        ) {
          // Sibling tool activity or mid-batch progress must never clear an unresolved outcome-unknown wait.
          if (lastReplayedWait?.kind === 'outcome-unknown') return;
          lastReplayedWait = null;
          replayedUnknownKeys.clear();
        }
      },
      onclose() {
        // Normal EOF: resolve 'eof' so RunStreamManager reconnects with dual-cursor backoff.
      },
      onerror(error) {
        // Re-throw to disable the library's internal retry timer; the manager is the only retry loop.
        throw error;
      },
    });
    // P1-03: stale-epoch request was aborted mid-flight; the manager reconnects from zero.
    if (epochReset) return 'epoch-reset';
    if (gapDetected) return 'gap';
    if (signal.aborted && !terminal && !suspended && !paused && !outcomeUnknown) throw new DOMException('Aborted', 'AbortError');
    if (outcomeUnknown) return 'outcome-unknown';
    if (paused) return 'paused';
    if (suspended) return 'suspended';
    if (terminal) {
      forgetRunStreamEpoch(runId);
      return 'terminal';
    }
    const pendingWait = lastReplayedWait as {
      kind: 'suspended' | 'paused' | 'outcome-unknown';
      payload: AgentStreamEvent;
    } | null;
    if (pendingWait) {
      // Server closed at EOF while a replayed wait milestone remained unresolved.
      if (pendingWait.kind === 'outcome-unknown') {
        onOutcomeUnknown?.(pendingWait.payload);
        return 'outcome-unknown';
      }
      if (pendingWait.kind === 'paused') {
        onPaused?.(pendingWait.payload);
        return 'paused';
      }
      onSuspended?.(pendingWait.payload);
      return 'suspended';
    }
    return 'eof';
  } catch (error) {
    if (epochReset) return 'epoch-reset';
    if (gapDetected) return 'gap';
    if (signal.aborted && !terminal && !suspended && !paused && !outcomeUnknown) throw new DOMException('Aborted', 'AbortError');
    if (outcomeUnknown) return 'outcome-unknown';
    if (paused) return 'paused';
    if (suspended) return 'suspended';
    if (terminal) {
      forgetRunStreamEpoch(runId);
      return 'terminal';
    }
    // Non-retryable client errors end the run subscription; drop epoch state with it.
    // B0400 (RUN_OUTCOME_UNKNOWN) and C0409 (RUN_ADMISSION_OUTCOME_UNKNOWN) are never retryable.
    if (error instanceof ApiError && !isRetryableError(error)) forgetRunStreamEpoch(runId);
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
