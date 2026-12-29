import type {
  AgentConfig,
  CancelChildResponse,
  Capabilities,
  ChildRun,
  CompactRequest,
  CompactionResult,
  ConfigTestResult,
  ConfigUpdate,
  ConfigValidateRequest,
  ConfigValidateResult,
  McpServerCapability,
  ObservabilitySummary,
  OperationInfo,
  OutcomeDispositionRequest,
  OutputContract,
  ProblemDetail,
  ProfileSummary,
  RunAccepted,
  RunCommandRequest,
  RunCommandResponse,
  RunSnapshot,
  RuntimeDiagnostics,
  SessionContextUsage,
  SessionDetail,
  SessionSummary,
  SessionTree,
  SkillDetail,
  SpawnChildRequest,
  StartRunPayload,
  StructuredOutputResult,
  SuspensionStatusResponse,
  SuspensionSubmitRequest,
  SuspensionSubmitResponse,
  ToolOutputSlice,
  UnknownOutcome,
  WaitChildrenResponse,
} from '../types';
import { isAdmissionOutcomeUnknownError, isOutcomeUnknownError, isRetryableError } from './errorCodes.ts';
import {
  normalizeChildRun,
  normalizeCompactionResult,
  normalizeRunSnapshot,
  normalizeSessionDetail,
  normalizeSessionSummary,
  normalizeWaitChildrenResponse,
} from './wireNormalizers.ts';

const API_BASE = '/api/v1';

/** Deterministic client errors must stop SSE loops instead of reconnecting forever. */
const NON_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([400, 404, 410, 413, 415, 422]);

/**
 * Expose the shared retry classification so reconnect managers and SSE share one source of truth.
 * HTTP 409 is deliberately NOT in the static set: B0400 (RUN_OUTCOME_UNKNOWN) arrives as 409 but
 * is never retryable, while A0409 (approval conflict) is retryable only after a state refresh.
 * Callers must use `isRetryableError()` from errorCodes.ts for per-error classification.
 */
export function isNonRetryableStatus(status: number): boolean {
  return NON_RETRYABLE_STATUSES.has(status);
}

export class ApiError extends Error {
  readonly status: number;
  readonly problem?: ProblemDetail;
  /** RFC 7807 stable error code (`errorCode` preferred, legacy `code` fallback). */
  readonly errorCode?: string;
  /** Preserve backend RFC 7807 retry semantics so SSE loops stop on non-retryable 4xx. */
  readonly retryable?: boolean;

  constructor(message: string, status: number, problem?: ProblemDetail) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.problem = problem;
    this.errorCode = problem?.errorCode || problem?.code || undefined;
    // Respect explicit backend retryability metadata first; fall back to status-based defaults.
    // B0400 (RUN_OUTCOME_UNKNOWN) and C0409 (RUN_ADMISSION_OUTCOME_UNKNOWN) are forced non-retryable.
    if (isOutcomeUnknownError(this) || isAdmissionOutcomeUnknownError(this)) {
      this.retryable = false;
    } else if (typeof problem?.retryable === 'boolean') {
      this.retryable = problem.retryable;
    } else {
      this.retryable = isRetryableError(this);
    }
  }
}

async function readPayload(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Convert non-2xx responses without discarding RFC 7807 diagnostics. */
export async function responseToApiError(response: Response): Promise<ApiError> {
  const payload = await readPayload(response);
  const problem = payload && typeof payload === 'object' ? payload as ProblemDetail : undefined;
  const fallback = typeof payload === 'string' && payload ? payload : `请求失败（HTTP ${response.status}）`;
  const message = problem?.detail ?? problem?.title ?? fallback;
  return new ApiError(message, response.status, problem);
}

/** All business requests stay same-origin so the Vite proxy and production reverse proxy share one contract. */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const multipart = typeof FormData !== 'undefined' && init.body instanceof FormData;
  // Never set multipart Content-Type manually: the browser must add the boundary parameter.
  if (init.body && !multipart && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  headers.set('Accept', 'application/json');
  try {
    const response = await fetch(`${API_BASE}${path}`, { ...init, headers });
    if (!response.ok) throw await responseToApiError(response);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError('服务端返回了无效的响应格式', 0, {
        code: 'INVALID_JSON_RESPONSE',
        retryable: true,
      });
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const message = error instanceof Error ? error.message : '无法连接后端服务';
    throw new ApiError(message, 0, { code: 'NETWORK_ERROR', retryable: true });
  }
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/** MIME types the backend accepts; used to normalize File.type before multipart transport. */
const KNOWN_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

/**
 * Resolves the effective MIME type for transport. When the browser left `file.type` empty or
 * generic (`application/octet-stream`) but the extension maps to a known allowed type, we
 * reconstruct the File with the resolved MIME so backend content validation matches the
 * local preflight that already accepted the file.
 */
export function normalizeFileForTransport(file: File): File {
  const raw = (file.type || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (raw && raw !== 'application/octet-stream') return file;
  const name = (file.name || '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return file;
  const resolved = KNOWN_MIME_BY_EXTENSION[name.slice(dot + 1)];
  if (!resolved) return file;
  try {
    return new File([file], file.name, { type: resolved, lastModified: file.lastModified });
  } catch {
    return file;
  }
}

/** Select JSON vs multipart without changing the Ja 1.0.0 run start contract. */
function startRunRequest(sessionId: string, payload: StartRunPayload): Promise<RunAccepted> {
  const request: Record<string, unknown> = {};
  if (payload.text !== undefined) request.text = payload.text;
  if (payload.profileId !== undefined && payload.profileId.trim()) request.profileId = payload.profileId.trim();
  if (payload.operationKey !== undefined) request.operationKey = payload.operationKey;
  if (payload.mode !== undefined) request.mode = payload.mode;
  if (payload.outputMode !== undefined) request.outputMode = payload.outputMode;
  if (payload.outputContractId !== undefined) request.outputContractId = payload.outputContractId;
  if (payload.outputStrategy !== undefined) request.outputStrategy = payload.outputStrategy;
  if (payload.temperature !== undefined) request.temperature = payload.temperature;
  if (payload.maxTokens !== undefined) request.maxTokens = payload.maxTokens;
  if (payload.thinkingLevel !== undefined) request.thinkingLevel = payload.thinkingLevel;
  if (payload.drillOutcomeUnknown === true) request.drillOutcomeUnknown = true;

  const files = payload.files ?? [];
  const path = `/sessions/${segment(sessionId)}/runs`;
  if (files.length > 0) {
    const form = new FormData();
    form.append('request', new Blob([JSON.stringify(request)], { type: 'application/json' }));
    for (const file of files) {
      const normalized = normalizeFileForTransport(file);
      form.append('files', normalized, normalized.name);
    }
    return apiFetch<RunAccepted>(path, { method: 'POST', body: form });
  }
  return apiFetch<RunAccepted>(path, { method: 'POST', body: jsonBody(request) });
}

export const api = {
  health: () => apiFetch<Record<string, unknown>>('/health'),
  getConfig: () => apiFetch<AgentConfig>('/config'),
  updateConfig: (config: ConfigUpdate) => apiFetch<AgentConfig>('/config', {
    method: 'PUT',
    body: jsonBody(config),
  }),
  testConfig: () => apiFetch<ConfigTestResult>('/config/test', { method: 'POST' }),
  validateConfig: (config: ConfigValidateRequest) => apiFetch<ConfigValidateResult>('/config/validate', {
    method: 'POST',
    body: jsonBody(config),
  }),
  getCapabilities: () => apiFetch<Capabilities>('/capabilities'),
  getProfiles: () => apiFetch<ProfileSummary[]>('/profiles'),
  getRuntimeDiagnostics: () => apiFetch<RuntimeDiagnostics>('/runtime/diagnostics'),
  getMcpServers: () => apiFetch<McpServerCapability[]>('/mcp/servers'),
  refreshMcpServer: (serverId: string) =>
    apiFetch<McpServerCapability>(`/mcp/servers/${segment(serverId)}/refresh`, { method: 'POST' }),
  getSkill: (name: string) => apiFetch<SkillDetail>(`/skills/${segment(name)}`),
  getSessions: async () => {
    const result = await apiFetch<SessionSummary[]>('/sessions');
    return (Array.isArray(result) ? result : []).map(normalizeSessionSummary);
  },
  createSession: async (title?: string) => normalizeSessionSummary(await apiFetch<SessionSummary>('/sessions', {
    method: 'POST',
    body: jsonBody(title ? { title } : {}),
  })),
  renameSession: async (sessionId: string, title: string) => normalizeSessionSummary(await apiFetch<SessionSummary>(`/sessions/${segment(sessionId)}`, {
    method: 'PATCH',
    body: jsonBody({ title }),
  })),
  deleteSession: (sessionId: string) => apiFetch<void>(`/sessions/${segment(sessionId)}`, { method: 'DELETE' }),
  getSession: async (sessionId: string) => normalizeSessionDetail(await apiFetch<SessionDetail>(`/sessions/${segment(sessionId)}`)),
  getTree: (sessionId: string) => apiFetch<SessionTree>(`/sessions/${segment(sessionId)}/tree`),
  getSessionContext: (sessionId: string) => apiFetch<SessionContextUsage>(`/sessions/${segment(sessionId)}/context`),
  branchSession: async (sessionId: string, targetEntryId: string) => normalizeSessionDetail(await apiFetch<SessionDetail>(`/sessions/${segment(sessionId)}/branch`, {
    method: 'POST',
    body: jsonBody({ targetEntryId }),
  })),
  compactSession: async (sessionId: string, request?: CompactRequest) => normalizeCompactionResult(await apiFetch<CompactionResult>(`/sessions/${segment(sessionId)}/compact`, {
    method: 'POST',
    ...(request && (request.customInstructions !== undefined || request.operationKey !== undefined)
      ? { body: jsonBody(request) }
      : {}),
  })),
  createRun: (sessionId: string, text: string, operationKey: string) =>
    startRunRequest(sessionId, { text, operationKey }),
  startRun: (sessionId: string, payload: StartRunPayload) => startRunRequest(sessionId, payload),
  getRun: async (sessionId: string, runId: string) =>
    normalizeRunSnapshot(await apiFetch<RunSnapshot>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}`)),
  sendRunCommand: (sessionId: string, runId: string, command: RunCommandRequest) =>
    apiFetch<RunCommandResponse>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/commands`, {
      method: 'POST',
      body: jsonBody(command),
    }),
  pauseRun: (sessionId: string, runId: string, reason?: string) =>
    apiFetch<RunCommandResponse>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/pause`, {
      method: 'POST',
      body: jsonBody(reason ? { reason } : {}),
    }),
  resumeRun: (sessionId: string, runId: string, reason?: string) =>
    apiFetch<RunCommandResponse>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/resume`, {
      method: 'POST',
      body: jsonBody(reason ? { reason } : {}),
    }),
  getToolOutput: (
    sessionId: string,
    outputId: string,
    options?: { startLine?: number; maxLines?: number; query?: string },
  ) => {
    const params = new URLSearchParams();
    if (options?.startLine !== undefined) params.set('startLine', String(options.startLine));
    if (options?.maxLines !== undefined) params.set('maxLines', String(options.maxLines));
    if (options?.query && options.query.trim()) params.set('query', options.query.trim());
    const qs = params.toString();
    return apiFetch<ToolOutputSlice>(
      `/sessions/${segment(sessionId)}/tool-outputs/${segment(outputId)}${qs ? `?${qs}` : ''}`,
    );
  },
  getSuspension: (sessionId: string, runId: string) =>
    apiFetch<SuspensionStatusResponse>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/suspension`),
  submitSuspensionItem: (
    sessionId: string,
    runId: string,
    itemId: string,
    body: SuspensionSubmitRequest,
  ) =>
    apiFetch<SuspensionSubmitResponse>(
      `/sessions/${segment(sessionId)}/runs/${segment(runId)}/suspension/items/${segment(itemId)}`,
      { method: 'POST', body: jsonBody(body) },
    ),
  getUnknownOutcomes: (sessionId: string, runId: string) =>
    apiFetch<UnknownOutcome[]>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/outcomes`),
  resolveUnknownOutcome: async (
    sessionId: string,
    runId: string,
    intentId: string,
    body: OutcomeDispositionRequest,
  ) =>
    normalizeRunSnapshot(await apiFetch<RunSnapshot>(
      `/sessions/${segment(sessionId)}/runs/${segment(runId)}/outcomes/${segment(intentId)}`,
      { method: 'POST', body: jsonBody(body) },
    )),
  getRunOutput: (sessionId: string, runId: string) =>
    apiFetch<StructuredOutputResult | null>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/output`),
  listRunChildren: async (sessionId: string, runId: string) => {
    const result = await apiFetch<ChildRun[]>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/children`);
    return (Array.isArray(result) ? result : []).map(normalizeChildRun);
  },
  spawnRunChild: async (sessionId: string, runId: string, body: SpawnChildRequest) =>
    normalizeChildRun(await apiFetch<ChildRun>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/children`, {
      method: 'POST',
      body: jsonBody(body),
    })),
  waitRunChildren: async (
    sessionId: string,
    runId: string,
    timeoutSeconds = 30,
    requireAll = true,
    childRunIds?: string[],
  ) =>
    normalizeWaitChildrenResponse(
      await apiFetch<WaitChildrenResponse>(`/sessions/${segment(sessionId)}/runs/${segment(runId)}/children/wait`, {
        method: 'POST',
        body: jsonBody({
          timeoutSeconds,
          requireAll,
          ...(Array.isArray(childRunIds) && childRunIds.length > 0 ? { childRunIds } : {}),
        }),
      }),
    ),
  cancelRunChild: (sessionId: string, runId: string, childRunId: string) =>
    apiFetch<CancelChildResponse>(
      `/sessions/${segment(sessionId)}/runs/${segment(runId)}/children/${segment(childRunId)}/cancel`,
      { method: 'POST' },
    ),
  getOutputContracts: () => apiFetch<OutputContract[]>('/output-contracts'),
  getObservabilitySummary: (signal?: AbortSignal) => apiFetch<ObservabilitySummary>('/observability/summary', { signal }),
  attachmentPreviewUrl: (sessionId: string, attachmentId: string) =>
    `${API_BASE}/sessions/${segment(sessionId)}/attachments/${segment(attachmentId)}`,
  /**
   * Looks up a submission by its idempotency operation key. Returns null on 404 so the caller
   * can distinguish "not accepted" from "accepted" when recovering from an ambiguous failure.
   */
  lookupOperation: async (sessionId: string, operationKey: string): Promise<OperationInfo | null> => {
    try {
      return await apiFetch<OperationInfo>(
        `/sessions/${segment(sessionId)}/operations/${segment(operationKey)}`,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
};

export function errorTitle(error: unknown): string {
  if (error instanceof ApiError) {
    return error.problem?.title ?? (error.status ? `请求失败 · ${error.status}` : '连接失败');
  }
  return '操作失败';
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const instance = error.problem?.instance ? `（${error.problem.instance}）` : '';
    return `${error.message}${instance}`;
  }
  return error instanceof Error ? error.message : '发生未知错误，请重试';
}
