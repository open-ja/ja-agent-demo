import type { OperationInfo } from '../types.ts';

/**
 * P1-08: identity-safe operation recovery.
 *
 * Adopts a looked-up operation ONLY when the returned `operationKey` equals the key that was
 * actually submitted. A non-null response for a DIFFERENT operation must never be adopted —
 * doing so could attach the user's draft to an unrelated run.
 */
export function matchOperationKey(
  operation: OperationInfo | null | undefined,
  operationKey: string,
): OperationInfo | null {
  if (!operation) return null;
  if (operation.operationKey !== operationKey) return null;
  return operation;
}
