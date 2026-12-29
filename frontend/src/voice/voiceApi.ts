/* SPDX-License-Identifier: Apache-2.0 */
import type {
  CreateVoiceSessionRequest,
  CreateVoiceSessionResponse,
  VoiceInterruptResponse,
  VoiceProblemDetail,
  VoiceSayRequest,
  VoiceSayResponse,
  VoiceSessionDetailResponse,
  VoiceStatusResponse,
} from './voiceTypes.ts';

const VOICE_API_BASE = '/api/v1/voice';

/**
 * Typed RFC 7807 ProblemDetail error for `/api/v1/voice/*` endpoints.
 * Keeps voice diagnostics decoupled from the text-chat API client.
 *
 * @author kongweiguang
 */
export class VoiceApiError extends Error {
  readonly status: number;
  readonly problem?: VoiceProblemDetail;
  readonly errorCode?: string;
  readonly retryable: boolean;

  constructor(message: string, status: number, problem?: VoiceProblemDetail) {
    super(message);
    this.name = 'VoiceApiError';
    this.status = status;
    this.problem = problem;
    this.errorCode = problem?.errorCode || problem?.code || undefined;
    if (typeof problem?.retryable === 'boolean') {
      this.retryable = problem.retryable;
    } else {
      this.retryable = status === 0 || status >= 500 || status === 429 || status === 408;
    }
  }
}

export interface VoiceApiClient {
  getStatus: (signal?: AbortSignal) => Promise<VoiceStatusResponse>;
  createSession: (
    request?: CreateVoiceSessionRequest,
    signal?: AbortSignal,
  ) => Promise<CreateVoiceSessionResponse>;
  getSession: (
    voiceSessionId: string,
    signal?: AbortSignal,
  ) => Promise<VoiceSessionDetailResponse>;
  interruptSession: (
    voiceSessionId: string,
    signal?: AbortSignal,
  ) => Promise<VoiceInterruptResponse>;
  say: (
    voiceSessionId: string,
    request: VoiceSayRequest,
    signal?: AbortSignal,
  ) => Promise<VoiceSayResponse>;
  deleteSession: (
    voiceSessionId: string,
    options?: { keepalive?: boolean; signal?: AbortSignal },
  ) => Promise<void>;
}

async function readResponsePayload(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Converts non-2xx HTTP responses into VoiceApiError while preserving ProblemDetail fields. */
export async function toVoiceApiError(response: Response): Promise<VoiceApiError> {
  const payload = await readResponsePayload(response);
  const problem = payload && typeof payload === 'object' ? (payload as VoiceProblemDetail) : undefined;
  const fallback =
    typeof payload === 'string' && payload.trim()
      ? payload.trim()
      : `语音服务请求失败（HTTP ${response.status}）`;
  const message = problem?.detail || problem?.title || fallback;
  return new VoiceApiError(message, response.status, problem);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Factory accepting an injectable `fetch` implementation so voice session flows can be
 * verified deterministically in offline Node unit tests.
 */
export function createVoiceApiClient(fetchImpl: typeof fetch = globalThis.fetch): VoiceApiClient {
  async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    headers.set('Accept', 'application/json');

    try {
      const response = await fetchImpl(`${VOICE_API_BASE}${path}`, { ...init, headers });
      if (!response.ok) {
        throw await toVoiceApiError(response);
      }
      if (response.status === 204) {
        return undefined as T;
      }
      const payload = await readResponsePayload(response);
      if (payload === undefined) {
        return undefined as T;
      }
      if (typeof payload === 'string') {
        throw new VoiceApiError('语音服务返回了无法解析的响应格式', 0, {
          code: 'INVALID_JSON_RESPONSE',
          retryable: true,
        });
      }
      return payload as T;
    } catch (error) {
      if (error instanceof VoiceApiError) throw error;
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const message = error instanceof Error && error.message ? error.message : '无法连接语音服务';
      throw new VoiceApiError(message, 0, { code: 'NETWORK_ERROR', retryable: true });
    }
  }

  return {
    getStatus: (signal) => requestJson<VoiceStatusResponse>('/status', { method: 'GET', signal }),
    createSession: (request = {}, signal) =>
      requestJson<CreateVoiceSessionResponse>('/sessions', {
        method: 'POST',
        body: JSON.stringify(request),
        signal,
      }),
    getSession: (voiceSessionId, signal) =>
      requestJson<VoiceSessionDetailResponse>(`/sessions/${segment(voiceSessionId)}`, {
        method: 'GET',
        signal,
      }),
    interruptSession: (voiceSessionId, signal) =>
      requestJson<VoiceInterruptResponse>(`/sessions/${segment(voiceSessionId)}/interrupt`, {
        method: 'POST',
        signal,
      }),
    say: (voiceSessionId, request, signal) =>
      requestJson<VoiceSayResponse>(`/sessions/${segment(voiceSessionId)}/say`, {
        method: 'POST',
        body: JSON.stringify({
          text: request.text,
          mode: request.mode ?? 'chat',
          ...(request.interrupt !== undefined ? { interrupt: request.interrupt } : {}),
        }),
        signal,
      }),
    deleteSession: async (voiceSessionId, options = {}) => {
      try {
        const response = await fetchImpl(`${VOICE_API_BASE}/sessions/${segment(voiceSessionId)}`, {
          method: 'DELETE',
          keepalive: options.keepalive,
          signal: options.signal,
          headers: { Accept: 'application/json' },
        });
        // DELETE is idempotent: 404 means the room was already reclaimed on the backend.
        if (response.ok || response.status === 404) return;
        throw await toVoiceApiError(response);
      } catch (error) {
        if (options.keepalive) return;
        if (error instanceof VoiceApiError) throw error;
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new VoiceApiError(
          error instanceof Error ? error.message : '关闭语音会话失败',
          0,
          { code: 'NETWORK_ERROR', retryable: true },
        );
      }
    },
  };
}

export const voiceApi: VoiceApiClient = createVoiceApiClient();
