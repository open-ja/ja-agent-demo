export type InspectorTab = 'tree' | 'capabilities' | 'metrics' | 'settings';
export type ComposerMode = 'steer' | 'follow-up';
export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';

export type AttachmentModality = 'TEXT' | 'IMAGE' | 'PDF' | 'TEXT_DOCUMENT';

export interface AttachmentMeta {
  attachmentId: string;
  modality: AttachmentModality;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  previewUrl: string;
}

export interface DraftAttachment {
  id: string;
  file: File;
  name: string;
  mimeType: string;
  sizeBytes: number;
  modality: AttachmentModality;
  previewUrl?: string;
}

export interface AttachmentDraftController {
  /** Attachments staged for the active session draft. */
  attachments: DraftAttachment[];
  /** Sum of staged attachment sizes in bytes. */
  totalSizeBytes: number;
  /** Client-side validation messages for files rejected before upload. */
  errors: string[];
  /** Accepts picker, drop, or clipboard files after client-side validation. */
  addFiles: (files: FileList | File[]) => void;
  /** Removes one staged attachment and releases its object URL. */
  removeAttachment: (id: string) => void;
  /** Drops all staged attachments for the active session (after send or switch). */
  clearAttachments: () => void;
  /** Clears validation messages without touching staged files. */
  clearErrors: () => void;
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  version: number;
  tipEntryId: string | null;
  messageCount: number;
  activeRunId: string | null;
  suspendedRunId?: string | null;
  /** Most recent run ID in the session (including terminal runs) for authoritative snapshot loading. */
  latestRunId?: string | null;
  runState?: string | null;
  /** Canonical v1 field: total pending suspension items across APPROVAL/INPUT/CHILD_WAIT. */
  pendingSuspensionCount?: number;
  /** Normalized compatibility alias mirrored from `pendingSuspensionCount` at the API boundary. */
  pendingApprovalCount?: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Known tool lifecycle states include awaiting_approval, denied and expired. The three staged
 * template-literal members accept those exact statuses while keeping legacy exhaustive Record
 * maps in not-yet-updated components (ToolCallCard, owned by W4-07) compiling during Wave 4A.
 */
export type ToolCallStatus =
  | 'preparing'
  | 'pending'
  | 'running'
  | 'success'
  | 'error'
  | 'outcome_unknown'
  | 'awaiting_input'
  | 'waiting_child'
  | `awaiting_${string}`
  | `denied${string}`
  | `expired${string}`;

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'DENIED' | 'EXPIRED' | 'CANCELLED';
export type ApprovalDecision = 'APPROVE' | 'DENY';

/** Lifecycle state of an approval batch as projected by the backend. */
export type ApprovalBatchState = 'WAITING' | 'READY' | 'EXECUTING' | 'OUTCOME_UNKNOWN';

export interface ApprovalResolution {
  approvalId: string;
  decision: ApprovalDecision;
  decidedBy: string;
  reason?: string | null;
  decidedAt: string;
}

export interface ApprovalItem {
  approvalId: string;
  batchId: string;
  toolCallId: string;
  toolName: string;
  reason?: string | null;
  argumentSummary: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolution: ApprovalResolution | null;
}

export interface ApprovalBatch {
  batchId: string;
  runId: string;
  batchVersion: number;
  expectedSessionVersion: number;
  serverTime: string;
  approvals: ApprovalItem[];
  /** Authoritative lifecycle state; absent on older backends (treat as WAITING when items are pending). */
  state?: ApprovalBatchState;
}

export interface ApprovalStatusResponse {
  hasPending: boolean;
  batch: ApprovalBatch | null;
}

export interface ApprovalDecisionRequest {
  expectedSessionVersion: number;
  decision: ApprovalDecision;
  reason?: string;
}

export interface ApprovalDecisionResponse {
  runId: string;
  batchId: string;
  state: string;
  batchVersion: number;
  remaining: number;
  resumed: boolean;
  streamEpoch: string;
  batch: ApprovalBatch | null;
}

export interface OutputContract {
  id: string;
  name: string;
  description: string;
  strategy: string;
  maxCorrectionAttempts: number;
  schema: Record<string, unknown>;
}

export interface StructuredOutputResult {
  runId: string;
  contractId: string;
  contractName: string;
  strategyUsed: string;
  correctionAttempts: number;
  valid: boolean;
  value: Record<string, unknown> | null;
  schema: Record<string, unknown> | null;
  rawJson: string | null;
  /** Validation violation messages when `valid === false`; surfaced so users see why it failed. */
  violations?: string[] | null;
  /** Entry ID of the final assistant message this output belongs to (durable backend projection). */
  finalEntryId?: string | null;
}

export interface SpawnChildRequest {
  sessionId?: string;
  task: string;
  profileId?: string;
  backgroundSummary?: string;
  inheritContext?: boolean;
  outputContractId?: string;
}

export interface ChildRun {
  childSessionId: string;
  childRunId: string;
  parentSessionId: string;
  parentRunId: string;
  profileId?: string | null;
  title: string;
  state: string;
  turns?: number;
  summary?: string | null;
  errorMessage?: string | null;
  durationMillis: number;
  createdAt: string;
}

export interface ChildOutcome {
  childRunId: string;
  childSessionId?: string | null;
  state: string;
  /** Canonical v1 backend field returned by POST .../children/wait. */
  summaryText?: string | null;
  /** Normalized alias mirrored from `summaryText` at the API boundary. */
  summary?: string | null;
  errorMessage?: string | null;
  durationMillis?: number;
}

export interface WaitChildrenResponse {
  timedOut: boolean;
  outcomes: ChildOutcome[];
}

export interface CancelChildResponse {
  childRunId: string;
  state: string;
  cancelled: boolean;
  newlyRequested?: boolean;
  terminal?: boolean;
}

/** Ja 1.0.0 role profile budget summary returned by GET /api/v1/profiles. */
export interface ProfileBudgetSummary {
  maxModelCalls: number | null;
  maxToolCalls: number | null;
  maxTotalTokens: number | null;
  maxWallTimeSeconds: number | null;
  maxCostAmount: number | string | null;
  maxCostCurrency: string | null;
}

/** Ja 1.0.0 registered agent profile returned by GET /api/v1/profiles. */
export interface ProfileSummary {
  id: string;
  displayName: string;
  description: string;
  defaultModel: string | null;
  candidateModels: string[];
  allowedTools: string[];
  mcpServerIds: string[];
  defaultOutputContractId: string | null;
  thinkingLevel: string | null;
  budgetSummary: ProfileBudgetSummary | null;
}

/** Ja 1.0.0 per-run resource budget view (strictly separate from ContextUsageView). */
export interface RunBudgetView {
  maxModelCalls: number | null;
  maxToolCalls: number | null;
  maxTotalTokens: number | null;
  maxWallTimeSeconds: number | null;
  maxCostAmount: number | string | null;
  maxCostCurrency: string | null;
  usedModelCalls: number;
  usedToolCalls: number;
  usedInputTokens: number;
  usedOutputTokens: number;
  usedTotalTokens: number;
  elapsedMillis: number;
  estimatedCostAmount: number | string | null;
  estimatedCostCurrency: string | null;
  /** Completed or active conversation turn count when provided by AgentEventWireCodec accounting. */
  turnCount?: number | null;
  unknownUsagePresent: boolean;
  exhausted: boolean;
}

/** Ja 1.0.0 loop guard intervention notice attached to the triggering turn. */
export interface LoopGuardNotice {
  turnIndex: number;
  kind: string;
  reason: string;
  action: string;
  at: string;
}

export type SuspensionItemKind = 'APPROVAL' | 'INPUT' | 'CHILD_WAIT' | 'EXTERNAL_CALL';

export interface SuspensionExternalCallPayload {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  executionTarget: string;
}

export interface ToolOutputSlice {
  outputId: string;
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  totalBytes: number;
  truncated: boolean;
  totalMatches: number;
}

export interface GuardrailNotice {
  stage: string;
  guardrailName: string;
  action: string;
  reason: string;
  excerpt?: string | null;
  at: string;
}

export interface SubRunLiveEvent {
  childSessionId: string;
  childRunId: string;
  eventType: string;
  summary: string;
  at: string;
}

export interface SuspensionApprovalPayload {
  toolCallId: string;
  toolName: string;
  argumentSummary: Record<string, unknown>;
  reason?: string | null;
}

export interface SuspensionInputPayload {
  title: string;
  description?: string | null;
  schema: Record<string, unknown>;
}

export interface SuspensionChildWaitPayload {
  childRunIds: string[];
  requireAll: boolean;
  timeoutSeconds: number;
}

/** Ja 1.0.0 unified suspension item covering approvals, ask_user forms, read-only child waits, and external tool calls. */
export interface SuspensionItem {
  itemId: string;
  callIndex: number;
  intentId?: string | null;
  kind: SuspensionItemKind;
  state: string;
  expiresAt?: string | null;
  answeredBy?: string | null;
  answeredAt?: string | null;
  approval?: SuspensionApprovalPayload | null;
  input?: SuspensionInputPayload | null;
  childWait?: SuspensionChildWaitPayload | null;
  externalCall?: SuspensionExternalCallPayload | null;
  answer?: Record<string, unknown> | null;
}

/** Ja 1.0.0 unified suspension batch replacing legacy ApprovalBatchView shims. */
export interface SuspensionBatch {
  batchId: string;
  runId: string;
  revision: number;
  state: string;
  createdAt: string;
  readyAt?: string | null;
  serverTime: string;
  items: SuspensionItem[];
}

export interface SuspensionStatusResponse {
  hasOpen: boolean;
  batch: SuspensionBatch | null;
}

export interface SuspensionSubmitRequest {
  batchId: string;
  expectedRevision: number;
  operationKey: string;
  decision?: ApprovalDecision;
  reason?: string;
  values?: Record<string, unknown>;
  externalContent?: string;
  externalIsError?: boolean;
  externalDetails?: Record<string, unknown>;
}

export interface SuspensionSubmitResponse {
  runId?: string;
  batchId?: string;
  itemId?: string;
  state?: string;
  batchState?: string;
  itemState?: string;
  revision?: number;
  becameReady?: boolean;
  resumed?: boolean;
  streamEpoch?: string | null;
  batch?: SuspensionBatch | null;
  snapshot?: RunSnapshot | null;
}

export type OutcomeDisposition =
  | 'CONFIRM_SUCCEEDED'
  | 'CONFIRM_FAILED'
  | 'AUTHORIZE_RETRY'
  | 'TERMINATE_RUN';

export interface RefundLedgerRecord {
  refundId: string;
  orderId: string;
  amount: string | number;
  reason?: string | null;
  executionKey: string;
  refundedAt: string;
}

/** Ja 1.0.0 durable unknown side-effect record awaiting explicit operator reconciliation. */
export interface UnknownOutcome {
  intentId: string;
  batchId: string;
  callIndex: number;
  toolCallId: string;
  toolName: string;
  executionKey: string;
  state: string;
  revision: number;
  attempt: number;
  argumentSummary?: Record<string, unknown> | null;
  ledgerRecord?: RefundLedgerRecord | null;
  reconciliationHint?: string | null;
}

export interface OutcomeDispositionRequest {
  batchId: string;
  callIndex: number;
  expectedRevision: number;
  disposition: OutcomeDisposition;
  reason: string;
  operationKey: string;
  confirmedResultText?: string;
}

export type RunCommandType = 'STEER' | 'FOLLOW_UP' | 'CANCEL' | 'PAUSE' | 'RESUME';

export interface RunCommandRequest {
  type: RunCommandType;
  text?: string;
  reason?: string;
  operationKey?: string;
}

export interface RunCommandResponse {
  sessionId: string;
  runId: string;
  command: RunCommandType;
  accepted: boolean;
  state: string;
  newlyRequested?: boolean;
  terminal?: boolean;
}

/** Ja 1.0.0 authoritative run snapshot returned by GET /api/v1/sessions/{sid}/runs/{rid}. */
export interface RunSnapshot {
  sessionId: string;
  runId: string;
  state: string;
  phase: string | null;
  revision: number;
  profileId: string | null;
  model: string | null;
  streamEpoch: string | null;
  lastCursor: string | number | null;
  activeTurn: number;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  budget: RunBudgetView | null;
  contextUsage: SessionContextUsage | null;
  suspension: SuspensionBatch | null;
  children: ChildRun[];
  unknownOutcomes: UnknownOutcome[];
  output: StructuredOutputResult | null;
  loopGuardNotices: LoopGuardNotice[];
  guardrailNotices?: GuardrailNotice[];
  forwardedSubRunEvents?: SubRunLiveEvent[];
  /** True only for a client-created placeholder awaiting an authoritative server snapshot. */
  isSynthetic?: boolean;
}

export interface RuntimeValidationIssue {
  severity?: string;
  code?: string;
  field?: string;
  message?: string;
  suggestion?: string;
}

export interface RuntimeDiagnostics {
  status?: string;
  healthy?: boolean;
  version?: string;
  runtimeVersion?: string;
  frameworkVersion?: string;
  activeModel?: string;
  provider?: string;
  mode?: string;
  profileCount?: number;
  toolCount?: number;
  mcpServerCount?: number;
  validationIssues: Array<string | RuntimeValidationIssue>;
  details?: Record<string, unknown>;
}

export interface TokenMetrics {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
}

export interface ToolMetrics {
  success: number;
  error: number;
  denied: number;
}

export interface ApprovalMetrics {
  requested: number;
  approved: number;
  denied: number;
  expired: number;
  avgWaitMs: number;
}

export interface SubRunMetrics {
  total: number;
  completed: number;
  failed: number;
  cancelled: number;
}

export interface ObservabilitySummary {
  available: boolean;
  capturedAt: string;
  activeRuns: number;
  waitingRuns: number;
  completedRuns: number;
  failedRuns: number;
  cancelledRuns: number;
  unknownOutcomeRuns?: number;
  totalEstimatedCost?: number | string | null;
  totalEstimatedCostCurrency?: string | null;
  modelCalls: number;
  modelAvgLatencyMs: number;
  modelP95LatencyMs: number;
  tokens: TokenMetrics;
  tools: ToolMetrics;
  approvals: ApprovalMetrics;
  outputCorrections: number;
  subRuns: SubRunMetrics;
  recentLatenciesMs: number[];
  compactionsTotal?: number;
  compactionTokensSaved?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments?: unknown;
  status?: ToolCallStatus;
  result?: unknown;
  progress?: string;
  durationMillis?: number;
  isError?: boolean;
  startedAt?: number;
  approvalId?: string;
  approvalStatus?: ApprovalStatus;
  intentId?: string;
  batchId?: string;
  callIndex?: number;
  executionKey?: string;
}

export type ContextEstimateSource = 'HEURISTIC' | 'CALIBRATED' | 'PROVIDER_PLUS_DELTA';

export type CompactionSkipReason =
  | 'DISABLED'
  | 'BELOW_THRESHOLD'
  | 'NOTHING_TO_COMPACT'
  | 'NO_SAFE_BOUNDARY'
  | 'ALREADY_COMPACTED'
  | 'NO_TOKEN_GAIN';

export type ContextSummaryMode = 'auto' | 'model' | 'deterministic';

/** Normalizes arbitrary backend summary mode values into the strict frontend union. */
export function normalizeContextSummaryMode(value: unknown): ContextSummaryMode {
  if (typeof value !== 'string') return 'auto';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'model') return 'model';
  if (normalized === 'deterministic') return 'deterministic';
  return 'auto';
}

export interface SessionContextUsage {
  systemTokens: number;
  toolSchemaTokens: number;
  responseSchemaTokens: number;
  conversationTokens: number;
  toolObservationTokens: number;
  attachmentTokens: number;
  effectiveInputTokens: number;
  inputLimitTokens: number;
  triggerTokens: number;
  targetTokens: number;
  contextWindowTokens: number;
  outputReserveTokens: number;
  utilizationRatio: number;
  estimateSource: ContextEstimateSource;
  latestCompactionEntryId: string | null;
  compactionCount: number;
  autoCompactEnabled: boolean;
  summaryMode: string;
  activeMessageCount: number;
  compactedMessageCount: number;
}

export interface CompactRequest {
  customInstructions?: string;
  operationKey?: string;
}

export interface Compaction {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  tokensAfter: number;
  trigger?: string | null;
  strategy?: string | null;
  splitTurn?: boolean | null;
  removedMessages?: number | null;
  retainedMessages?: number | null;
  durationMillis?: number | null;
  customInstructions?: string | null;
}

export interface ChatMessage {
  entryId: string;
  parentId: string | null;
  type: string;
  role: string;
  text: string | null;
  thinking?: string | null;
  toolCalls?: ToolCall[];
  attachments?: AttachmentMeta[];
  toolCallId?: string | null;
  toolName?: string | null;
  isError?: boolean;
  durationMillis?: number;
  compaction?: Compaction | null;
  structuredOutput?: StructuredOutputResult | null;
  createdAt: string;
  pending?: boolean;
  streaming?: boolean;
}

export interface SessionDetail {
  sessionId: string;
  title: string;
  version: number;
  tipEntryId: string | null;
  activeRunId: string | null;
  suspendedRunId?: string | null;
  /** Most recent run ID in the session (including terminal runs) for authoritative snapshot loading. */
  latestRunId?: string | null;
  runState?: string | null;
  /** Canonical v1 unified suspension batch returned on GET /api/v1/sessions/{sid}. */
  suspension?: SuspensionBatch | null;
  pendingApproval?: ApprovalBatch | null;
  messages: ChatMessage[];
  children?: ChildRun[];
  /** Authoritative SSE stream epoch for recovery; a mismatch against the stored cursor resets replay. */
  streamEpoch?: string | null;
  /** Total number of nodes in the session tree (messages + tool calls + branches). */
  nodeCount?: number;
  /**
   * Backend-provided eligible parent run ID for manual delegation: the active/suspended/latest
   * non-cancelled run ID in the session. `null` only when the session has zero runs. Never
   * infer this from `children[last]` — that can attach to a stale historical parent (P1-04).
   */
  eligibleParentRunId?: string | null;
  /**
   * Authoritative flag: true when the session has at least one run (any state, including
   * cancelled). Used to distinguish "all runs cancelled" from "never started a conversation"
   * in the delegation-disabled tooltip (DEMO-FRONTEND-R3 Fix 1).
   */
  hasRuns?: boolean;
}

/** Response from GET /sessions/{sessionId}/operations/{operationKey}. */
export interface OperationInfo {
  operationKey: string;
  runId: string;
  state: string;
  streamEpoch?: string | null;
}

export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  revision: number;
  type: string;
  role: string;
  preview: string;
  onActivePath: boolean;
  createdAt: string;
}

export interface SessionTree {
  sessionId: string;
  tipEntryId: string | null;
  nodes: SessionTreeNode[];
}

export type ConfigMode = 'live' | 'demo';
export type AuthenticationMode = 'API_KEY' | 'ANONYMOUS';

/** Normalizes backend authentication mode values into the strict frontend union. */
export function normalizeAuthenticationMode(value: unknown): AuthenticationMode {
  return typeof value === 'string' && value.trim().toUpperCase() === 'ANONYMOUS'
    ? 'ANONYMOUS'
    : 'API_KEY';
}

export interface ConfigValidateResult {
  valid: boolean;
  resolvedEndpoint: string | null;
  normalizedOrigin: string | null;
  authenticationMode: AuthenticationMode;
  error: string | null;
}

/** Connection-only subset sent to `POST /api/v1/config/validate`. */
export type ConfigValidateRequest = Pick<
  ConfigUpdate,
  'mode' | 'provider' | 'api' | 'model' | 'endpoint' | 'authenticationMode'
>;

export type ConfigApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-gemini'
  | 'demo-sim';

/** Normalizes Gemini wire aliases (`google_gemini` / `google-gemini`) to the canonical UI value. */
export function normalizeConfigApi(value: unknown): ConfigApi {
  if (typeof value !== 'string') return 'openai-completions';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'google_gemini' || normalized === 'google-gemini' || normalized === 'gemini') {
    return 'google-gemini';
  }
  if (normalized === 'openai-responses' || normalized === 'openai_responses') return 'openai-responses';
  if (normalized === 'anthropic-messages' || normalized === 'anthropic_messages') return 'anthropic-messages';
  if (normalized === 'demo-sim' || normalized === 'demo_sim') return 'demo-sim';
  return 'openai-completions';
}

/** Strict tool-execution mode union — invalid/unknown API values normalize safely to PARALLEL. */
export type ToolExecutionMode = 'PARALLEL' | 'SEQUENTIAL';

/** Normalizes an arbitrary API value into the strict ToolExecutionMode union (default PARALLEL). */
export function normalizeToolExecutionMode(value: unknown): ToolExecutionMode {
  return typeof value === 'string' && value.trim().toUpperCase() === 'SEQUENTIAL' ? 'SEQUENTIAL' : 'PARALLEL';
}

export type ModelModality = 'TEXT' | 'IMAGE' | 'PDF' | 'TEXT_DOCUMENT';

export interface ModelCapabilities {
  tools: boolean;
  nativeJsonSchema: boolean;
  nativeJsonSchemaWithTools: boolean;
  namedToolChoice: boolean;
  inputModalities: ModelModality[];
  allowedMimeTypes: string[];
  maxFileBytes: number;
  maxRequestBytes: number;
  maxAttachmentsPerMessage: number;
  maxAttachmentsPerRequest: number;
}

export interface AgentConfig {
  mode: ConfigMode;
  provider: string;
  api: ConfigApi;
  model: string;
  endpoint: string;
  hasApiKey: boolean;
  apiKeySource: string;
  apiKeyMask: string;
  authenticationMode?: AuthenticationMode;
  thinkingLevel: string;
  systemPrompt: string;
  toolExecutionMode: ToolExecutionMode;
  maxTurns: number;
  modelCapabilities?: ModelCapabilities;
  autoCompactEnabled?: boolean;
  contextWindowTokens?: number;
  outputReserveTokens?: number;
  autoCompactThreshold?: number;
  keepRecentTokens?: number;
  keepRecentTurns?: number;
  summaryMode?: ContextSummaryMode;
  observationPruningEnabled?: boolean;
  overflowRecoveryEnabled?: boolean;
}

export interface ConfigUpdate {
  mode: ConfigMode;
  provider: string;
  api: ConfigApi;
  model: string;
  endpoint: string;
  thinkingLevel: string;
  systemPrompt: string;
  toolExecutionMode: ToolExecutionMode;
  maxTurns: number;
  apiKey?: string;
  clearApiKey?: boolean;
  authenticationMode?: AuthenticationMode;
  autoCompactEnabled?: boolean;
  contextWindowTokens?: number;
  outputReserveTokens?: number;
  autoCompactThreshold?: number;
  keepRecentTokens?: number;
  keepRecentTurns?: number;
  summaryMode?: ContextSummaryMode;
  observationPruningEnabled?: boolean;
  overflowRecoveryEnabled?: boolean;
}

export interface ConfigTestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  reply: string;
  error?: string;
}

export interface ToolCapability {
  name: string;
  description: string;
  readOnly: boolean;
  concurrencySafe: boolean;
  requiresApproval: boolean;
  inputSchema: unknown;
}

export interface SkillCapability {
  name: string;
  description: string;
  sourceId: string;
  tags: string[];
}

export interface McpServerCapability {
  serverId: string;
  endpoint: string;
  available: boolean;
  toolCount: number;
  version?: string | null;
  errorMessage?: string;
}

export type McpCapability = McpServerCapability;

export interface Capabilities {
  tools: ToolCapability[];
  skills: SkillCapability[];
  mcpServers: McpServerCapability[];
  outputContracts?: OutputContract[];
  modelCapabilities?: ModelCapabilities;
}

export interface SkillDetail {
  name: string;
  description: string;
  tags: string[];
  body: string;
}

export interface RunAccepted {
  runId: string;
  sessionId: string;
  state: string;
  streamEpoch?: string | null;
  cursor?: string | number | null;
  operationKey?: string | null;
  profileId?: string | null;
}

export type OutputMode = 'PROFILE_DEFAULT' | 'NONE' | 'CONTRACT';
export type OutputStrategy = 'AUTO' | 'NATIVE_JSON_SCHEMA' | 'TOOL_FALLBACK';

export interface StartRunPayload {
  text?: string;
  profileId?: string;
  operationKey?: string;
  mode?: 'start' | 'steer' | 'follow-up';
  outputMode?: OutputMode;
  outputContractId?: string;
  outputStrategy?: OutputStrategy | string;
  temperature?: number;
  maxTokens?: number;
  thinkingLevel?: string;
  drillOutcomeUnknown?: boolean;
  files?: File[];
}

export type CompactionStatus = 'APPLIED' | 'SKIPPED' | 'FAILED' | 'CANCELLED';

export interface CompactionResult {
  compacted: boolean;
  status?: CompactionStatus;
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
  entryId?: string | null;
  firstKeptEntryId?: string | null;
  reason?: string | null;
  skipReason?: CompactionSkipReason | null;
  trigger?: string | null;
  strategy?: string | null;
  splitTurn?: boolean | null;
  removedMessages?: number | null;
  retainedMessages?: number | null;
  savedTokens?: number | null;
  durationMillis?: number | null;
}

export interface CompactOutcome {
  ok: boolean;
  status: CompactionStatus;
  message?: string;
  result?: CompactionResult;
}

/** Explicitly opened internal child session kept isolated from main session-catalog refreshes. */
export interface OpenedChildSession {
  childSessionId: string;
  parentSessionId: string;
  parentRunId: string;
}

/** Pending run-admission reconciliation state (strictly separate from tool OUTCOME_UNKNOWN / B0400). */
export interface PendingAdmissionRecovery {
  sessionId: string;
  operationKey: string;
  text: string;
  source: 'composer' | 'shortcut';
  errorMessage: string;
  lastCheckedAt: string | null;
  status: 'PENDING_CHECK' | 'CHECKING' | 'NOT_FOUND_UNCERTAIN';
  /** Captured composer draft revision at submission time so manual reconciliation settles safely. */
  submittedRevision?: number;
  /** Captured staged attachment IDs at submission time so manual reconciliation removes only consumed files. */
  submittedAttachmentIds?: string[];
  /** Content-based submission fingerprint preserved across reload recovery. */
  fingerprint?: string;
  /** Optional output contract ID captured at submission time. */
  contractId?: string | null;
}

/** Sanitized persistent failure explanation retained across history refreshes until dismissed or replaced. */
export interface TerminalFailure {
  runId: string;
  errorCode: string | null;
  errorMessage: string;
  at: string;
}

export interface StreamState {
  sessionId: string;
  runId: string;
  messages: ChatMessage[];
  currentMessageId: string | null;
  connection: ConnectionState;
  error: string | null;
  /** True only for confirmed business terminal run states (`COMPLETED`/`FAILED`/`CANCELLED`). */
  terminal?: boolean;
  /** True when SSE retries/gap recovery are exhausted while the backend run may still be active. */
  transportExhausted?: boolean;
  /** Server boot/run epoch used to scope sequence deduplication across reconnects. */
  streamEpoch?: string | null;
  /** Highest applied SSE sequence within the current epoch. */
  lastSequence?: number;
  /** Projected history dual-cursor token (`journalCursor:epoch:liveSeq`) for message deduplication. */
  lastCursor?: string | null;
  /** Highest received/acknowledged transport dual-cursor token for SSE reconnect `afterCursor`. */
  transportCursor?: string | null;
  /** True when the server signaled a replay gap and a full snapshot resync is pending. */
  streamGap?: boolean;
  suspended?: boolean;
  pendingApproval?: ApprovalBatch | null;
  suspension?: SuspensionBatch | null;
  budget?: RunBudgetView | null;
  unknownOutcomes?: UnknownOutcome[];
  loopGuardNotices?: LoopGuardNotice[];
  guardrailNotices?: GuardrailNotice[];
  forwardedSubRunEvents?: SubRunLiveEvent[];
  phase?: string | null;
  activeTurn?: number;
  revision?: number;
  correctionStatus?: string | null;
  structuredOutput?: StructuredOutputResult | null;
  contextUsage?: SessionContextUsage | null;
  isCompacting?: boolean;
  compactingTrigger?: string | null;
  compactingTokensBefore?: number | null;
}

/** Origin discriminator indicating whether a streamed event came from durable replay or live execution. */
export type DeliveryMode = 'REPLAY' | 'LIVE';

export interface AgentStreamEvent {
  type?: string;
  deliveryMode?: DeliveryMode;
  sequence?: number;
  cursor?: string | number;
  revision?: number;
  phase?: string;
  timestamp?: string;
  sessionId?: string;
  runId?: string;
  streamEpoch?: string;
  deltaType?: string;
  delta?: string;
  text?: string;
  messageType?: string;
  toolCallId?: string;
  toolName?: string;
  intentId?: string;
  callIndex?: number;
  arguments?: unknown;
  details?: unknown;
  isError?: boolean;
  durationMillis?: number;
  summary?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  savedTokens?: number;
  firstKeptEntryId?: string;
  entryId?: string;
  trigger?: string;
  recoverable?: boolean;
  error?: string;
  errorCode?: string;
  errorMessage?: string;
  state?: string;
  batch?: ApprovalBatch;
  suspension?: SuspensionBatch;
  budget?: RunBudgetView;
  notice?: LoopGuardNotice;
  unknownOutcome?: UnknownOutcome;
  approval?: ApprovalItem;
  batchVersion?: number;
  batchId?: string;
  turnIndex?: number;
  attempt?: number;
  provider?: string;
  api?: string;
  model?: string;
  usage?: Record<string, unknown> | null;
  durationMs?: number;
  outcome?: string;
  strategy?: string;
  kind?: string;
  action?: string;
  reason?: string;
  at?: string;
  stage?: string;
  guardrailName?: string;
  excerpt?: string | null;
  eventType?: string;
  guardrailNotice?: GuardrailNotice;
  subRunLiveEvent?: SubRunLiveEvent;
  childSessionId?: string;
  childRunId?: string;
  /** True when the decoded frame originated from an ID-only or sparse journal replay requiring RunSnapshot resync. */
  requiresSnapshotResync?: boolean;
  /** Normalized single item emitted by `suspension.item_resolved`. */
  suspensionItem?: SuspensionItem;
  /** Monotonic batch revision emitted alongside `suspension.item_resolved`. */
  batchRevision?: number;
  /** Operator disposition emitted by `tool.outcome_resolved`. */
  disposition?: string;
  /** Actor identifier emitted by `tool.outcome_resolved`. */
  actor?: string;
  /** Tool idempotency execution key emitted by `tool.execution_*` / `tool.outcome_unknown`. */
  executionKey?: string;
  /** Terminal state string emitted by `sub_run.ended` or `run.failed`. */
  terminalState?: string;
  journalCursor?: number;
  liveSequence?: number;
  milestone?: boolean;
  structuredOutput?: StructuredOutputResult | null;
  [key: string]: unknown;
}

export interface ProblemDetail {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  retryable?: boolean;
  code?: string;
  errorCode?: string;
  requestId?: string;
  guardrail?: {
    stage?: string;
    action?: string;
    guardrailName?: string;
  };
  [key: string]: unknown;
}
