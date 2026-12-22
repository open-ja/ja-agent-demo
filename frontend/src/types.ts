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
  runState?: string | null;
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
  sessionId: string;
  task: string;
  backgroundSummary?: string;
  inheritContext?: boolean;
}

export interface ChildRun {
  childSessionId: string;
  childRunId: string;
  parentSessionId: string;
  parentRunId: string;
  title: string;
  state: string;
  turns: number;
  summary?: string | null;
  errorMessage?: string | null;
  durationMillis: number;
  createdAt: string;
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
  runState?: string | null;
  pendingApproval?: ApprovalBatch | null;
  messages: ChatMessage[];
  children?: ChildRun[];
  /** Authoritative SSE stream epoch for recovery; a mismatch against the stored cursor resets replay. */
  streamEpoch?: string | null;
  /** Operation key of the currently accepted submission, used to confirm ambiguous retries. */
  activeOperationKey?: string | null;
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
export type ConfigApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'demo-sim';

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
  errorMessage?: string;
}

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
}

export interface StartRunPayload {
  text?: string;
  operationKey?: string;
  outputContractId?: string;
  outputStrategy?: string;
  files?: File[];
}

export interface CompactionResult {
  compacted: boolean;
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

export interface StreamState {
  sessionId: string;
  runId: string;
  messages: ChatMessage[];
  currentMessageId: string | null;
  connection: ConnectionState;
  error: string | null;
  terminal?: boolean;
  /** Server boot/run epoch used to scope sequence deduplication across reconnects. */
  streamEpoch?: string | null;
  /** Highest applied SSE sequence within the current epoch. */
  lastSequence?: number;
  suspended?: boolean;
  pendingApproval?: ApprovalBatch | null;
  correctionStatus?: string | null;
  structuredOutput?: StructuredOutputResult | null;
  contextUsage?: SessionContextUsage | null;
  isCompacting?: boolean;
  compactingTrigger?: string | null;
  compactingTokensBefore?: number | null;
}

export interface AgentStreamEvent {
  type?: string;
  sequence?: number;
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
  errorMessage?: string;
  state?: string;
  batch?: ApprovalBatch;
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
  reason?: string;
  childSessionId?: string;
  childRunId?: string;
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
  [key: string]: unknown;
}
