/* SPDX-License-Identifier: Apache-2.0 */
import type { ChildOutcome, ChildRun, CompactionResult, CompactionStatus, RunSnapshot, SessionDetail, SessionSummary, WaitChildrenResponse } from '../types.ts';
import { normalizeDualCursor } from './dualCursor.ts';

const VALID_RUN_STATES: ReadonlySet<string> = new Set([
  'ACCEPTED',
  'RUNNING',
  'PAUSED',
  'SUSPENDED',
  'CANCEL_REQUESTED',
  'OUTCOME_UNKNOWN',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Creates an API-shaped validation error without importing api.ts back into its normalizers. */
function invalidWireResponse(message: string, code: string): Error & {
  status: number;
  errorCode: string;
  retryable: true;
  problem: { code: string; retryable: true };
} {
  const error = new Error(message) as Error & {
    status: number;
    errorCode: string;
    retryable: true;
    problem: { code: string; retryable: true };
  };
  error.status = 0;
  error.errorCode = code;
  error.retryable = true;
  error.problem = { code, retryable: true };
  return error;
}

/** Validates the identity and required history collection before a detail can replace live state. */
export function validateSessionDetailResponse(value: unknown, expectedSessionId: string): SessionDetail {
  if (
    !isPlainObject(value)
    || value.sessionId !== expectedSessionId
    || !Array.isArray(value.messages)
    || value.messages.some((item) => (
      !isPlainObject(item)
      || typeof item.entryId !== 'string'
      || item.entryId.trim().length === 0
    ))
  ) {
    throw invalidWireResponse('会话历史响应格式无效', 'INVALID_SESSION_DETAIL_RESPONSE');
  }
  return value as unknown as SessionDetail;
}

/** Validates the run identity and state before an HTTP snapshot can advance lifecycle cursors. */
export function validateRunSnapshotResponse(value: unknown, expectedRunId: string): RunSnapshot {
  if (
    !isPlainObject(value)
    || value.runId !== expectedRunId
    || typeof value.state !== 'string'
    || !VALID_RUN_STATES.has(value.state.trim().toUpperCase())
  ) {
    throw invalidWireResponse('运行快照响应格式无效', 'INVALID_RUN_SNAPSHOT_RESPONSE');
  }
  return value as unknown as RunSnapshot;
}

/**
 * Single API-boundary normalizers aligning Ja 1.0.0 `/api/v1` transport DTOs with Studio models.
 *
 * Kept free of React/DOM imports so Node's native TS test runner verifies them directly.
 *
 * @author kongweiguang
 */

/** Counts open items inside a unified SuspensionBatch. */
export function countOpenSuspensionItems(
  suspension: { items?: ReadonlyArray<{ state?: string | null }> } | null | undefined,
): number {
  if (!suspension || !Array.isArray(suspension.items)) return 0;
  return suspension.items.filter((item) => {
    const state = (item.state ?? '').trim().toUpperCase();
    return state === 'PENDING' || state === 'WAITING' || state === 'OPEN';
  }).length;
}

/** Normalizes SessionSummary so v1 `pendingSuspensionCount` is authoritative everywhere. */
export function normalizeSessionSummary(summary: SessionSummary): SessionSummary {
  const pendingSuspensionCount = typeof summary.pendingSuspensionCount === 'number' && Number.isFinite(summary.pendingSuspensionCount)
    ? Math.max(0, Math.floor(summary.pendingSuspensionCount))
    : (typeof summary.pendingApprovalCount === 'number' && Number.isFinite(summary.pendingApprovalCount)
      ? Math.max(0, Math.floor(summary.pendingApprovalCount))
      : 0);
  return {
    ...summary,
    activeRunId: summary.activeRunId ?? null,
    suspendedRunId: summary.suspendedRunId ?? null,
    latestRunId: summary.latestRunId ?? null,
    runState: summary.runState ?? null,
    pendingSuspensionCount,
    pendingApprovalCount: pendingSuspensionCount,
  };
}

/** Normalizes SessionDetail once at the API boundary (no legacy `activeOperationKey`). */
export function normalizeSessionDetail(detail: SessionDetail): SessionDetail {
  const detailSessionId = typeof detail?.sessionId === 'string' ? detail.sessionId : '';
  const validatedDetail = validateSessionDetailResponse(detail, detailSessionId);
  return {
    ...validatedDetail,
    activeRunId: detail.activeRunId ?? null,
    suspendedRunId: detail.suspendedRunId ?? null,
    latestRunId: detail.latestRunId ?? null,
    runState: detail.runState ?? null,
    suspension: detail.suspension ?? null,
    pendingApproval: detail.pendingApproval ?? null,
    streamEpoch: detail.streamEpoch ?? null,
    ...(Object.prototype.hasOwnProperty.call(detail, 'eligibleParentRunId')
      ? { eligibleParentRunId: detail.eligibleParentRunId ?? null }
      : {}),
    hasRuns: detail.hasRuns ?? false,
    messages: validatedDetail.messages,
    children: Array.isArray(detail.children) ? detail.children : [],
  };
}

/** Normalizes RunSnapshot cursor and collection fields once at the API boundary. */
export function normalizeRunSnapshot(snapshot: RunSnapshot): RunSnapshot {
  const normalizedCursor = normalizeDualCursor(snapshot.lastCursor, snapshot.streamEpoch);
  return {
    ...snapshot,
    lastCursor: normalizedCursor,
    suspension: snapshot.suspension ?? null,
    children: Array.isArray(snapshot.children) ? snapshot.children : [],
    unknownOutcomes: Array.isArray(snapshot.unknownOutcomes) ? snapshot.unknownOutcomes : [],
    loopGuardNotices: Array.isArray(snapshot.loopGuardNotices) ? snapshot.loopGuardNotices : [],
    output: snapshot.output ?? null,
    budget: snapshot.budget ?? null,
    contextUsage: snapshot.contextUsage ?? null,
    guardrailNotices: Array.isArray(snapshot.guardrailNotices) ? snapshot.guardrailNotices : [],
    forwardedSubRunEvents: Array.isArray(snapshot.forwardedSubRunEvents) ? snapshot.forwardedSubRunEvents : [],
  };
}

/** Normalizes ChildRun wire payload. */
export function normalizeChildRun(child: ChildRun): ChildRun {
  return {
    ...child,
    profileId: child.profileId ?? null,
    summary: child.summary ?? null,
    errorMessage: child.errorMessage ?? null,
  };
}

/** Normalizes ChildOutcome so v1 `summaryText` and legacy `summary` converge on both fields. */
export function normalizeChildOutcome(outcome: ChildOutcome): ChildOutcome {
  const resolvedSummary = outcome.summaryText ?? outcome.summary ?? null;
  return {
    ...outcome,
    summaryText: resolvedSummary,
    summary: resolvedSummary,
    errorMessage: outcome.errorMessage ?? null,
  };
}

/** Normalizes WaitChildrenResponse outcomes once at the API boundary. */
export function normalizeWaitChildrenResponse(response: WaitChildrenResponse): WaitChildrenResponse {
  return {
    timedOut: Boolean(response.timedOut),
    outcomes: Array.isArray(response.outcomes) ? response.outcomes.map(normalizeChildOutcome) : [],
  };
}

/** Derives canonical CompactionStatus from v1 `status` or legacy `compacted` boolean. */
export function resolveCompactionStatus(result: Pick<CompactionResult, 'status' | 'compacted'>): CompactionStatus {
  const raw = typeof result.status === 'string' ? result.status.trim().toUpperCase() : '';
  if (raw === 'APPLIED' || raw === 'SKIPPED' || raw === 'FAILED' || raw === 'CANCELLED') {
    return raw;
  }
  return result.compacted ? 'APPLIED' : 'SKIPPED';
}

/** Normalizes CompactResponse so callers can branch strictly on `status`. */
export function normalizeCompactionResult(result: CompactionResult): CompactionResult {
  const status = resolveCompactionStatus(result);
  return {
    ...result,
    status,
    compacted: status === 'APPLIED',
    summary: typeof result.summary === 'string' ? result.summary : '',
  };
}

/** Derives truthful Chinese cancellation feedback from `state`, `terminal`, and `newlyRequested`. */
export function describeCancelOutcome(
  result: { state?: string | null; terminal?: boolean; newlyRequested?: boolean; cancelled?: boolean },
  subject: 'run' | 'child',
): { variant: 'info' | 'error'; title: string; description: string } {
  const stateUpper = (result.state ?? '').trim().toUpperCase();
  const isTerminal = result.terminal === true
    || stateUpper === 'COMPLETED'
    || stateUpper === 'FAILED'
    || stateUpper === 'CANCELLED'
    || stateUpper === 'ABORTED'
    || stateUpper === 'TERMINATED';
  const label = subject === 'child' ? '子任务' : '运行';

  if (isTerminal) {
    if (stateUpper === 'COMPLETED') {
      return {
        variant: 'info',
        title: `${label}已完成`,
        description: `收到取消指令前${label}已正常结束，未执行中断`,
      };
    }
    if (stateUpper === 'FAILED') {
      return {
        variant: 'error',
        title: `${label}已失败结束`,
        description: `收到取消指令前${label}已进入失败终态，请检查错误详情`,
      };
    }
    return {
      variant: 'info',
      title: `已取消${label}`,
      description: `${label}已安全进入终态`,
    };
  }
  if (stateUpper === 'CANCEL_REQUESTED') {
    return {
      variant: 'info',
      title: result.newlyRequested === false ? '取消请求处理中' : '正在取消…',
      description: result.newlyRequested === false
        ? `该${label}已有进行中的取消请求，正在等待安全收口`
        : '取消请求已提交，正在等待当前操作安全收口',
    };
  }
  return {
    variant: 'info',
    title: '取消请求已提交',
    description: `${label}当前状态：${result.state || '未知'}`,
  };
}
