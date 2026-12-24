/* SPDX-License-Identifier: Apache-2.0 */
import { ApiError } from './api.ts';
import { parseDualCursor } from './dualCursor.ts';
import { isAdmissionOutcomeUnknownError } from './errorCodes.ts';
import type { RunAccepted, RunCommandResponse, RunCommandType } from '../types.ts';

const VALID_RUN_STATES = new Set([
  'ACCEPTED',
  'RUNNING',
  'SUSPENDED',
  'CANCEL_REQUESTED',
  'OUTCOME_UNKNOWN',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function isOptionalNonBlankText(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim().length > 0);
}

function isValidAcceptedCursor(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
  if (typeof value !== 'string' || !value.trim()) return false;
  return /^\d+$/.test(value) || parseDualCursor(value) !== null;
}

/** Validates HTTP 202 before the caller settles its durable idempotency key.
 *
 * @author kongweiguang
 */
export function validateAcceptedRunResponse(
  value: unknown,
  sessionId: string,
  operationKey: string,
): RunAccepted {
  const invalid = (): never => {
    throw new ApiError('启动响应与当前提交不匹配，正在核查原操作键', 0, {
      code: 'INVALID_RUN_ACCEPTED_RESPONSE',
      retryable: true,
    });
  };
  if (!isPlainObject(value)) invalid();

  const accepted = value as Partial<RunAccepted>;
  const state = typeof accepted.state === 'string' ? accepted.state.trim().toUpperCase() : '';
  if (
    typeof accepted.runId !== 'string'
    || !accepted.runId.trim()
    || typeof accepted.sessionId !== 'string'
    || !accepted.sessionId.trim()
    || typeof accepted.operationKey !== 'string'
    || !accepted.operationKey.trim()
    || !VALID_RUN_STATES.has(state)
    || accepted.sessionId !== sessionId
    || accepted.operationKey !== operationKey
    || !isValidAcceptedCursor(accepted.cursor)
    || !isOptionalNonBlankText(accepted.streamEpoch)
    || !isOptionalNonBlankText(accepted.profileId)
  ) {
    invalid();
  }
  return { ...accepted, state } as RunAccepted;
}

/** Validates the command acknowledgement before the caller releases its retry key.
 *
 * @author kongweiguang
 */
export function validateRunCommandResponse(
  value: unknown,
  expected?: { sessionId: string; runId: string; command: RunCommandType },
): RunCommandResponse {
  const invalid = (): never => {
    throw new ApiError('运行命令响应格式无效，保留原操作键以便重试', 0, {
      code: 'INVALID_RUN_COMMAND_RESPONSE',
      retryable: true,
    });
  };
  if (!isPlainObject(value)) invalid();

  const response = value as Record<string, unknown>;
  const state = typeof response.state === 'string' ? response.state.trim().toUpperCase() : '';
  if (
    typeof response.accepted !== 'boolean'
    || typeof response.state !== 'string'
    || !VALID_RUN_STATES.has(state)
    || (expected !== undefined && (
      response.sessionId !== expected.sessionId
      || response.runId !== expected.runId
      || typeof response.command !== 'string'
      || response.command.trim().toUpperCase() !== expected.command
    ))
  ) {
    invalid();
  }
  return response as unknown as RunCommandResponse;
}

/** Keeps an operation key when the server may have accepted a request without a readable reply. */
export function requiresAdmissionReconciliation(error: unknown): boolean {
  return isAdmissionOutcomeUnknownError(error)
    || (error instanceof ApiError && (error.status === 0 || error.status >= 500));
}
