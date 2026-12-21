import type { ChildRun } from '../types.ts';

/** Child-run states after which no further polling is useful. */
const TERMINAL_CHILD_STATES: ReadonlySet<string> = new Set([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'ABORTED',
  'TERMINATED',
]);

export function isTerminalChildState(state: string | null | undefined): boolean {
  return TERMINAL_CHILD_STATES.has((state ?? '').toUpperCase());
}

/** True when at least one child run is still executing and worth polling (P2-06). */
export function hasNonTerminalChildRuns(children: ChildRun[]): boolean {
  return children.some((child) => !isTerminalChildState(child.state));
}

/**
 * P2-06: selects the parent run that currently owns non-terminal children.
 *
 * Preference order: the suspended run, then the active run (when either actually owns
 * non-terminal children), then the most recent run with non-terminal children. Never falls
 * back to `children[0]`, which may be a historical parent of an already-finished run.
 */
export function selectActiveParentRunId(
  children: ChildRun[],
  activeRunId: string | null | undefined,
  suspendedRunId: string | null | undefined,
): string | null {
  const nonTerminal = children.filter((child) => !isTerminalChildState(child.state));
  if (nonTerminal.length === 0) return null;
  for (const candidate of [suspendedRunId, activeRunId]) {
    if (candidate && nonTerminal.some((child) => child.parentRunId === candidate)) return candidate;
  }
  return nonTerminal[nonTerminal.length - 1]?.parentRunId ?? null;
}
