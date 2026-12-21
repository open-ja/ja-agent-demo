/**
 * 10.5: Stale connection-probe revision guard.
 *
 * A connection test is an async request. If the form (or the saved config) changes while the
 * probe is in flight, the result belongs to an older form state and must be discarded — both
 * the inline `testResult` AND any toast notification. This module centralizes that decision
 * so it is testable without mounting React.
 */

/**
 * Returns true when a probe started at `requestRevision` is still current — i.e. the form
 * revision has NOT advanced since the probe began. When false, the probe result (inline state
 * and toast) must be suppressed.
 */
export function isProbeResultCurrent(requestRevision: number, currentRevision: number): boolean {
  return requestRevision === currentRevision;
}

/**
 * Applies a probe completion under the revision guard. Returns the value to apply when the
 * probe is still current, or `undefined` when the result is stale and must be discarded.
 *
 * Used by SettingsPanel for BOTH the inline `setTestResult(...)` call and the toast callback,
 * guaranteeing they are suppressed together.
 */
export function resolveProbeResult<T>(
  requestRevision: number,
  currentRevision: number,
  value: T,
): T | undefined {
  return isProbeResultCurrent(requestRevision, currentRevision) ? value : undefined;
}
