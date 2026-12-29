import type {
  SuspensionBatch,
  SuspensionItem,
  SuspensionItemKind,
  UnknownOutcome,
} from '../types.ts';

/**
 * Unified interaction state model shared by `ChatWorkspace`, `Composer`, `SessionSidebar`,
 * and `ContextBudgetMeter` so every surface displays consistent, humane Chinese status copy.
 *
 * Kept free of DOM/React dependencies so Node's native TS test runner executes it directly.
 *
 * @author kongweiguang
 */

export type RunInteractionKind =
  | 'idle'
  | 'running'
  | 'paused'
  | 'cancel_requested'
  | 'awaiting_input'
  | 'awaiting_approval'
  | 'waiting_children'
  | 'awaiting_reconciliation'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type RunInteractionTone = 'neutral' | 'accent' | 'warning' | 'danger' | 'success';

export interface RunInteractionState {
  kind: RunInteractionKind;
  /** True when the run is paused waiting on approval, input, child runs, or outcome reconciliation. */
  isBlocked: boolean;
  /** True when the composer must prevent starting or steering a message. */
  blocksComposer: boolean;
  /** True when the user can abort/cancel the run. */
  canCancel: boolean;
  /** True when the user can cooperatively pause an active run. */
  canPause: boolean;
  /** True when the user can resume a paused run. */
  canResume: boolean;
  /** Concise status pill text shown in the ChatWorkspace header. */
  headerLabel: string;
  /** Descriptive tooltip / aria label for the header status pill. */
  headerTitle: string;
  /** Compact tag label shown inside SessionSidebar items. */
  sidebarLabel: string;
  /** Actionable banner copy displayed above the Composer (null when no banner is needed). */
  composerBanner: string | null;
  /** Context-aware placeholder shown in the Composer textarea. */
  composerPlaceholder: string;
  /** Count of open items requiring attention (0 when idle/running/terminal). */
  pendingCount: number;
  /** True when tool unknown outcomes exist while the run is not yet in authoritative `OUTCOME_UNKNOWN`. */
  hasPendingOutcomeWarning: boolean;
  /** Count of reported unknown outcomes while the run is still executing or cancelling. */
  pendingOutcomeCount: number;
  /** Semantic color tone aligned with Studio design tokens. */
  tone: RunInteractionTone;
}

export interface DeriveRunInteractionInput {
  activeRunId?: string | null;
  suspendedRunId?: string | null;
  runState?: string | null;
  isRunning?: boolean;
  suspension?: SuspensionBatch | null;
  unknownOutcomes?: UnknownOutcome[] | null;
  pendingSuspensionCount?: number;
  hasSession?: boolean;
}

const SUBSCRIBABLE_RUN_STATES = new Set([
  'ACCEPTED',
  'RUNNING',
  'RESUME_REQUESTED',
  'CANCEL_REQUESTED',
]);

/**
 * True when a run state represents an actively executing, SSE-subscribable run.
 * `OUTCOME_UNKNOWN`, `SUSPENDED`, `PAUSED`, and terminal states must never auto-open or reconnect SSE.
 */
export function isSubscribableRunState(state: string | null | undefined): boolean {
  if (typeof state !== 'string') return false;
  return SUBSCRIBABLE_RUN_STATES.has(state.trim().toUpperCase());
}

function isOpenSuspensionItem(item: SuspensionItem): boolean {
  const s = (item.state ?? '').trim().toUpperCase();
  return s === 'PENDING' || s === 'WAITING' || s === 'OPEN';
}

function normalizeKind(kind: SuspensionItemKind | string): SuspensionItemKind {
  const upper = String(kind ?? '').trim().toUpperCase();
  if (upper === 'USER_INPUT' || upper === 'INPUT') return 'INPUT';
  if (upper === 'CHILD_WAIT') return 'CHILD_WAIT';
  if (upper === 'EXTERNAL_CALL') return 'EXTERNAL_CALL';
  return 'APPROVAL';
}

/**
 * Derives a single authoritative `RunInteractionState` for any session/run projection.
 * Priority: authoritative `OUTCOME_UNKNOWN` > open suspension items (`mixed` / `INPUT` / `APPROVAL` / `CHILD_WAIT`)
 * > `pendingSuspensionCount` > bare `SUSPENDED` > `PAUSED` > `CANCEL_REQUESTED` > active `RUNNING` > terminal states > `idle`.
 *
 * When `unknownOutcomes` arrive while `runState` is still `RUNNING` or `CANCEL_REQUESTED`, expose
 * informational warning fields without blocking Cancel or opening premature reconciliation UI.
 */
export function deriveRunInteractionState(input: DeriveRunInteractionInput): RunInteractionState {
  const runState = (input.runState ?? '').trim().toUpperCase();
  const outcomes = Array.isArray(input.unknownOutcomes) ? input.unknownOutcomes : [];
  const hasSession = input.hasSession ?? true;
  const hasPendingOutcomeWarning = outcomes.length > 0 && runState !== 'OUTCOME_UNKNOWN';
  const pendingOutcomeCount = hasPendingOutcomeWarning ? outcomes.length : 0;

  const withOutcomeWarning = (
    state: Omit<RunInteractionState, 'hasPendingOutcomeWarning' | 'pendingOutcomeCount' | 'canPause' | 'canResume'>
      & Partial<Pick<RunInteractionState, 'canPause' | 'canResume'>>,
  ): RunInteractionState => ({
    ...state,
    canPause: state.canPause ?? false,
    canResume: state.canResume ?? false,
    hasPendingOutcomeWarning,
    pendingOutcomeCount,
  });

  // 1. Authoritative OUTCOME_UNKNOWN always takes highest precedence to prevent duplicate side effects.
  if (runState === 'OUTCOME_UNKNOWN') {
    const count = outcomes.length;
    return {
      kind: 'awaiting_reconciliation',
      isBlocked: true,
      blocksComposer: true,
      // Backend DefaultAgentRun.abort() rejects OUTCOME_UNKNOWN; operators reconcile or terminate
      // via OutcomeRecoveryDrawer (TERMINATE_RUN).
      canCancel: false,
      canPause: false,
      canResume: false,
      headerLabel: count > 1 ? `需要核对执行结果 · ${count}` : '需要核对执行结果',
      headerTitle: count > 0
        ? `有 ${count} 项工具执行结果未知，请先人工核对账本凭证`
        : '存在执行结果未知的操作，请先核对后再继续',
      sidebarLabel: '待核对',
      composerBanner: '请先核对工具执行结果，避免重复操作',
      composerPlaceholder: '请先核对上方工具执行结果，避免重复操作…',
      pendingCount: count || 1,
      hasPendingOutcomeWarning: false,
      pendingOutcomeCount: 0,
      tone: 'danger',
    };
  }

  // 2. Open items in the unified Ja 1.0.0 SuspensionBatch.
  const openItems = (input.suspension?.items ?? []).filter(isOpenSuspensionItem);
  if (openItems.length > 0) {
    const distinctKinds = new Set(openItems.map((item) => normalizeKind(item.kind)));
    const count = openItems.length;

    if (distinctKinds.size > 1) {
      const primaryKind: RunInteractionKind = distinctKinds.has('APPROVAL')
        ? 'awaiting_approval'
        : distinctKinds.has('INPUT')
          ? 'awaiting_input'
          : 'waiting_children';
      return withOutcomeWarning({
        kind: primaryKind,
        isBlocked: true,
        blocksComposer: true,
        canCancel: true,
        headerLabel: `等待处理 · ${count} 项`,
        headerTitle: `挂起批次中有 ${count} 项混合待办事项需要处理`,
        sidebarLabel: `待处理 · ${count}`,
        composerBanner: `请处理上方 ${count} 项待办事项，完成后将继续执行`,
        composerPlaceholder: `请先处理上方 ${count} 项待办事项…`,
        pendingCount: count,
        tone: 'warning',
      });
    }

    const onlyKind = [...distinctKinds][0];
    if (onlyKind === 'INPUT') {
      return withOutcomeWarning({
        kind: 'awaiting_input',
        isBlocked: true,
        blocksComposer: true,
        canCancel: true,
        headerLabel: count > 1 ? `等待补充信息 · ${count}` : '等待补充信息',
        headerTitle: count > 1 ? `有 ${count} 项信息表单等待填写` : 'Agent 正在等待你补充表单信息',
        sidebarLabel: '待填写',
        composerBanner: '请填写上方表单，提交后将继续执行',
        composerPlaceholder: '请填写上方表单，提交后将继续执行…',
        pendingCount: count,
        tone: 'accent',
      });
    }

    if (onlyKind === 'CHILD_WAIT') {
      return withOutcomeWarning({
        kind: 'waiting_children',
        isBlocked: true,
        blocksComposer: true,
        canCancel: true,
        headerLabel: '等待子任务',
        headerTitle: '正在等待子任务返回结果',
        sidebarLabel: '审核中',
        composerBanner: '正在等待子任务返回结果',
        composerPlaceholder: '正在等待子任务返回结果…',
        pendingCount: count,
        tone: 'accent',
      });
    }

    if (onlyKind === 'EXTERNAL_CALL') {
      return withOutcomeWarning({
        kind: 'awaiting_input',
        isBlocked: true,
        blocksComposer: true,
        canCancel: true,
        headerLabel: count > 1 ? `等待客户端工具 · ${count}` : '等待客户端工具',
        headerTitle: count > 1 ? `有 ${count} 项客户端工具调用等待执行并回传` : '等待在浏览器中执行客户端工具并回传结果',
        sidebarLabel: '待回传',
        composerBanner: '请在上方卡片执行客户端工具并回传结果',
        composerPlaceholder: '请先在上方卡片执行客户端工具并回传结果…',
        pendingCount: count,
        tone: 'accent',
      });
    }

    return withOutcomeWarning({
      kind: 'awaiting_approval',
      isBlocked: true,
      blocksComposer: true,
      canCancel: true,
      headerLabel: count > 1 ? `等待审批 · ${count}` : '等待审批',
      headerTitle: count > 1 ? `有 ${count} 项受保护操作等待审批` : '受保护操作正在等待审批确认',
      sidebarLabel: '待审批',
      composerBanner: '请确认上方操作是否允许执行',
      composerPlaceholder: '请先确认上方操作是否允许执行，或取消本次运行…',
      pendingCount: count,
      tone: 'warning',
    });
  }

  // 3. Summary pending suspension count fallback (when full batch is not yet loaded).
  const summaryPendingCount = input.pendingSuspensionCount ?? 0;
  if (summaryPendingCount > 0) {
    return withOutcomeWarning({
      kind: 'awaiting_approval',
      isBlocked: true,
      blocksComposer: true,
      canCancel: true,
      headerLabel: summaryPendingCount > 1 ? `等待审批 · ${summaryPendingCount}` : '等待审批',
      headerTitle: `${summaryPendingCount} 项受保护操作等待审批`,
      sidebarLabel: '待审批',
      composerBanner: '请确认上方操作是否允许执行',
      composerPlaceholder: '请先确认上方操作是否允许执行，或取消本次运行…',
      pendingCount: summaryPendingCount,
      tone: 'warning',
    });
  }

  // 4. Bare suspended run (batch snapshot may still be loading).
  if (runState === 'SUSPENDED' || (Boolean(input.suspendedRunId) && !input.activeRunId)) {
    return withOutcomeWarning({
      kind: 'awaiting_approval',
      isBlocked: true,
      blocksComposer: true,
      canCancel: true,
      headerLabel: '等待审批',
      headerTitle: '运行已挂起，正在同步待处理项',
      sidebarLabel: '待审批',
      composerBanner: '请确认上方操作是否允许执行',
      composerPlaceholder: '请先确认上方操作是否允许执行，或取消本次运行…',
      pendingCount: 0,
      tone: 'warning',
    });
  }

  // 4.5. Cooperatively paused run (user can resume or cancel).
  if (runState === 'PAUSED') {
    return withOutcomeWarning({
      kind: 'paused',
      isBlocked: false,
      blocksComposer: true,
      canCancel: true,
      canPause: false,
      canResume: true,
      headerLabel: '已暂停',
      headerTitle: '运行已暂停，点击「继续」恢复执行，或取消本次运行',
      sidebarLabel: '已暂停',
      composerBanner: '运行已暂停，点击「继续」恢复执行',
      composerPlaceholder: '运行已暂停，点击「继续」恢复后可继续输入…',
      pendingCount: 0,
      tone: 'warning',
    });
  }

  // 4.6. Non-terminal cooperative cancellation requested (disable duplicate cancel spam until confirmed).
  if (runState === 'CANCEL_REQUESTED') {
    return withOutcomeWarning({
      kind: 'cancel_requested',
      isBlocked: false,
      blocksComposer: true,
      canCancel: false,
      headerLabel: '正在取消…',
      headerTitle: '已提交取消请求，正在等待当前操作安全收口',
      sidebarLabel: '取消中',
      composerBanner: '正在取消当前运行，请等待当前操作安全收口…',
      composerPlaceholder: '正在取消当前运行，完成后可继续输入…',
      pendingCount: 0,
      tone: 'warning',
    });
  }

  // 5. Active running state.
  if (input.isRunning || Boolean(input.activeRunId) || runState === 'RUNNING' || runState === 'ACCEPTED') {
    return withOutcomeWarning({
      kind: 'running',
      isBlocked: false,
      blocksComposer: false,
      canCancel: Boolean(input.activeRunId),
      canPause: true,
      canResume: false,
      headerLabel: '正在工作',
      headerTitle: 'Agent 正在执行当前运行',
      sidebarLabel: '正在工作',
      composerBanner: null,
      composerPlaceholder: '输入即时引导，当前工具轮结束后注入…',
      pendingCount: 0,
      tone: 'accent',
    });
  }

  // 6. Terminal states.
  if (runState === 'COMPLETED') {
    return withOutcomeWarning({
      kind: 'completed',
      isBlocked: false,
      blocksComposer: false,
      canCancel: false,
      headerLabel: '已完成',
      headerTitle: '最近一次运行已完成',
      sidebarLabel: '',
      composerBanner: null,
      composerPlaceholder: hasSession ? '输入消息，让 Ja 开始工作…' : '输入第一条消息，自动创建会话…',
      pendingCount: 0,
      tone: 'success',
    });
  }
  if (runState === 'FAILED') {
    return withOutcomeWarning({
      kind: 'failed',
      isBlocked: false,
      blocksComposer: false,
      canCancel: false,
      headerLabel: '运行失败',
      headerTitle: '最近一次运行未成功完成，可检查错误详情后重试',
      sidebarLabel: '失败',
      composerBanner: null,
      composerPlaceholder: hasSession ? '输入消息重试或调整指令…' : '输入第一条消息，自动创建会话…',
      pendingCount: 0,
      tone: 'danger',
    });
  }
  if (runState === 'CANCELLED') {
    return withOutcomeWarning({
      kind: 'cancelled',
      isBlocked: false,
      blocksComposer: false,
      canCancel: false,
      headerLabel: '已取消',
      headerTitle: '最近一次运行已取消',
      sidebarLabel: '已取消',
      composerBanner: null,
      composerPlaceholder: hasSession ? '输入消息，让 Ja 开始工作…' : '输入第一条消息，自动创建会话…',
      pendingCount: 0,
      tone: 'neutral',
    });
  }

  return withOutcomeWarning({
    kind: 'idle',
    isBlocked: false,
    blocksComposer: false,
    canCancel: false,
    headerLabel: '空闲',
    headerTitle: '当前没有执行中的运行',
    sidebarLabel: '',
    composerBanner: null,
    composerPlaceholder: hasSession ? '输入消息，让 Ja 开始工作…' : '输入第一条消息，自动创建会话…',
    pendingCount: 0,
    tone: 'neutral',
  });
}

/**
 * Shared mutation-eligibility guard used by ChatWorkspace, SessionTreePanel,
 * ContextBudgetMeter, and Composer so tree branching, compaction, and attachments
 * stay aligned and never fire doomed 409 conflicts during PAUSED or CANCEL_REQUESTED.
 *
 * @author kongweiguang
 */
export function canMutateSessionState(input: {
  isRunning: boolean;
  isPaused: boolean;
  isWaitingApproval: boolean;
  isCompacting: boolean;
  interactionKind: RunInteractionKind;
}): boolean {
  return !(
    input.isRunning
    || input.isPaused
    || input.isWaitingApproval
    || input.isCompacting
    || input.interactionKind === 'cancel_requested'
  );
}
