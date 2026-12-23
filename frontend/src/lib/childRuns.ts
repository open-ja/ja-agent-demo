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

/** Stable composite key isolating children across sibling parent runs in the same session. */
export function childRunKey(parentRunId: string, childRunId: string): string {
  return `${parentRunId}::${childRunId}`;
}

/** Returns all distinct parent run IDs that currently own at least one non-terminal child. */
export function listNonTerminalParentRunIds(children: ChildRun[]): string[] {
  const seen = new Set<string>();
  for (const child of children) {
    if (!isTerminalChildState(child.state) && child.parentRunId) {
      seen.add(child.parentRunId);
    }
  }
  return [...seen];
}

/**
 * Merges incoming child runs into a session-wide map keyed by `(parentRunId, childRunId)`,
 * preserving children owned by unrelated parent runs.
 */
export function mergeChildRuns(existing: ChildRun[], incoming: ChildRun[]): ChildRun[] {
  if (!incoming.length) return existing;
  const map = new Map<string, ChildRun>();
  for (const child of existing) {
    map.set(childRunKey(child.parentRunId, child.childRunId), child);
  }
  let changed = false;
  for (const child of incoming) {
    const key = childRunKey(child.parentRunId, child.childRunId);
    const prev = map.get(key);
    if (!prev || prev !== child) {
      map.set(key, child);
      changed = true;
    }
  }
  return changed ? [...map.values()] : existing;
}

/**
 * Replaces ONLY the child group belonging to `parentRunId`, leaving children from all other
 * parent runs in the same session untouched (fixes P2 #11 empty-snapshot clobbering).
 */
export function replaceParentChildren(
  existing: ChildRun[],
  parentRunId: string,
  incomingForParent: ChildRun[],
): ChildRun[] {
  const retained = existing.filter((child) => child.parentRunId !== parentRunId);
  const normalizedIncoming = incomingForParent.map((child) => (
    child.parentRunId ? child : { ...child, parentRunId }
  ));
  return mergeChildRuns(retained, normalizedIncoming);
}

/** Upserts a single child run into the session-wide collection. */
export function upsertChildRun(existing: ChildRun[], child: ChildRun): ChildRun[] {
  return mergeChildRuns(existing, [child]);
}

/** Resolves explicit `(parentRunId, childRunIds)` target for `POST .../children/wait`. */
export function resolveWaitChildrenTarget(
  children: ChildRun[],
  options: {
    parentRunId?: string | null;
    childRunIds?: string[] | null;
    activeRunId?: string | null;
    suspendedRunId?: string | null;
    fallbackParentRunId?: string | null;
  },
): { parentRunId: string | null; childRunIds?: string[] } {
  const explicitIds = Array.isArray(options.childRunIds)
    ? options.childRunIds.map((id) => id.trim()).filter(Boolean)
    : [];
  const explicitParent = typeof options.parentRunId === 'string' && options.parentRunId.trim()
    ? options.parentRunId.trim()
    : null;

  if (explicitParent) {
    if (explicitIds.length > 0) return { parentRunId: explicitParent, childRunIds: explicitIds };
    const nonTerminalForParent = children
      .filter((child) => child.parentRunId === explicitParent && !isTerminalChildState(child.state))
      .map((child) => child.childRunId);
    return nonTerminalForParent.length > 0
      ? { parentRunId: explicitParent, childRunIds: nonTerminalForParent }
      : { parentRunId: explicitParent };
  }

  if (explicitIds.length > 0) {
    const matchedParents = new Set(
      children
        .filter((child) => explicitIds.includes(child.childRunId))
        .map((child) => child.parentRunId)
        .filter(Boolean),
    );
    if (matchedParents.size === 1) {
      return { parentRunId: [...matchedParents][0], childRunIds: explicitIds };
    }
  }

  const activeParent = selectActiveParentRunId(children, options.activeRunId, options.suspendedRunId);
  if (activeParent) {
    const nonTerminalIds = children
      .filter((child) => child.parentRunId === activeParent && !isTerminalChildState(child.state))
      .map((child) => child.childRunId);
    return {
      parentRunId: activeParent,
      ...(nonTerminalIds.length > 0 ? { childRunIds: nonTerminalIds } : {}),
    };
  }

  const fallback = typeof options.fallbackParentRunId === 'string' && options.fallbackParentRunId.trim()
    ? options.fallbackParentRunId.trim()
    : null;
  return { parentRunId: fallback };
}
