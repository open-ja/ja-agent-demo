/**
 * Real Ja framework machine error codes returned by the backend GlobalExceptionHandler.
 *
 * These are the authoritative wire codes — NOT the symbolic enum names. The frontend must
 * match on these codes (with defensive fallback to legacy symbolic names) so that critical
 * states like RUN_OUTCOME_UNKNOWN are never mistaken for ordinary retryable conflicts.
 */

/** Approval version conflict — the batch was already decided or superseded. HTTP 409. Retryable after refresh. */
export const ERR_APPROVAL_CONFLICT = 'A0409';
/** Approval expired — the decision window has closed. HTTP 410. Not retryable for this approval. */
export const ERR_APPROVAL_EXPIRED = 'A0410';
/**
 * Run outcome unknown — the server cannot confirm whether the side effect occurred.
 * HTTP 409 but NOT retryable: automatic resubmission could duplicate an irreversible action.
 */
export const ERR_RUN_OUTCOME_UNKNOWN = 'B0400';
/**
 * Run admission outcome unknown — the server could not confirm whether the run-start transaction
 * committed. NOT retryable: callers must inspect session/run state before starting a new request.
 */
export const ERR_RUN_ADMISSION_OUTCOME_UNKNOWN = 'C0409';
/** Attachment exceeds the size limit. HTTP 413. Not retryable without changing the file. */
export const ERR_ATTACHMENT_TOO_LARGE = 'A0702';
/** Attachment failed content validation. HTTP 400. Not retryable without changing the file. */
export const ERR_INVALID_ATTACHMENT = 'A0701';
/** Media type not supported by the model or endpoint. HTTP 415. */
export const ERR_UNSUPPORTED_MEDIA = 'A0415';
/** Structured output failed schema validation after all correction attempts. HTTP 422. */
export const ERR_OUTPUT_VALIDATION_FAILED = 'C0210';
/** Requested response format is not supported. HTTP 400. */
export const ERR_UNSUPPORTED_RESPONSE_FORMAT = 'C0211';

/** Legacy symbolic names kept for defensive matching against older backend deployments. */
const LEGACY_NAMES: Record<string, string[]> = {
  [ERR_APPROVAL_CONFLICT]: ['APPROVAL_CONFLICT'],
  [ERR_APPROVAL_EXPIRED]: ['APPROVAL_EXPIRED'],
  [ERR_RUN_OUTCOME_UNKNOWN]: ['RUN_OUTCOME_UNKNOWN'],
  [ERR_RUN_ADMISSION_OUTCOME_UNKNOWN]: ['RUN_ADMISSION_OUTCOME_UNKNOWN'],
  [ERR_ATTACHMENT_TOO_LARGE]: ['ATTACHMENT_TOO_LARGE'],
  [ERR_INVALID_ATTACHMENT]: ['INVALID_ATTACHMENT'],
  [ERR_UNSUPPORTED_MEDIA]: ['UNSUPPORTED_MEDIA'],
  [ERR_OUTPUT_VALIDATION_FAILED]: ['OUTPUT_VALIDATION_FAILED'],
  [ERR_UNSUPPORTED_RESPONSE_FORMAT]: ['UNSUPPORTED_RESPONSE_FORMAT'],
};

export interface ErrorLike {
  status?: number;
  errorCode?: string;
  retryable?: boolean;
  message?: string;
  problem?: { code?: string; errorCode?: string; retryable?: boolean; detail?: string; title?: string };
}

/** Extracts the machine code from an error, checking both `errorCode` and `problem.code`/`problem.errorCode`. */
function extractCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as ErrorLike;
  const code = candidate.errorCode
    ?? candidate.problem?.errorCode
    ?? candidate.problem?.code
    ?? null;
  return typeof code === 'string' && code.trim() ? code.trim().toUpperCase() : null;
}

/** Matches a machine code against an error, accepting both the real code and legacy symbolic names. */
export function hasErrorCode(error: unknown, machineCode: string): boolean {
  const code = extractCode(error);
  if (!code) return false;
  if (code === machineCode) return true;
  const legacy = LEGACY_NAMES[machineCode];
  return Array.isArray(legacy) && legacy.includes(code);
}

/** True when the error indicates the run's side-effect outcome cannot be confirmed. NEVER auto-retry. */
export function isOutcomeUnknownError(error: unknown): boolean {
  return hasErrorCode(error, ERR_RUN_OUTCOME_UNKNOWN);
}

/** True when the error indicates the run-admission transaction outcome is uncertain. NEVER auto-retry with a fresh request. */
export function isAdmissionOutcomeUnknownError(error: unknown): boolean {
  return hasErrorCode(error, ERR_RUN_ADMISSION_OUTCOME_UNKNOWN);
}

/** True when the error is an approval version conflict (stale expectedSessionVersion or batchVersion). */
export function isApprovalConflictError(error: unknown): boolean {
  if (hasErrorCode(error, ERR_APPROVAL_CONFLICT)) return true;
  if (!error || typeof error !== 'object') return false;
  const status = (error as ErrorLike).status;
  // HTTP 409 without a more specific machine code is treated as a generic conflict.
  return status === 409 && !isOutcomeUnknownError(error) && !isAdmissionOutcomeUnknownError(error);
}

/** True when the error indicates the approval has expired. */
export function isApprovalExpiredError(error: unknown): boolean {
  if (hasErrorCode(error, ERR_APPROVAL_EXPIRED)) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as ErrorLike).status === 410;
}

/** True when the error is an attachment size limit violation. */
export function isAttachmentTooLargeError(error: unknown): boolean {
  if (hasErrorCode(error, ERR_ATTACHMENT_TOO_LARGE)) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as ErrorLike).status === 413;
}

/** True when the error is an invalid attachment (content validation failure). */
export function isInvalidAttachmentError(error: unknown): boolean {
  return hasErrorCode(error, ERR_INVALID_ATTACHMENT);
}

/** True when the error is an unsupported media type. */
export function isUnsupportedMediaError(error: unknown): boolean {
  if (hasErrorCode(error, ERR_UNSUPPORTED_MEDIA)) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as ErrorLike).status === 415;
}

/** True when structured output validation failed after corrections. */
export function isOutputValidationFailedError(error: unknown): boolean {
  if (hasErrorCode(error, ERR_OUTPUT_VALIDATION_FAILED)) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as ErrorLike).status === 422;
}

/** True when the requested response format is unsupported. */
export function isUnsupportedResponseFormatError(error: unknown): boolean {
  return hasErrorCode(error, ERR_UNSUPPORTED_RESPONSE_FORMAT);
}

/**
 * Determines whether an error is safe to automatically retry.
 *
 * B0400 (RUN_OUTCOME_UNKNOWN) is NEVER retryable even though it arrives as HTTP 409,
 * because resubmitting could duplicate an irreversible side effect. Other 409s (approval
 * conflicts) are retryable only after refreshing authoritative state. Explicit backend
 * `retryable: false` metadata always wins.
 */
export function isRetryableError(error: unknown): boolean {
  if (isOutcomeUnknownError(error) || isAdmissionOutcomeUnknownError(error)) return false;
  if (!error || typeof error !== 'object') return true;
  const candidate = error as ErrorLike;
  if (candidate.retryable === false) return false;
  if (candidate.problem?.retryable === false) return false;
  const status = candidate.status;
  if (typeof status !== 'number') return true;
  // Deterministic client errors are not retryable without user action.
  if (status === 400 || status === 404 || status === 410 || status === 413 || status === 415 || status === 422) {
    return false;
  }
  // 409 is retryable only for approval conflicts (after refresh), never for outcome-unknown.
  if (status === 409) return isApprovalConflictError(error);
  // 5xx and network errors (status 0) are retryable with backoff.
  return status === 0 || status >= 500;
}

/** Human-readable message for the RUN_OUTCOME_UNKNOWN state — explicitly forbids automatic retry. */
export const OUTCOME_UNKNOWN_MESSAGE = '执行结果未知，请先人工核对业务状态，禁止自动重试';

/** Human-readable recovery guidance for C0409 (RUN_ADMISSION_OUTCOME_UNKNOWN). */
export const ADMISSION_OUTCOME_UNKNOWN_MESSAGE = '启动结果未确认，请先刷新并检查会话与运行状态，切勿盲目发起新请求重试';

/** Human-readable message for approval conflict after refresh. */
export const APPROVAL_CONFLICT_MESSAGE = '审批状态已变化，已刷新最新状态，请确认后重试';

/** Human-readable message for approval expiry. */
export const APPROVAL_EXPIRED_MESSAGE = '该审批已失效，已刷新最新会话与审批状态';
