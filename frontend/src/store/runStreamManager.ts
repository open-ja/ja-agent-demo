import { sessionStorageGet, sessionStorageRemove, sessionStorageSet } from '../lib/utils.ts';
import { forgetRunStreamEpoch } from '../lib/streamEpochCache.ts';
import type { ConsumeOptions, RunStreamOutcome } from '../lib/sse.ts';
import type { AgentStreamEvent, ConnectionState } from '../types';
import { isRetryableError } from '../lib/errorCodes.ts';

/** Maximum number of terminal run IDs, cursors and epochs retained before LRU eviction (P2-10). */
const MAX_RETAINED_RUNS = 100;
/** Maximum consecutive 5xx/network reconnect attempts before giving up (P2-11). */
const MAX_RECONNECT_ATTEMPTS = 8;
/** Maximum consecutive stream.gap recovery attempts before surfacing transport exhaustion (P1 #2). */
const MAX_GAP_RECOVERY_ATTEMPTS = 4;

export interface TerminalRunInfo {
  sessionId: string;
  runId: string;
  abortRequested: boolean;
}

export interface GapRecoveryResult {
  action: 'reconnect' | 'park' | 'close';
  streamEpoch?: string | null;
  afterCursor?: string | null;
  afterSequence?: number;
}

export interface RunStreamCallbacks {
  onConnection: (sessionId: string, runId: string, state: ConnectionState) => void;
  onEvent: (sessionId: string, runId: string, eventName: string, event: AgentStreamEvent) => void;
  onTerminal: (info: TerminalRunInfo, eventName: string, event: AgentStreamEvent) => void;
  onDisconnect: (info: TerminalRunInfo, error: unknown, lastSequence: number) => void;
  onReconnected: (info: TerminalRunInfo, lastSequence: number) => void;
  onUnrecoverable: (info: TerminalRunInfo, error: unknown) => void;
  /** Invoked once when a run pauses awaiting approval; no reconnect loop is scheduled. */
  onSuspended?: (sessionId: string, runId: string) => void;
  /** Invoked once when a run pauses cooperatively via `run.paused`; no reconnect loop is scheduled. */
  onPaused?: (sessionId: string, runId: string) => void;
  /** Invoked once when a run parks in OUTCOME_UNKNOWN; no reconnect loop is scheduled. */
  onOutcomeUnknown?: (sessionId: string, runId: string, event?: AgentStreamEvent) => void;
  /** Invoked when the SSE stream epoch changes so the store refreshes authoritative snapshots. */
  onEpochChange?: (info: TerminalRunInfo, newEpoch: string) => void;
  /** Invoked when the server signals a replay gap requiring authoritative snapshot resync. */
  onGap?: (info: TerminalRunInfo, event: AgentStreamEvent) => void;
  /**
   * Awaited single-flight gap recovery owned by the stream manager (P1 #2).
   * Returns the recovered cursor and whether to reconnect, park, or close the stream.
   */
  onGapRecover?: (info: TerminalRunInfo, event: AgentStreamEvent) => Promise<GapRecoveryResult | void>;
}

export type ConsumeRunEventsFn = (options: ConsumeOptions) => Promise<RunStreamOutcome>;
export type WaitForReconnectFn = (delayMs: number, signal: AbortSignal) => Promise<boolean>;

export interface RunStreamDependencies {
  consumeRunEvents: ConsumeRunEventsFn;
  waitForReconnect: WaitForReconnectFn;
}

export interface EnsureStreamOptions {
  /** Known server epoch used to scope the replay cursor. */
  streamEpoch?: string | null;
  /** Permits restarting a run previously paused by run.suspended after suspension resume. */
  allowResume?: boolean;
  /** Explicit replay cursor that overrides stored cursor resolution. */
  afterSequence?: number;
  /** Explicit Ja 1.0.0 dual-cursor token (`journalCursor:epoch:liveSeq`). */
  afterCursor?: string | null;
}

interface StoredCursor {
  epoch: string | null;
  sequence: number;
  cursor?: string | null;
}

interface Connection extends TerminalRunInfo {
  controller: AbortController;
  lastSequence: number;
  lastCursor: string | null;
  streamEpoch: string | null;
  retry: number;
  gapRetry: number;
  lastGapCursor: string | null;
  terminal: boolean;
  suspended: boolean;
  suspendedNotified: boolean;
  disconnectNotified: boolean;
}

function cursorKey(runId: string): string {
  return `ja-studio-cursor:${runId}`;
}

/**
 * Network drops, transient 5xx and explicit retryable problems may reconnect; deterministic
 * 4xx stops immediately. B0400 (RUN_OUTCOME_UNKNOWN) is never reconnectable even as HTTP 409.
 * Respects backend `retryable` metadata where present.
 */
function isReconnectable(error: unknown): boolean {
  return isRetryableError(error);
}

/**
 * Owns SSE sockets and replay cursors independently from React rendering and session CRUD.
 *
 * `streamEpoch` scopes sequence deduplication: a new epoch resets the cursor, notifies the
 * store, and lets a resume after approval wait reconnect on the same `runId`.
 */
export class RunStreamManager {
  private readonly connections = new Map<string, Connection>();
  private readonly suspendedRuns = new Map<string, string>();
  /** Reserved strictly for confirmed business terminal runs (NEVER transport retry exhaustion). */
  private readonly terminalRuns = new Set<string>();
  private readonly terminalRunOrder: string[] = [];
  /** Runs whose SSE transport hit retry/gap exhaustion while the backend run may still be active. */
  private readonly exhaustedRuns = new Set<string>();
  private readonly cursors = new Map<string, StoredCursor>();
  private readonly cursorOrder: string[] = [];
  private readonly callbacks: RunStreamCallbacks;
  private readonly injectedDeps: Partial<RunStreamDependencies>;
  private dependenciesPromise: Promise<RunStreamDependencies> | null = null;

  constructor(callbacks: RunStreamCallbacks, dependencies: Partial<RunStreamDependencies> = {}) {
    this.callbacks = callbacks;
    this.injectedDeps = dependencies;
  }

  /**
   * Evicts the oldest terminal run ID when the bounded history exceeds MAX_RETAINED_RUNS (P2-10).
   * LRU-style: re-adding an existing ID moves it to the most-recent position.
   */
  private trackTerminalRun(runId: string): void {
    const existingIndex = this.terminalRunOrder.indexOf(runId);
    if (existingIndex >= 0) this.terminalRunOrder.splice(existingIndex, 1);
    this.terminalRunOrder.push(runId);
    this.terminalRuns.add(runId);
    while (this.terminalRunOrder.length > MAX_RETAINED_RUNS) {
      const evicted = this.terminalRunOrder.shift();
      if (evicted) this.terminalRuns.delete(evicted);
    }
  }

  /**
   * Bounds the in-memory cursor cache (P2-10). Eviction removes the persisted sessionStorage
   * cursor AND the cached stream epoch too, so abandoned runs leave no unbounded residue.
   */
  private trackCursor(runId: string): void {
    const existingIndex = this.cursorOrder.indexOf(runId);
    if (existingIndex >= 0) this.cursorOrder.splice(existingIndex, 1);
    this.cursorOrder.push(runId);
    while (this.cursorOrder.length > MAX_RETAINED_RUNS) {
      const evicted = this.cursorOrder.shift();
      if (evicted && evicted !== runId) this.clearCursor(evicted);
    }
  }

  ensure(sessionId: string, runId: string, options: EnsureStreamOptions = {}): void {
    // Forward streamEpoch through EVERY branch — including when an empty placeholder stream
    // already exists for this runId (P1-03). The accepted epoch must never be dropped.
    const requestedEpoch = typeof options.streamEpoch === 'string' && options.streamEpoch.trim()
      ? options.streamEpoch.trim()
      : null;
    if (this.connections.has(runId)) {
      const existing = this.connections.get(runId);
      if (existing && requestedEpoch && existing.streamEpoch !== requestedEpoch) {
        // P1-03: epoch mismatch on a LIVE connection — resetting bookkeeping is not enough,
        // the open request still carries the old afterSequence. Abort it and recreate the
        // subscription from sequence 0 so no events excluded by the server are lost.
        this.restartFromZero(sessionId, runId, requestedEpoch, existing);
      }
      return;
    }
    if (this.terminalRuns.has(runId)) return;
    if (this.exhaustedRuns.has(runId) && !options.allowResume) return;
    this.exhaustedRuns.delete(runId);
    if (this.suspendedRuns.has(runId)) {
      if (!options.allowResume) return;
      this.suspendedRuns.delete(runId);
    }
    for (const connection of this.connections.values()) {
      if (connection.sessionId === sessionId && connection.runId !== runId) {
        connection.terminal = true;
        connection.controller.abort();
        this.connections.delete(connection.runId);
      }
    }
    const cursor = this.resolveCursor(runId, options);
    const connection = this.startConnection(sessionId, runId, cursor.epoch, cursor.afterSequence, cursor.afterCursor);
    if (cursor.epochChanged && cursor.epoch) {
      this.callbacks.onEpochChange?.(this.info(connection), cursor.epoch);
    }
  }

  /**
   * Restarts SSE for the same run after an approval resumes it. A same-epoch resume continues
   * from the persisted cursor; a changed epoch resets `afterSequence` to 0 and refreshes state.
   */
  resume(sessionId: string, runId: string, streamEpoch?: string | null, afterCursor?: string | null): void {
    this.terminalRuns.delete(runId);
    this.exhaustedRuns.delete(runId);
    const idx = this.terminalRunOrder.indexOf(runId);
    if (idx >= 0) this.terminalRunOrder.splice(idx, 1);
    this.suspendedRuns.delete(runId);
    for (const connection of this.connections.values()) {
      if (connection.sessionId === sessionId && connection.runId !== runId) {
        connection.terminal = true;
        connection.controller.abort();
        this.connections.delete(connection.runId);
      }
    }
    const existing = this.connections.get(runId);
    if (existing && !existing.terminal && !existing.suspended) {
      const requested = typeof streamEpoch === 'string' && streamEpoch.trim() ? streamEpoch.trim() : null;
      if (requested && existing.streamEpoch !== requested) {
        // P1-03: same live-mismatch rule as ensure() — abort stale SSE, reconnect from zero.
        this.restartFromZero(sessionId, runId, requested, existing);
      }
      return;
    }
    if (existing) {
      existing.terminal = true;
      existing.controller.abort();
      this.connections.delete(runId);
    }
    const cursor = this.resolveCursor(runId, { streamEpoch, afterCursor });
    const connection = this.startConnection(sessionId, runId, cursor.epoch, cursor.afterSequence, cursor.afterCursor);
    if (cursor.epochChanged && cursor.epoch) {
      this.callbacks.onEpochChange?.(this.info(connection), cursor.epoch);
    }
  }

  /** Aborts and removes one connection when it still belongs to the requested session and run. */
  stopRun(sessionId: string, runId: string): void {
    const connection = this.connections.get(runId);
    if (!connection || connection.sessionId !== sessionId || connection.runId !== runId) return;
    connection.terminal = true;
    connection.controller.abort();
    this.connections.delete(runId);
  }

  markAbortRequested(runId: string): void {
    const connection = this.connections.get(runId);
    if (connection) connection.abortRequested = true;
  }

  /** Clears a speculative abort intent when the CANCEL command request fails (P2 #15). */
  clearAbortRequested(runId: string): void {
    const connection = this.connections.get(runId);
    if (connection) connection.abortRequested = false;
  }

  /** Reports whether a run's SSE transport is currently exhausted without being business-terminal. */
  isTransportExhausted(runId: string): boolean {
    return this.exhaustedRuns.has(runId);
  }

  /** Cleanly closes and marks one specific run terminal without touching sibling runs in the session. */
  closeRun(runId: string): void {
    this.suspendedRuns.delete(runId);
    this.exhaustedRuns.delete(runId);
    this.trackTerminalRun(runId);
    this.clearCursor(runId);
    const existing = this.connections.get(runId);
    if (existing) {
      existing.terminal = true;
      existing.controller.abort();
      this.connections.delete(runId);
    }
  }

  /** Parks a run without scheduling reconnects (used when authoritative snapshot reports OUTCOME_UNKNOWN or SUSPENDED). */
  parkRun(sessionId: string, runId: string): void {
    this.exhaustedRuns.delete(runId);
    this.suspendedRuns.set(runId, sessionId);
    const existing = this.connections.get(runId);
    if (existing) {
      existing.suspended = true;
      existing.suspendedNotified = true;
      existing.controller.abort();
      this.connections.delete(runId);
    }
  }

  abortSession(sessionId: string): void {
    for (const [suspendedRunId, suspendedSessionId] of this.suspendedRuns) {
      if (suspendedSessionId === sessionId) {
        this.suspendedRuns.delete(suspendedRunId);
        // Suspended runs hold no live connection; purge their persisted cursor/epoch too (P2-10).
        this.clearCursor(suspendedRunId);
      }
    }
    for (const connection of this.connections.values()) {
      if (connection.sessionId === sessionId) {
        connection.terminal = true;
        connection.controller.abort();
        this.connections.delete(connection.runId);
        // Clean up abandoned cursors and epochs for the deleted session (P2-10).
        this.clearCursor(connection.runId);
      }
    }
  }

  abortAll(): void {
    for (const connection of this.connections.values()) {
      connection.terminal = true;
      connection.controller.abort();
    }
    const runIds = new Set<string>([
      ...this.connections.keys(),
      ...this.suspendedRuns.keys(),
      ...this.cursors.keys(),
    ]);
    this.connections.clear();
    this.suspendedRuns.clear();
    this.terminalRuns.clear();
    this.exhaustedRuns.clear();
    this.terminalRunOrder.length = 0;
    this.cursors.clear();
    this.cursorOrder.length = 0;
    // P2-10: persisted cursors and cached epochs must not outlive the manager.
    for (const runId of runIds) {
      sessionStorageRemove(cursorKey(runId));
      sessionStorageRemove(`ja-studio-sequence:${runId}`);
      forgetRunStreamEpoch(runId);
    }
  }

  /**
   * Aborts a stale-epoch live request and recreates the subscription from sequence 0 under
   * the new epoch (P1-03). The old pump exits because its connection was replaced.
   */
  private restartFromZero(
    sessionId: string,
    runId: string,
    streamEpoch: string,
    existing: Connection,
  ): void {
    existing.terminal = true;
    existing.controller.abort();
    this.connections.delete(runId);
    this.writeCursor(runId, { epoch: streamEpoch, sequence: 0, cursor: null });
    const connection = this.startConnection(sessionId, runId, streamEpoch, 0, null);
    this.callbacks.onEpochChange?.(this.info(connection), streamEpoch);
  }

  private info(connection: Connection): TerminalRunInfo {
    return { sessionId: connection.sessionId, runId: connection.runId, abortRequested: connection.abortRequested };
  }

  /** Lazily loads the SSE module in browsers while tests inject deterministic fakes. */
  private getDependencies(): Promise<RunStreamDependencies> {
    const { consumeRunEvents, waitForReconnect } = this.injectedDeps;
    if (consumeRunEvents && waitForReconnect) {
      return Promise.resolve({ consumeRunEvents, waitForReconnect });
    }
    if (!this.dependenciesPromise) {
      this.dependenciesPromise = import('../lib/sse').then((module) => ({
        consumeRunEvents: consumeRunEvents ?? module.consumeRunEvents,
        waitForReconnect: waitForReconnect ?? module.waitForReconnect,
      }));
    }
    return this.dependenciesPromise;
  }

  private readCursor(runId: string): StoredCursor {
    const cached = this.cursors.get(runId);
    if (cached) return cached;
    const raw = sessionStorageGet(cursorKey(runId));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { epoch?: unknown; sequence?: unknown; cursor?: unknown };
        const sequence = typeof parsed.sequence === 'number' && Number.isFinite(parsed.sequence) && parsed.sequence > 0
          ? Math.floor(parsed.sequence)
          : 0;
        const epoch = typeof parsed.epoch === 'string' && parsed.epoch.trim() ? parsed.epoch.trim() : null;
        const dualCursor = typeof parsed.cursor === 'string' && parsed.cursor.trim() ? parsed.cursor.trim() : null;
        const cursor: StoredCursor = { epoch, sequence, cursor: dualCursor };
        this.cursors.set(runId, cursor);
        this.trackCursor(runId);
        return cursor;
      } catch {
        // Corrupt cursor storage falls back to an initial replay.
      }
    }
    return { epoch: null, sequence: 0, cursor: null };
  }

  private writeCursor(runId: string, cursor: StoredCursor): void {
    this.cursors.set(runId, cursor);
    this.trackCursor(runId);
    if (cursor.sequence > 0 || cursor.epoch || cursor.cursor) {
      sessionStorageSet(cursorKey(runId), JSON.stringify(cursor));
    } else {
      sessionStorageRemove(cursorKey(runId));
    }
  }

  private clearCursor(runId: string): void {
    this.cursors.delete(runId);
    const idx = this.cursorOrder.indexOf(runId);
    if (idx >= 0) this.cursorOrder.splice(idx, 1);
    sessionStorageRemove(cursorKey(runId));
    sessionStorageRemove(`ja-studio-sequence:${runId}`);
    // P2-10: invoke the shared epoch-cache cleanup on every cursor eviction/abort path.
    forgetRunStreamEpoch(runId);
  }

  /** Resolves the replay cursor, resetting it when a provided epoch differs from the stored one. */
  private resolveCursor(
    runId: string,
    options: EnsureStreamOptions,
  ): { epoch: string | null; afterSequence: number; afterCursor: string | null; epochChanged: boolean } {
    const cursor = this.readCursor(runId);
    const requested = typeof options.streamEpoch === 'string' && options.streamEpoch.trim()
      ? options.streamEpoch.trim()
      : null;
    const epoch = requested ?? cursor.epoch;
    const epochChanged = Boolean(requested && cursor.epoch && requested !== cursor.epoch);
    const explicitCursor = typeof options.afterCursor === 'string' && options.afterCursor.trim()
      ? options.afterCursor.trim()
      : null;
    if (options.afterSequence !== undefined && Number.isFinite(options.afterSequence)) {
      const afterSequence = Math.max(0, Math.floor(options.afterSequence));
      const afterCursor = epochChanged ? null : (explicitCursor ?? cursor.cursor ?? null);
      this.writeCursor(runId, { epoch, sequence: afterSequence, cursor: afterCursor });
      return { epoch, afterSequence, afterCursor, epochChanged };
    }
    const afterSequence = epochChanged ? 0 : cursor.sequence;
    const afterCursor = epochChanged ? null : (explicitCursor ?? cursor.cursor ?? null);
    if (epochChanged) {
      this.writeCursor(runId, { epoch, sequence: 0, cursor: null });
    } else if (explicitCursor && explicitCursor !== cursor.cursor) {
      this.writeCursor(runId, { epoch, sequence: afterSequence, cursor: explicitCursor });
    }
    return { epoch, afterSequence, afterCursor, epochChanged };
  }

  private startConnection(
    sessionId: string,
    runId: string,
    streamEpoch: string | null,
    afterSequence: number,
    afterCursor: string | null = null,
  ): Connection {
    const connection: Connection = {
      controller: new AbortController(),
      sessionId,
      runId,
      abortRequested: false,
      lastSequence: afterSequence,
      lastCursor: afterCursor,
      streamEpoch,
      retry: 0,
      gapRetry: 0,
      lastGapCursor: null,
      terminal: false,
      suspended: false,
      suspendedNotified: false,
      disconnectNotified: false,
    };
    this.connections.set(runId, connection);
    void this.pump(connection);
    return connection;
  }

  /** Releases the stream cleanly after run.suspended; no reconnect or backoff is scheduled. */
  private handleSuspended(connection: Connection): void {
    if (connection.terminal || connection.suspendedNotified) return;
    connection.suspendedNotified = true;
    connection.suspended = true;
    const { sessionId, runId } = connection;
    this.suspendedRuns.set(runId, sessionId);
    this.terminalRuns.delete(runId);
    if (this.connections.get(runId) === connection) this.connections.delete(runId);
    connection.controller.abort();
    this.callbacks.onConnection(sessionId, runId, 'closed');
    this.callbacks.onSuspended?.(sessionId, runId);
  }

  /** Releases the stream cleanly after live run.paused; no reconnect or backoff is scheduled. */
  private handlePaused(connection: Connection): void {
    if (connection.terminal || connection.suspendedNotified) return;
    connection.suspendedNotified = true;
    connection.suspended = true;
    const { sessionId, runId } = connection;
    this.suspendedRuns.set(runId, sessionId);
    this.terminalRuns.delete(runId);
    if (this.connections.get(runId) === connection) this.connections.delete(runId);
    connection.controller.abort();
    this.callbacks.onConnection(sessionId, runId, 'closed');
    this.callbacks.onPaused?.(sessionId, runId);
  }

  /** Releases the stream cleanly after OUTCOME_UNKNOWN; no reconnect or backoff is scheduled. */
  private handleOutcomeUnknown(connection: Connection, event?: AgentStreamEvent): void {
    if (connection.terminal || connection.suspendedNotified) return;
    connection.suspendedNotified = true;
    connection.suspended = true;
    const { sessionId, runId } = connection;
    this.suspendedRuns.set(runId, sessionId);
    this.terminalRuns.delete(runId);
    if (this.connections.get(runId) === connection) this.connections.delete(runId);
    connection.controller.abort();
    this.callbacks.onConnection(sessionId, runId, 'closed');
    this.callbacks.onOutcomeUnknown?.(sessionId, runId, event);
  }

  /** Retry backoff advances only when no event progresses, so flapping handshakes cannot reset it. */
  private async pump(connection: Connection): Promise<void> {
    const { controller, sessionId, runId } = connection;
    let outcomeUnknownEvent: AgentStreamEvent | undefined;
    let outcomeUnknownParked = false;
    let pausedParked = false;
    let lastGapEvent: AgentStreamEvent | undefined;
    try {
      const { consumeRunEvents } = await this.getDependencies();
      while (this.connections.get(runId) === connection && !connection.terminal && !connection.suspended) {
        // Cap persistent 5xx/network reconnects WITHOUT marking the business run terminal (P1 #3).
        if (connection.retry >= MAX_RECONNECT_ATTEMPTS) {
          this.exhaustedRuns.add(runId);
          if (this.connections.get(runId) === connection) this.connections.delete(runId);
          this.callbacks.onConnection(sessionId, runId, 'error');
          this.callbacks.onUnrecoverable(this.info(connection), new Error('连续重连失败，请检查网络或后端状态后手动重试'));
          break;
        }
        this.callbacks.onConnection(sessionId, runId, connection.retry > 0 ? 'reconnecting' : 'connecting');
        try {
          lastGapEvent = undefined;
          const result = await consumeRunEvents({
            sessionId,
            runId,
            afterSequence: connection.lastSequence,
            afterCursor: connection.lastCursor,
            streamEpoch: connection.streamEpoch,
            signal: controller.signal,
            onSequence: (sequence) => {
              const recovered = connection.disconnectNotified;
              connection.lastSequence = Math.max(connection.lastSequence, sequence);
              connection.retry = 0;
              connection.gapRetry = 0;
              connection.lastGapCursor = null;
              connection.disconnectNotified = false;
              this.writeCursor(runId, {
                epoch: connection.streamEpoch,
                sequence: connection.lastSequence,
                cursor: connection.lastCursor,
              });
              if (recovered) this.callbacks.onReconnected(this.info(connection), connection.lastSequence);
            },
            onCursor: (cursor) => {
              connection.lastCursor = cursor;
              this.writeCursor(runId, {
                epoch: connection.streamEpoch,
                sequence: connection.lastSequence,
                cursor,
              });
            },
            onOpen: () => this.callbacks.onConnection(sessionId, runId, 'connected'),
            onEvent: (eventName, event) => {
              this.callbacks.onEvent(sessionId, runId, eventName, event);
              if (
                eventName === 'run.completed'
                || eventName === 'run.failed'
                || eventName === 'run.cancelled'
              ) {
                connection.terminal = true;
                this.trackTerminalRun(runId);
                this.clearCursor(runId);
                this.callbacks.onTerminal(this.info(connection), eventName, event);
                return false;
              }
              if (eventName === 'run.outcome_unknown') {
                // Only authoritative run.outcome_unknown parks the stream; per-tool outcome_unknown
                // stays live as audit evidence while sibling tools finish executing.
                // Historical REPLAY wait milestones must not park the stream prematurely; EOF
                // callbacks fire only if the server ends the stream while still waiting.
                if (event.deliveryMode === 'REPLAY') return true;
                outcomeUnknownParked = true;
                outcomeUnknownEvent = event;
                connection.suspended = true;
                return true;
              }
              if (eventName === 'run.suspended') {
                if (event.deliveryMode === 'REPLAY') return true;
                connection.suspended = true;
                return true;
              }
              if (eventName === 'run.paused') {
                if (event.deliveryMode === 'REPLAY') return true;
                pausedParked = true;
                connection.suspended = true;
                return true;
              }
              return true;
            },
            onSuspended: () => {
              connection.suspended = true;
            },
            onPaused: () => {
              pausedParked = true;
              connection.suspended = true;
            },
            onOutcomeUnknown: (event) => {
              outcomeUnknownParked = true;
              outcomeUnknownEvent = event;
              connection.suspended = true;
            },
            onGap: (event) => {
              lastGapEvent = event;
              // Deduplicate: when onGapRecover owns recovery, skip firing overlapping onGap snapshot requests.
              if (!this.callbacks.onGapRecover) {
                this.callbacks.onGap?.(this.info(connection), event);
              }
            },
            onEpochChange: (newEpoch) => {
              connection.streamEpoch = newEpoch;
              connection.lastSequence = 0;
              connection.lastCursor = null;
              this.writeCursor(runId, { epoch: newEpoch, sequence: 0, cursor: null });
              this.callbacks.onEpochChange?.(this.info(connection), newEpoch);
            },
            onEpochDiscovered: (newEpoch, previousEpoch) => {
              // Persist (afterSequence, streamEpoch) together on FIRST discovery too (P1-03).
              // When previousEpoch was null, the cursor had no epoch scope — now it does.
              connection.streamEpoch = newEpoch;
              if (previousEpoch !== null && previousEpoch !== newEpoch) {
                connection.lastSequence = 0;
                connection.lastCursor = null;
                this.writeCursor(runId, { epoch: newEpoch, sequence: 0, cursor: null });
              } else {
                this.writeCursor(runId, {
                  epoch: newEpoch,
                  sequence: connection.lastSequence,
                  cursor: connection.lastCursor,
                });
              }
            },
          });
          if (result === 'epoch-reset') {
            // P1-03: the SSE layer aborted a stale-epoch request whose afterSequence excluded
            // events. Reconnect IMMEDIATELY from sequence 0 under the new epoch (cursor and
            // connection.streamEpoch were already reset by the onEpochChange/onEpochDiscovered
            // callbacks) — no backoff, so zero excluded events are lost.
            connection.retry = 0;
            connection.disconnectNotified = false;
            continue;
          }
          if (result === 'gap') {
            // Bounded awaited gap recovery owned by the stream manager (P1 #2).
            connection.gapRetry += 1;
            const gapEvent = lastGapEvent ?? { type: 'stream.gap' };
            let recovery: GapRecoveryResult | void = undefined;
            let recoveryFailed = false;
            if (this.callbacks.onGapRecover) {
              try {
                recovery = await this.callbacks.onGapRecover(this.info(connection), gapEvent);
              } catch {
                recoveryFailed = true;
              }
            }
            if (controller.signal.aborted || connection.terminal || connection.suspended || this.connections.get(runId) !== connection) {
              break;
            }
            const nextAction = recovery?.action ?? 'reconnect';
            if (nextAction === 'close') {
              this.closeRun(runId);
              break;
            }
            if (nextAction === 'park') {
              this.parkRun(sessionId, runId);
              this.callbacks.onConnection(sessionId, runId, 'closed');
              break;
            }
            const previousCursor = connection.lastCursor;
            if (recovery && recovery.streamEpoch !== undefined && recovery.streamEpoch !== null) {
              const trimmedEpoch = recovery.streamEpoch.trim();
              if (trimmedEpoch) connection.streamEpoch = trimmedEpoch;
            }
            if (recovery && recovery.afterCursor !== undefined) {
              connection.lastCursor = recovery.afterCursor;
            }
            if (recovery && typeof recovery.afterSequence === 'number' && Number.isFinite(recovery.afterSequence)) {
              connection.lastSequence = Math.max(0, Math.floor(recovery.afterSequence));
            }
            if (recovery && (recovery.afterCursor !== undefined || recovery.afterSequence !== undefined || recovery.streamEpoch !== undefined)) {
              this.writeCursor(runId, {
                epoch: connection.streamEpoch,
                sequence: connection.lastSequence,
                cursor: connection.lastCursor,
              });
            }
            const cursorDidNotAdvance = connection.lastCursor === previousCursor;
            if (connection.gapRetry > MAX_GAP_RECOVERY_ATTEMPTS || (recoveryFailed && connection.gapRetry >= MAX_GAP_RECOVERY_ATTEMPTS)) {
              this.exhaustedRuns.add(runId);
              if (this.connections.get(runId) === connection) this.connections.delete(runId);
              this.callbacks.onConnection(sessionId, runId, 'error');
              this.callbacks.onUnrecoverable(this.info(connection), new Error('事件回放缺口恢复次数已达上限，请手动同步状态'));
              break;
            }
            connection.lastGapCursor = connection.lastCursor;
            connection.retry = 0;
            connection.disconnectNotified = false;
            if (recoveryFailed || cursorDidNotAdvance || connection.gapRetry > 1) {
              const delay = Math.min(500 * 2 ** (connection.gapRetry - 1), 4000);
              const { waitForReconnect } = await this.getDependencies();
              if (!await waitForReconnect(delay, controller.signal)) break;
            }
            continue;
          }
          if (outcomeUnknownParked || result === 'outcome-unknown') {
            this.handleOutcomeUnknown(connection, outcomeUnknownEvent);
            break;
          }
          if (pausedParked || result === 'paused') {
            this.handlePaused(connection);
            break;
          }
          if (connection.suspended || result === 'suspended') {
            this.handleSuspended(connection);
            break;
          }
          if (connection.terminal || result === 'terminal') break;
          throw new Error('事件流已结束');
        } catch (error) {
          if (outcomeUnknownParked) {
            this.handleOutcomeUnknown(connection, outcomeUnknownEvent);
            break;
          }
          if (pausedParked) {
            this.handlePaused(connection);
            break;
          }
          if (connection.suspended) {
            this.handleSuspended(connection);
            break;
          }
          if (controller.signal.aborted || connection.terminal || this.connections.get(runId) !== connection) break;
          if (!isReconnectable(error)) {
            // Transport error must NOT poison terminalRuns — preserve cursor & active controls for manual recovery (P1 #3).
            this.exhaustedRuns.add(runId);
            if (this.connections.get(runId) === connection) this.connections.delete(runId);
            this.callbacks.onConnection(sessionId, runId, 'error');
            this.callbacks.onUnrecoverable(this.info(connection), error);
            break;
          }
          this.callbacks.onConnection(sessionId, runId, 'reconnecting');
          if (!connection.disconnectNotified) {
            connection.disconnectNotified = true;
            this.callbacks.onDisconnect(this.info(connection), error, connection.lastSequence);
          }
        }
        if (connection.terminal || connection.suspended || this.connections.get(runId) !== connection) break;
        connection.retry += 1;
        const delay = Math.min(1000 * 2 ** (connection.retry - 1), 8000);
        const { waitForReconnect } = await this.getDependencies();
        if (!await waitForReconnect(delay, controller.signal)) break;
      }
    } finally {
      if (this.connections.get(runId) === connection) {
        this.connections.delete(runId);
        if (!connection.terminal && !connection.suspended && !controller.signal.aborted) {
          this.callbacks.onConnection(sessionId, runId, 'error');
        }
      }
    }
  }
}
