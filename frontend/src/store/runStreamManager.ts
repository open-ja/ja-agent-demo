import { ApiError } from '../lib/api';
import { consumeRunEvents, waitForReconnect } from '../lib/sse';
import { sessionStorageGet, sessionStorageRemove, sessionStorageSet } from '../lib/utils';
import type { AgentStreamEvent, ConnectionState } from '../types';

export interface TerminalRunInfo {
  sessionId: string;
  runId: string;
  abortRequested: boolean;
}

interface RunStreamCallbacks {
  onConnection: (sessionId: string, runId: string, state: ConnectionState) => void;
  onEvent: (sessionId: string, runId: string, eventName: string, event: AgentStreamEvent) => void;
  onTerminal: (info: TerminalRunInfo, eventName: string, event: AgentStreamEvent) => void;
  onDisconnect: (info: TerminalRunInfo, error: unknown, lastSequence: number) => void;
  onReconnected: (info: TerminalRunInfo, lastSequence: number) => void;
  onUnrecoverable: (info: TerminalRunInfo, error: unknown) => void;
}

interface Connection extends TerminalRunInfo {
  controller: AbortController;
  lastSequence: number;
  retry: number;
  terminal: boolean;
  disconnectNotified: boolean;
}

function sequenceKey(runId: string): string {
  return `ja-studio-sequence:${runId}`;
}

/** Network drops, transient 5xx and explicit retryable problems may reconnect; 4xx stops immediately. */
function isReconnectable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status === 0 || error.status >= 500) return true;
  return error.retryable === true;
}

/** Own SSE sockets and replay cursors independently from React rendering and session CRUD. */
export class RunStreamManager {
  private readonly connections = new Map<string, Connection>();

  constructor(private readonly callbacks: RunStreamCallbacks) {}

  ensure(sessionId: string, runId: string): void {
    if (this.connections.has(runId)) return;
    for (const connection of this.connections.values()) {
      if (connection.sessionId === sessionId && connection.runId !== runId) {
        connection.terminal = true;
        connection.controller.abort();
        this.connections.delete(connection.runId);
      }
    }
    const stored = Number(sessionStorageGet(sequenceKey(runId)) ?? 0);
    const connection: Connection = {
      controller: new AbortController(),
      sessionId,
      runId,
      abortRequested: false,
      lastSequence: Number.isFinite(stored) && stored > 0 ? stored : 0,
      retry: 0,
      terminal: false,
      disconnectNotified: false,
    };
    this.connections.set(runId, connection);
    void this.pump(connection);
  }

  markAbortRequested(runId: string): void {
    const connection = this.connections.get(runId);
    if (connection) connection.abortRequested = true;
  }

  abortSession(sessionId: string): void {
    for (const connection of this.connections.values()) {
      if (connection.sessionId === sessionId) {
        connection.terminal = true;
        connection.controller.abort();
        this.connections.delete(connection.runId);
      }
    }
  }

  abortAll(): void {
    for (const connection of this.connections.values()) {
      connection.terminal = true;
      connection.controller.abort();
    }
    this.connections.clear();
  }

  private info(connection: Connection): TerminalRunInfo {
    return { sessionId: connection.sessionId, runId: connection.runId, abortRequested: connection.abortRequested };
  }

  /** Retry backoff advances only when no event progresses, so flapping handshakes cannot reset it. */
  private async pump(connection: Connection): Promise<void> {
    const { controller, sessionId, runId } = connection;
    while (this.connections.get(runId) === connection && !connection.terminal) {
      this.callbacks.onConnection(sessionId, runId, connection.retry > 0 ? 'reconnecting' : 'connecting');
      try {
        const result = await consumeRunEvents({
          runId,
          afterSequence: connection.lastSequence,
          signal: controller.signal,
          onSequence: (sequence) => {
            const recovered = connection.disconnectNotified;
            connection.lastSequence = Math.max(connection.lastSequence, sequence);
            connection.retry = 0;
            connection.disconnectNotified = false;
            sessionStorageSet(sequenceKey(runId), String(connection.lastSequence));
            if (recovered) this.callbacks.onReconnected(this.info(connection), connection.lastSequence);
          },
          onOpen: () => this.callbacks.onConnection(sessionId, runId, 'connected'),
          onEvent: (eventName, event) => {
            this.callbacks.onEvent(sessionId, runId, eventName, event);
            if (eventName === 'run_completed' || eventName === 'run_failed') {
              connection.terminal = true;
              sessionStorageRemove(sequenceKey(runId));
              this.callbacks.onTerminal(this.info(connection), eventName, event);
              return false;
            }
            return true;
          },
        });
        if (result === 'terminal' || connection.terminal) break;
        throw new ApiError('事件流已结束', 0);
      } catch (error) {
        if (controller.signal.aborted || connection.terminal || this.connections.get(runId) !== connection) break;
        if (!isReconnectable(error)) {
          connection.terminal = true;
          sessionStorageRemove(sequenceKey(runId));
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
      connection.retry += 1;
      const delay = Math.min(1000 * 2 ** (connection.retry - 1), 8000);
      if (!await waitForReconnect(delay, controller.signal)) break;
    }
    if (this.connections.get(runId) === connection) {
      this.connections.delete(runId);
      if (!connection.terminal && !controller.signal.aborted) {
        this.callbacks.onConnection(sessionId, runId, 'error');
      }
    }
  }
}
