import type { OutcomeDisposition, OutcomeDispositionRequest, UnknownOutcome } from '../types.ts';

/**
 * Pure state, draft-preservation, and validation helpers for Ja 1.0.0 OUTCOME_UNKNOWN recovery.
 * Zero optimistic assumptions: every disposition requires an explicit operator reason and preserves
 * the user's draft across HTTP 409 conflicts so nothing typed during reconciliation is lost.
 *
 * @author kongweiguang
 */

export interface OutcomeDispositionMeta {
  value: OutcomeDisposition;
  label: string;
  description: string;
  tone: 'success' | 'warning' | 'accent' | 'danger';
  requiresConfirmation: boolean;
  supportsConfirmedResult: boolean;
}

export const OUTCOME_DISPOSITIONS: readonly OutcomeDispositionMeta[] = [
  {
    value: 'CONFIRM_SUCCEEDED',
    label: '确认已成功',
    description: '核对账本确认外部副作用已落账，记录结果并继续运行。',
    tone: 'success',
    requiresConfirmation: true,
    supportsConfirmedResult: true,
  },
  {
    value: 'CONFIRM_FAILED',
    label: '确认未执行 / 已失败',
    description: '核对账本确认副作用未发生，将该调用标记为失败并继续。',
    tone: 'warning',
    requiresConfirmation: true,
    supportsConfirmedResult: false,
  },
  {
    value: 'AUTHORIZE_RETRY',
    label: '授权安全重试',
    description: '确认幂等键安全且需重新执行，仅在显式授权后允许再次调用。',
    tone: 'accent',
    requiresConfirmation: true,
    supportsConfirmedResult: false,
  },
  {
    value: 'TERMINATE_RUN',
    label: '终止本次运行',
    description: '无法确认或决定人工接管，安全结束本次运行且不再触发工具。',
    tone: 'danger',
    requiresConfirmation: true,
    supportsConfirmedResult: false,
  },
];

export interface OutcomeRecoveryDraft {
  disposition: OutcomeDisposition;
  reason: string;
  confirmedResultText: string;
  conflictMessage: string | null;
}

export function createOutcomeDraft(initialDisposition: OutcomeDisposition = 'CONFIRM_SUCCEEDED'): OutcomeRecoveryDraft {
  return {
    disposition: initialDisposition,
    reason: '',
    confirmedResultText: '',
    conflictMessage: null,
  };
}

/**
 * Applies a 409 Conflict outcome cleanly: preserves every draft field the operator entered
 * and surfaces a crisp conflict banner so the operator can review the refreshed revision.
 */
export function applyOutcomeConflict(
  draft: OutcomeRecoveryDraft,
  serverMessage?: string | null,
): OutcomeRecoveryDraft {
  return {
    ...draft,
    conflictMessage: serverMessage?.trim()
      ? `${serverMessage.trim()}（已保留你填写的核对说明，请确认最新记录后重新提交）`
      : '该异常记录的版本已更新，已自动同步最新快照并保留你填写的核对说明，请确认后重新提交。',
  };
}

export function clearOutcomeConflict(draft: OutcomeRecoveryDraft): OutcomeRecoveryDraft {
  if (draft.conflictMessage === null) return draft;
  return { ...draft, conflictMessage: null };
}

/** Validates the reconciliation draft and returns either a payload error or a wire-ready request. */
export function buildOutcomeDispositionRequest(
  outcome: UnknownOutcome,
  draft: OutcomeRecoveryDraft,
  operationKey: string,
): { ok: true; request: OutcomeDispositionRequest } | { ok: false; error: string } {
  const reason = draft.reason.trim();
  if (!reason) {
    return { ok: false, error: '请填写人工核对依据与原因' };
  }
  const confirmedResultText = draft.confirmedResultText.trim();
  return {
    ok: true,
    request: {
      batchId: outcome.batchId,
      callIndex: outcome.callIndex,
      expectedRevision: outcome.revision,
      disposition: draft.disposition,
      reason,
      operationKey,
      ...(draft.disposition === 'CONFIRM_SUCCEEDED' && confirmedResultText
        ? { confirmedResultText }
        : {}),
    },
  };
}
