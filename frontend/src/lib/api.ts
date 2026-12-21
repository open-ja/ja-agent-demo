import type {
  AgentConfig,
  Capabilities,
  CompactionResult,
  ConfigTestResult,
  ConfigUpdate,
  ProblemDetail,
  RunAccepted,
  SessionDetail,
  SessionSummary,
  SessionTree,
  SkillDetail,
} from '../types';

const API_BASE = '/api/v1';

export class ApiError extends Error {
  readonly status: number;
  readonly problem?: ProblemDetail;
  /** Preserve backend RFC 7807 retry semantics so SSE loops stop on non-retryable 4xx. */
  readonly retryable?: boolean;

  constructor(message: string, status: number, problem?: ProblemDetail) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.problem = problem;
    this.retryable = typeof problem?.retryable === 'boolean' ? problem.retryable : undefined;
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
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  headers.set('Accept', 'application/json');
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...init, headers });
  } catch (error) {
    throw new ApiError(error instanceof Error ? error.message : '无法连接后端服务', 0);
  }
  if (!response.ok) throw await responseToApiError(response);
  return await readPayload(response) as T;
}

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

export const api = {
  health: () => apiFetch<Record<string, unknown>>('/health'),
  getConfig: () => apiFetch<AgentConfig>('/config'),
  updateConfig: (config: ConfigUpdate) => apiFetch<AgentConfig>('/config', {
    method: 'PUT',
    body: jsonBody(config),
  }),
  testConfig: () => apiFetch<ConfigTestResult>('/config/test', { method: 'POST' }),
  getCapabilities: () => apiFetch<Capabilities>('/capabilities'),
  getSkill: (name: string) => apiFetch<SkillDetail>(`/skills/${segment(name)}`),
  getSessions: () => apiFetch<SessionSummary[]>('/sessions'),
  createSession: (title?: string) => apiFetch<SessionSummary>('/sessions', {
    method: 'POST',
    body: jsonBody(title ? { title } : {}),
  }),
  renameSession: (sessionId: string, title: string) => apiFetch<SessionSummary>(`/sessions/${segment(sessionId)}`, {
    method: 'PATCH',
    body: jsonBody({ title }),
  }),
  deleteSession: (sessionId: string) => apiFetch<void>(`/sessions/${segment(sessionId)}`, { method: 'DELETE' }),
  getSession: (sessionId: string) => apiFetch<SessionDetail>(`/sessions/${segment(sessionId)}`),
  getTree: (sessionId: string) => apiFetch<SessionTree>(`/sessions/${segment(sessionId)}/tree`),
  branchSession: (sessionId: string, targetEntryId: string) => apiFetch<SessionDetail>(`/sessions/${segment(sessionId)}/branch`, {
    method: 'POST',
    body: jsonBody({ targetEntryId }),
  }),
  compactSession: (sessionId: string) => apiFetch<CompactionResult>(`/sessions/${segment(sessionId)}/compact`, { method: 'POST' }),
  createRun: (sessionId: string, text: string, operationKey: string) => apiFetch<RunAccepted>(`/sessions/${segment(sessionId)}/runs`, {
    method: 'POST',
    body: jsonBody({ text, operationKey }),
  }),
  steerRun: (runId: string, text: string) => apiFetch<void>(`/runs/${segment(runId)}/steer`, {
    method: 'POST',
    body: jsonBody({ text }),
  }),
  followUpRun: (runId: string, text: string) => apiFetch<void>(`/runs/${segment(runId)}/follow-up`, {
    method: 'POST',
    body: jsonBody({ text }),
  }),
  abortRun: (runId: string, reason: string) => apiFetch<void>(`/runs/${segment(runId)}/abort`, {
    method: 'POST',
    body: jsonBody({ reason }),
  }),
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
