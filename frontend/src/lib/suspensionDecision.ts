/* SPDX-License-Identifier: Apache-2.0 */
import type { ApprovalDecision, SuspensionBatch } from '../types.ts';
import { createOperationKey } from './utils.ts';

/**
 * Payload-bound operation key helpers for suspension item decisions.
 *
 * Ensures each `operationKey` represents one immutable decision payload `(batchId, itemId,
 * decision, reason, values)`. Retrying the exact same payload reuses the key for idempotency;
 * editing any field generates a fresh key so the backend never confuses an edited submission
 * with a duplicate retry.
 *
 * @author kongweiguang
 */

export interface SuspensionDecisionPayload {
  batchId: string;
  itemId: string;
  decision?: ApprovalDecision;
  reason?: string;
  values?: Record<string, unknown>;
  externalContent?: string;
  externalIsError?: boolean;
  externalDetails?: Record<string, unknown>;
}

/** Deterministic canonical JSON serialization with sorted object keys. */
function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalize(entryValue)}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/** Produces a stable fingerprint bound to the immutable suspension decision payload. */
export function buildSuspensionDecisionFingerprint(payload: SuspensionDecisionPayload): string {
  return canonicalize({
    batchId: payload.batchId,
    itemId: payload.itemId,
    decision: payload.decision ?? null,
    reason: typeof payload.reason === 'string' ? payload.reason.trim() : null,
    values: payload.values ?? null,
    externalContent: payload.externalContent ?? null,
    externalIsError: payload.externalIsError ?? null,
    externalDetails: payload.externalDetails ?? null,
  });
}

/**
 * Tracks one operation key per `(sessionId, runId, batchId, itemId)` bound to the exact
 * decision payload fingerprint. Changing any field automatically issues a new key.
 */
export class DecisionOperationKeyCache {
  private readonly entries = new Map<string, { fingerprint: string; operationKey: string }>();

  private slotKey(sessionId: string, runId: string, batchId: string, itemId: string): string {
    return `${sessionId}:${runId}:${batchId}:${itemId}`;
  }

  /** Returns the existing key for an identical payload, or generates & caches a new key. */
  resolve(
    sessionId: string,
    runId: string,
    payload: SuspensionDecisionPayload,
    explicitOperationKey?: string,
  ): string {
    const key = this.slotKey(sessionId, runId, payload.batchId, payload.itemId);
    const fingerprint = buildSuspensionDecisionFingerprint(payload);
    const existing = this.entries.get(key);
    if (existing && existing.fingerprint === fingerprint) {
      return existing.operationKey;
    }
    // Payload changed (or first submission): never reuse an old operationKey tied to a different payload.
    const nextKey = existing
      ? createOperationKey()
      : (explicitOperationKey?.trim() || createOperationKey());
    this.entries.set(key, { fingerprint, operationKey: nextKey });
    return nextKey;
  }

  /** Clears cached key once the decision is confirmed settled (accepted, conflict, or expired). */
  clear(sessionId: string, runId: string, batchId: string, itemId: string): void {
    this.entries.delete(this.slotKey(sessionId, runId, batchId, itemId));
  }

  /** Clears all cached keys for a deleted session. */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}

/**
 * Picks the freshest authoritative `expectedRevision` for a serialized batch submission.
 * When a preceding decision in the same batch has already bumped the revision, advances
 * `expectedRevision` inside the lock so queued decisions do not collide on a stale revision.
 */
export function resolveEffectiveBatchRevision(
  requestedRevision: number,
  currentBatch: SuspensionBatch | null | undefined,
  batchId: string,
): number {
  if (!currentBatch || currentBatch.batchId !== batchId) return requestedRevision;
  if (typeof currentBatch.revision !== 'number' || !Number.isFinite(currentBatch.revision)) {
    return requestedRevision;
  }
  return Math.max(requestedRevision, currentBatch.revision);
}
