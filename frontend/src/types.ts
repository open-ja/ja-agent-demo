export type InspectorTab = 'tree' | 'capabilities' | 'settings';
export type ComposerMode = 'steer' | 'follow-up';
export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'error';

export interface SessionSummary {
  sessionId: string;
  title: string;
  version: number;
  tipEntryId: string | null;
  messageCount: number;
  activeRunId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ToolCallStatus = 'preparing' | 'pending' | 'running' | 'success' | 'error';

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
}

export interface Compaction {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  tokensAfter: number;
}

export interface ChatMessage {
  entryId: string;
  parentId: string | null;
  type: string;
  role: string;
  text: string | null;
  thinking?: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string | null;
  toolName?: string | null;
  isError?: boolean;
  durationMillis?: number;
  compaction?: Compaction | null;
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
  messages: ChatMessage[];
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
  toolExecutionMode: string;
  maxTurns: number;
}

export interface ConfigUpdate {
  mode: ConfigMode;
  provider: string;
  api: ConfigApi;
  model: string;
  endpoint: string;
  thinkingLevel: string;
  systemPrompt: string;
  toolExecutionMode: string;
  maxTurns: number;
  apiKey?: string;
  clearApiKey?: boolean;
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
}

export interface CompactionResult {
  compacted: boolean;
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
}

export interface StreamState {
  sessionId: string;
  runId: string;
  messages: ChatMessage[];
  currentMessageId: string | null;
  connection: ConnectionState;
  error: string | null;
  terminal?: boolean;
}

export interface AgentStreamEvent {
  type?: string;
  sequence?: number;
  timestamp?: string;
  sessionId?: string;
  runId?: string;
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
  firstKeptEntryId?: string;
  error?: string;
  errorMessage?: string;
  state?: string;
  [key: string]: unknown;
}

export interface ProblemDetail {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  retryable?: boolean;
  [key: string]: unknown;
}
