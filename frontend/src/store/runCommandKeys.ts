/* SPDX-License-Identifier: Apache-2.0 */

/** Stable key for one payload-bound steer or follow-up command. */
export function runCommandKeySlot(
  sessionId: string,
  runId: string,
  mode: string,
  normalizedText: string,
): string {
  return JSON.stringify([sessionId, runId, mode, normalizedText]);
}

/** Clears a payload-bound key after the server gives a definitive command response.
 *
 * @author kongweiguang
 */
export function clearRunCommandKey(pendingKeys: Map<string, string>, slot: string): void {
  pendingKeys.delete(slot);
}

/** Reuses a key until its command receives a definitive response.
 *
 * @author kongweiguang
 */
export function getOrCreateRunCommandKey(
  pendingKeys: Map<string, string>,
  slot: string,
  create: () => string,
): string {
  const existing = pendingKeys.get(slot);
  if (existing) return existing;
  const key = create();
  pendingKeys.set(slot, key);
  return key;
}
