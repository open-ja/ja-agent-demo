/* SPDX-License-Identifier: Apache-2.0 */
import type { GuardrailNotice, ProblemDetail } from '../types.ts';

export interface GuardrailErrorLike {
  status: number;
  errorCode?: string;
  message: string;
  problem?: ProblemDetail;
}

/**
 * Classifies an HTTP error response as an INPUT guardrail block so Studio surfaces
 * a calm inline notice banner instead of falling back to a raw 403 error toast.
 *
 * Matches Ja's `PromptInjectionGuardrail`, `ContentLengthGuardrail.DEFAULT_SAFE_MESSAGE`
 * ("Content exceeds the configured length limit."), and explicit `problem.guardrail` metadata.
 *
 * @author kongweiguang
 */
export function detectInputGuardrailNoticeFromError(
  error: GuardrailErrorLike,
  submittedText: string,
  nowIso: string = new Date().toISOString(),
): GuardrailNotice | null {
  const meta = error.problem?.guardrail;
  const msg = error.message || '';
  const lower = msg.toLowerCase();
  const matchesLength = lower.includes('content length')
    || lower.includes('length limit')
    || lower.includes('exceeds the configured length');
  const matchesPrompt = lower.includes('prompt-injection')
    || lower.includes('prompt injection');
  const looksLikeInputGuard = Boolean(
    meta && (meta.stage ?? '').toUpperCase() === 'INPUT',
  ) || (
    error.status === 403
    && error.errorCode === 'A0403'
    && (matchesPrompt
      || lower.includes('safety policy')
      || matchesLength
      || lower.includes('input guardrail'))
  );
  if (!looksLikeInputGuard) return null;
  return {
    stage: meta?.stage ?? 'INPUT',
    guardrailName: meta?.guardrailName
      ?? (matchesPrompt
        ? 'PromptInjectionGuardrail'
        : matchesLength
          ? 'ContentLengthGuardrail'
          : 'InputGuardrail'),
    action: meta?.action ?? 'BLOCK',
    reason: msg,
    excerpt: submittedText || null,
    at: nowIso,
  };
}
