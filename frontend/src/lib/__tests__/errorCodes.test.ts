import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERR_APPROVAL_CONFLICT,
  ERR_APPROVAL_EXPIRED,
  ERR_RUN_OUTCOME_UNKNOWN,
  ERR_RUN_ADMISSION_OUTCOME_UNKNOWN,
  ERR_ATTACHMENT_TOO_LARGE,
  ERR_INVALID_ATTACHMENT,
  ERR_UNSUPPORTED_MEDIA,
  ERR_OUTPUT_VALIDATION_FAILED,
  ERR_UNSUPPORTED_RESPONSE_FORMAT,
  isOutcomeUnknownError,
  isAdmissionOutcomeUnknownError,
  isApprovalConflictError,
  isApprovalExpiredError,
  isAttachmentTooLargeError,
  isInvalidAttachmentError,
  isUnsupportedMediaError,
  isOutputValidationFailedError,
  isUnsupportedResponseFormatError,
  isRetryableError,
  hasErrorCode,
  OUTCOME_UNKNOWN_MESSAGE,
  ADMISSION_OUTCOME_UNKNOWN_MESSAGE,
} from '../errorCodes.ts';
import { ApiError } from '../api.ts';

function makeError(status: number, code?: string, retryable?: boolean): ApiError {
  const problem = code !== undefined || retryable !== undefined
    ? { ...(code ? { code } : {}), ...(retryable !== undefined ? { retryable } : {}) }
    : undefined;
  return new ApiError('test error', status, problem);
}

test('error code constants match the real Ja wire codes', () => {
  assert.equal(ERR_APPROVAL_CONFLICT, 'A0409');
  assert.equal(ERR_APPROVAL_EXPIRED, 'A0410');
  assert.equal(ERR_RUN_OUTCOME_UNKNOWN, 'B0400');
  assert.equal(ERR_RUN_ADMISSION_OUTCOME_UNKNOWN, 'C0409');
  assert.equal(ERR_ATTACHMENT_TOO_LARGE, 'A0702');
  assert.equal(ERR_INVALID_ATTACHMENT, 'A0701');
  assert.equal(ERR_UNSUPPORTED_MEDIA, 'A0415');
  assert.equal(ERR_OUTPUT_VALIDATION_FAILED, 'C0210');
  assert.equal(ERR_UNSUPPORTED_RESPONSE_FORMAT, 'C0211');
});

test('B0400 (RUN_OUTCOME_UNKNOWN) is classified as outcome-unknown, NOT as approval conflict', () => {
  const error = makeError(409, 'B0400');
  assert.equal(isOutcomeUnknownError(error), true);
  assert.equal(isApprovalConflictError(error), false);
  assert.equal(isApprovalExpiredError(error), false);
  // B0400 is NEVER retryable even though it arrives as HTTP 409.
  assert.equal(isRetryableError(error), false);
  assert.equal(error.retryable, false);
});

test('B0400 matches legacy symbolic name RUN_OUTCOME_UNKNOWN defensively', () => {
  const error = makeError(409, 'RUN_OUTCOME_UNKNOWN');
  assert.equal(isOutcomeUnknownError(error), true);
  assert.equal(isApprovalConflictError(error), false);
  assert.equal(isRetryableError(error), false);
});

test('A0409 (APPROVAL_CONFLICT) is classified as conflict and is retryable after refresh', () => {
  const error = makeError(409, 'A0409');
  assert.equal(isOutcomeUnknownError(error), false);
  assert.equal(isApprovalConflictError(error), true);
  assert.equal(isApprovalExpiredError(error), false);
  // Approval conflicts are retryable only after refreshing authoritative state.
  assert.equal(isRetryableError(error), true);
});

test('A0409 matches legacy symbolic name APPROVAL_CONFLICT defensively', () => {
  const error = makeError(409, 'APPROVAL_CONFLICT');
  assert.equal(isApprovalConflictError(error), true);
  assert.equal(isOutcomeUnknownError(error), false);
});

test('A0410 (APPROVAL_EXPIRED) is classified as expired and is NOT retryable', () => {
  const error = makeError(410, 'A0410');
  assert.equal(isApprovalExpiredError(error), true);
  assert.equal(isApprovalConflictError(error), false);
  assert.equal(isOutcomeUnknownError(error), false);
  assert.equal(isRetryableError(error), false);
});

test('A0410 matches legacy symbolic name APPROVAL_EXPIRED defensively', () => {
  const error = makeError(410, 'APPROVAL_EXPIRED');
  assert.equal(isApprovalExpiredError(error), true);
});

test('generic HTTP 409 without a machine code is treated as approval conflict (retryable)', () => {
  const error = makeError(409);
  assert.equal(isOutcomeUnknownError(error), false);
  assert.equal(isApprovalConflictError(error), true);
  assert.equal(isRetryableError(error), true);
});

test('HTTP 410 without a machine code is treated as expired', () => {
  const error = makeError(410);
  assert.equal(isApprovalExpiredError(error), true);
  assert.equal(isRetryableError(error), false);
});

test('A0702 (ATTACHMENT_TOO_LARGE) classification', () => {
  const error = makeError(413, 'A0702');
  assert.equal(isAttachmentTooLargeError(error), true);
  assert.equal(isRetryableError(error), false);
});

test('A0701 (INVALID_ATTACHMENT) classification', () => {
  const error = makeError(400, 'A0701');
  assert.equal(isInvalidAttachmentError(error), true);
  assert.equal(isRetryableError(error), false);
});

test('A0415 (UNSUPPORTED_MEDIA) classification', () => {
  const error = makeError(415, 'A0415');
  assert.equal(isUnsupportedMediaError(error), true);
  assert.equal(isRetryableError(error), false);
});

test('C0210 (OUTPUT_VALIDATION_FAILED) classification', () => {
  const error = makeError(422, 'C0210');
  assert.equal(isOutputValidationFailedError(error), true);
  assert.equal(isRetryableError(error), false);
});

test('C0211 (UNSUPPORTED_RESPONSE_FORMAT) classification', () => {
  const error = makeError(400, 'C0211');
  assert.equal(isUnsupportedResponseFormatError(error), true);
  assert.equal(isRetryableError(error), false);
});

test('explicit retryable:false metadata always wins', () => {
  const error = makeError(500, undefined, false);
  assert.equal(isRetryableError(error), false);
  assert.equal(error.retryable, false);
});

test('explicit retryable:true metadata is respected for 5xx', () => {
  const error = makeError(503, undefined, true);
  assert.equal(isRetryableError(error), true);
});

test('5xx without metadata is retryable', () => {
  const error = makeError(500);
  assert.equal(isRetryableError(error), true);
});

test('network error (status 0) is retryable', () => {
  const error = makeError(0);
  assert.equal(isRetryableError(error), true);
});

test('400/404/413/415/422 are not retryable', () => {
  for (const status of [400, 404, 413, 415, 422]) {
    assert.equal(isRetryableError(makeError(status)), false, `status ${status}`);
  }
});

test('hasErrorCode matches both machine code and legacy symbolic name', () => {
  assert.equal(hasErrorCode(makeError(409, 'B0400'), 'B0400'), true);
  assert.equal(hasErrorCode(makeError(409, 'RUN_OUTCOME_UNKNOWN'), 'B0400'), true);
  assert.equal(hasErrorCode(makeError(409, 'A0409'), 'B0400'), false);
  assert.equal(hasErrorCode(null, 'B0400'), false);
  assert.equal(hasErrorCode({}, 'B0400'), false);
});

test('OUTCOME_UNKNOWN_MESSAGE explicitly forbids automatic retry', () => {
  assert.match(OUTCOME_UNKNOWN_MESSAGE, /禁止自动重试/);
  assert.match(OUTCOME_UNKNOWN_MESSAGE, /人工核对/);
});

test('ApiError constructor forces retryable=false for B0400 even on HTTP 409', () => {
  const error = new ApiError('outcome unknown', 409, { code: 'B0400', retryable: true });
  // Backend metadata says retryable:true but B0400 overrides it — safety first.
  assert.equal(error.retryable, false);
  assert.equal(isOutcomeUnknownError(error), true);
});

test('ApiError respects backend retryable metadata for non-B0400 errors', () => {
  const retryable = new ApiError('busy', 503, { retryable: true });
  assert.equal(retryable.retryable, true);
  const nonRetryable = new ApiError('bad', 400, { retryable: false });
  assert.equal(nonRetryable.retryable, false);
});

test('C0409 (RUN_ADMISSION_OUTCOME_UNKNOWN) is non-retryable and distinct from approval conflict', () => {
  const error = new ApiError('admission unknown', 409, { code: 'C0409', retryable: true });
  assert.equal(isAdmissionOutcomeUnknownError(error), true);
  assert.equal(isOutcomeUnknownError(error), false);
  assert.equal(isApprovalConflictError(error), false);
  assert.equal(isRetryableError(error), false);
  assert.equal(error.retryable, false);

  const legacy = makeError(409, 'RUN_ADMISSION_OUTCOME_UNKNOWN');
  assert.equal(isAdmissionOutcomeUnknownError(legacy), true);
  assert.equal(isRetryableError(legacy), false);

  assert.match(ADMISSION_OUTCOME_UNKNOWN_MESSAGE, /切勿/);
  assert.match(ADMISSION_OUTCOME_UNKNOWN_MESSAGE, /会话与运行状态/);
});
