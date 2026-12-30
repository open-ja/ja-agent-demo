/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import {
  AlertCircle,
  Check,
  Code2,
  Copy,
  Play,
  Radio,
  Square,
  Terminal,
  Trash2,
  Waypoints,
} from 'lucide-react';
import {
  buildCurlSnippet,
  buildProtocolRequestSpec,
  buildTypeScriptSnippet,
  createLiveProtocolRequestSpec,
  DEFAULT_PROTOCOL_PROMPT,
  resolveEffectiveStreaming,
} from '../../lib/protocolSnippets.ts';
import { cn, copyText } from '../../lib/utils';
import { useStudio } from '../../store/StudioProvider';
import type { ProtocolAdapterInfo } from '../../types';
import { Button } from '../ui/Button';
import { useToast } from '../ui/ToastProvider';

const MAX_LIVE_OUTPUT_CHARS = 256 * 1024;

/**
 * Concise chip labels for the compact 2-column protocol selector so built-in names never truncate
 * next to the SSE/JSON badges while full official names stay visible in the detail card and a11y
 * attributes.
 */
const PROTOCOL_CHIP_LABELS: Record<string, string> = {
  'openai-chat': 'OpenAI',
  'anthropic-messages': 'Anthropic',
  'google-gemini': 'Gemini',
  'ag-ui': 'AG-UI 1.0',
  'vercel-ai-sdk': 'AI SDK v1',
};

interface LiveRunResult {
  statusCode: number | null;
  statusText: string | null;
  contentType: string | null;
  protocolHeaders: Array<[string, string]>;
  elapsedMs: number | null;
  chunkCount: number;
  executedStreaming: boolean;
  output: string;
  truncated: boolean;
  error: string | null;
  aborted: boolean;
}

const EMPTY_RESULT: LiveRunResult = {
  statusCode: null,
  statusText: null,
  contentType: null,
  protocolHeaders: [],
  elapsedMs: null,
  chunkCount: 0,
  executedStreaming: false,
  output: '',
  truncated: false,
  error: null,
  aborted: false,
};

interface ProtocolPlaygroundProps {
  protocols: ProtocolAdapterInfo[];
}

/**
 * Compact multi-protocol adapter catalog, copyable snippet generator, and live same-origin
 * wire tester embedded inside the Capabilities inspector.
 *
 * Uses AbortController and monotonic request sequence guards so switching adapters, aborting,
 * or unmounting the drawer never leaks streams or writes stale chunks into state.
 *
 * @author kongweiguang
 */
export function ProtocolPlayground({ protocols }: ProtocolPlaygroundProps) {
  const { pushToast } = useToast();
  const { config } = useStudio();
  const [selectedId, setSelectedId] = useState<string>(() => protocols[0]?.id ?? '');
  const [snippetLang, setSnippetLang] = useState<'curl' | 'typescript'>('curl');
  const [prompt, setPrompt] = useState<string>(DEFAULT_PROTOCOL_PROMPT);
  const [streamPreferred, setStreamPreferred] = useState<boolean>(true);
  const [copiedTarget, setCopiedTarget] = useState<'endpoint' | 'snippet' | 'output' | null>(null);
  const [running, setRunning] = useState<boolean>(false);
  const [result, setResult] = useState<LiveRunResult>(EMPTY_RESULT);

  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef<number>(0);
  const copyTimerRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const previewPreRef = useRef<HTMLPreElement | null>(null);
  const pinnedToBottomRef = useRef<boolean>(true);
  const lastPreviewScrollTopRef = useRef<number>(0);
  const protocolOptionRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const snippetTabRefs = useRef<Partial<Record<'curl' | 'typescript', HTMLButtonElement | null>>>({});
  const snippetTabPrefix = useId();

  function cancelPendingPreviewFrame(): void {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }

  const selected = useMemo(
    () => protocols.find((item) => item.id === selectedId) ?? protocols[0] ?? null,
    [protocols, selectedId],
  );

  // Keep selectedId synchronized when backend capabilities reload with a changed adapter list.
  useEffect(() => {
    if (!protocols.length) {
      setSelectedId('');
      return;
    }
    if (!protocols.some((item) => item.id === selectedId)) {
      setSelectedId(protocols[0].id);
    }
  }, [protocols, selectedId]);

  // Abort any in-flight live test and clear timers/rAF cleanly on unmount.
  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
    cancelPendingPreviewFrame();
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  // Keep the live output preview pinned smoothly to the latest frames unless the user scrolled up.
  useEffect(() => {
    if (!result.output || !pinnedToBottomRef.current) return;
    const el = previewPreRef.current;
    if (!el) return;
    const prefersReducedMotion = typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
    });
  }, [result.output]);

  const origin = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'http://localhost:8088';

  const activeModel = config?.model;
  const effectiveStream = selected ? resolveEffectiveStreaming(selected, streamPreferred) : true;
  const canToggleStream = Boolean(selected && selected.streaming && selected.nonStreaming);

  const requestSpec = useMemo(() => {
    if (!selected) return null;
    return buildProtocolRequestSpec(selected, {
      origin,
      prompt,
      stream: effectiveStream,
      model: activeModel,
    });
  }, [selected, origin, prompt, effectiveStream, activeModel]);

  const snippet = useMemo(() => {
    if (!selected) return '';
    const options = { origin, prompt, stream: effectiveStream, model: activeModel };
    return snippetLang === 'curl'
      ? buildCurlSnippet(selected, options)
      : buildTypeScriptSnippet(selected, options);
  }, [selected, origin, prompt, effectiveStream, activeModel, snippetLang]);

  function handleSelectProtocol(nextId: string): void {
    if (nextId === selected?.id) return;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    cancelPendingPreviewFrame();
    requestSeqRef.current += 1;
    setRunning(false);
    setResult(EMPTY_RESULT);
    setSelectedId(nextId);
  }

  /** Implements WAI-ARIA listbox keyboard navigation across the 2-column protocol selector grid. */
  function handleProtocolListKeyDown(event: KeyboardEvent<HTMLButtonElement>, currentIndex: number): void {
    if (!protocols.length) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (currentIndex + 1) % protocols.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (currentIndex - 1 + protocols.length) % protocols.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = protocols.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextProtocol = protocols[nextIndex];
    handleSelectProtocol(nextProtocol.id);
    protocolOptionRefs.current[nextProtocol.id]?.focus();
  }

  /** Implements WAI-ARIA tablist keyboard navigation between cURL and TypeScript snippets. */
  function handleSnippetTabKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    const order: Array<'curl' | 'typescript'> = ['curl', 'typescript'];
    const currentIndex = order.indexOf(snippetLang);
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % order.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + order.length) % order.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = order.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextLang = order[nextIndex];
    setSnippetLang(nextLang);
    snippetTabRefs.current[nextLang]?.focus();
  }

  /** Unpins auto-scroll only when the user scrolls upward; re-pins when scrolled back to bottom. */
  function handlePreviewScroll(): void {
    const el = previewPreRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom <= 24) {
      pinnedToBottomRef.current = true;
    } else if (el.scrollTop < lastPreviewScrollTopRef.current - 2) {
      pinnedToBottomRef.current = false;
    }
    lastPreviewScrollTopRef.current = el.scrollTop;
  }

  async function handleCopy(target: 'endpoint' | 'snippet' | 'output', text: string): Promise<void> {
    if (!text.trim()) return;
    try {
      await copyText(text);
      setCopiedTarget(target);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedTarget(null);
      }, 1600);
    } catch (caught) {
      pushToast({
        variant: 'error',
        title: '复制失败',
        description: caught instanceof Error ? caught.message : '请手动选择文本复制',
      });
    }
  }

  function handleAbort(): void {
    if (!abortRef.current) return;
    abortRef.current.abort();
    abortRef.current = null;
  }

  function handleClearOutput(): void {
    if (running) {
      requestSeqRef.current += 1;
      handleAbort();
      setRunning(false);
    }
    cancelPendingPreviewFrame();
    pinnedToBottomRef.current = true;
    lastPreviewScrollTopRef.current = 0;
    setResult(EMPTY_RESULT);
  }

  async function handleSendLive(): Promise<void> {
    if (!selected || !requestSpec || running) return;
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      pushToast({ variant: 'info', title: '请输入测试内容', description: '先填写一句提示词再发起协议测试' });
      return;
    }

    abortRef.current?.abort();
    cancelPendingPreviewFrame();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;
    const startedAt = performance.now();
    // Inject fresh per-invocation IDs so repeated runs or post-abort retries never hit HTTP 409.
    const liveSpec = createLiveProtocolRequestSpec(requestSpec);
    let latestStreamSnapshot: (() => LiveRunResult) | null = null;

    pinnedToBottomRef.current = true;
    lastPreviewScrollTopRef.current = 0;
    setRunning(true);
    setResult({ ...EMPTY_RESULT, executedStreaming: liveSpec.streaming });

    try {
      const response = await fetch(liveSpec.url, {
        method: liveSpec.method,
        headers: liveSpec.headers,
        body: JSON.stringify(liveSpec.body),
        signal: controller.signal,
      });

      if (seq !== requestSeqRef.current) return;

      const contentType = response.headers.get('content-type');
      const protocolHeaders: Array<[string, string]> = [];
      for (const headerName of Object.keys(selected.headers ?? {})) {
        const value = response.headers.get(headerName);
        if (value) protocolHeaders.push([headerName, value]);
      }

      if (!response.ok) {
        const rawBody = await response.text();
        if (seq !== requestSeqRef.current) return;
        let formatted = rawBody;
        try {
          formatted = JSON.stringify(JSON.parse(rawBody), null, 2);
        } catch {
          // Keep raw error body when non-JSON.
        }
        setResult({
          statusCode: response.status,
          statusText: response.statusText || null,
          contentType,
          protocolHeaders,
          elapsedMs: Math.round(performance.now() - startedAt),
          chunkCount: 0,
          executedStreaming: liveSpec.streaming,
          output: formatted,
          truncated: false,
          error: `服务端返回 HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
          aborted: false,
        });
        return;
      }

      const isEventStream = liveSpec.streaming
        || Boolean(contentType && contentType.toLowerCase().includes('text/event-stream'));

      if (isEventStream && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let chunkCount = 0;
        let truncated = false;

        const buildStreamSnapshot = (): LiveRunResult => ({
          statusCode: response.status,
          statusText: response.statusText || null,
          contentType,
          protocolHeaders,
          elapsedMs: Math.round(performance.now() - startedAt),
          chunkCount,
          executedStreaming: true,
          output: buffer,
          truncated,
          error: null,
          aborted: false,
        });
        latestStreamSnapshot = buildStreamSnapshot;

        const scheduleStreamFlush = () => {
          if (rafIdRef.current !== null) return;
          rafIdRef.current = window.requestAnimationFrame(() => {
            rafIdRef.current = null;
            if (seq !== requestSeqRef.current) return;
            setResult(buildStreamSnapshot());
          });
        };

        setResult(buildStreamSnapshot());

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (seq !== requestSeqRef.current) {
              cancelPendingPreviewFrame();
              void reader.cancel();
              return;
            }
            if (done) break;
            const decoded = decoder.decode(value, { stream: true });
            if (!decoded) continue;
            chunkCount += 1;
            if (!truncated) {
              const remaining = MAX_LIVE_OUTPUT_CHARS - buffer.length;
              if (decoded.length <= remaining) {
                buffer += decoded;
              } else {
                buffer += decoded.slice(0, Math.max(0, remaining));
                truncated = true;
              }
            }
            scheduleStreamFlush();
          }
          const trailing = decoder.decode();
          if (trailing && !truncated) {
            const remaining = MAX_LIVE_OUTPUT_CHARS - buffer.length;
            if (trailing.length <= remaining) {
              buffer += trailing;
            } else {
              buffer += trailing.slice(0, Math.max(0, remaining));
              truncated = true;
            }
          }
        } finally {
          cancelPendingPreviewFrame();
          reader.releaseLock();
        }

        if (seq !== requestSeqRef.current) return;
        setResult(buildStreamSnapshot());
        return;
      }

      const rawText = await response.text();
      if (seq !== requestSeqRef.current) return;
      let formatted = rawText;
      try {
        formatted = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        // Keep raw plain-text payload as returned.
      }
      const truncated = formatted.length > MAX_LIVE_OUTPUT_CHARS;
      setResult({
        statusCode: response.status,
        statusText: response.statusText || null,
        contentType,
        protocolHeaders,
        elapsedMs: Math.round(performance.now() - startedAt),
        chunkCount: 1,
        executedStreaming: false,
        output: truncated ? formatted.slice(0, MAX_LIVE_OUTPUT_CHARS) : formatted,
        truncated,
        error: null,
        aborted: false,
      });
    } catch (caught) {
      cancelPendingPreviewFrame();
      if (seq !== requestSeqRef.current) return;
      if (
        controller.signal.aborted
        || (caught instanceof DOMException && caught.name === 'AbortError')
        || (caught instanceof Error && caught.name === 'AbortError')
      ) {
        setResult((current) => ({
          ...(latestStreamSnapshot ? latestStreamSnapshot() : current),
          elapsedMs: Math.round(performance.now() - startedAt),
          aborted: true,
        }));
        return;
      }
      setResult((current) => ({
        ...current,
        elapsedMs: Math.round(performance.now() - startedAt),
        error: caught instanceof Error ? caught.message : '无法连接协议网关，请确认后端已启动',
      }));
    } finally {
      if (seq === requestSeqRef.current) {
        abortRef.current = null;
        setRunning(false);
      }
    }
  }

  if (!protocols.length || !selected || !requestSpec) {
    return (
      <div className="p-4">
        <div className="rounded-xl border border-dashed border-line px-4 py-8 text-center">
          <Waypoints className="mx-auto h-5 w-5 text-faint" aria-hidden="true" />
          <p className="mt-2 text-xs font-medium text-ink">当前未检测到协议转接器</p>
          <p className="mt-1 text-[11px] leading-5 text-faint">
            后端启用 `ja-protocol` 后，将在此列出兼容端点与在线调试工具
          </p>
        </div>
      </div>
    );
  }

  const requiredHeaders = Object.entries(selected.headers ?? {});
  const hasResponse = Boolean(result.statusCode !== null || result.output || result.error || result.aborted);
  const copyAnnouncement = copiedTarget === 'endpoint'
    ? '已复制端点 URL'
    : copiedTarget === 'snippet'
      ? '已复制代码示例'
      : copiedTarget === 'output'
        ? '已复制响应内容'
        : '';

  return (
    <div className="space-y-3.5 p-4">
      <span className="sr-only" role="status" aria-live="polite">
        {copyAnnouncement}
      </span>

      <section aria-label="可用协议转接器">
        <header className="mb-2 flex items-center justify-between px-0.5">
          <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">
            协议转接器
          </span>
          <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9px] tabular-nums text-faint">
            {protocols.length}
          </span>
        </header>
        <div className="grid grid-cols-2 gap-1.5" role="listbox" aria-label="选择兼容协议">
          {protocols.map((protocol, index) => {
            const active = protocol.id === selected.id;
            const chipLabel = PROTOCOL_CHIP_LABELS[protocol.id] ?? protocol.name;
            return (
              <button
                key={protocol.id}
                ref={(el) => { protocolOptionRefs.current[protocol.id] = el; }}
                type="button"
                role="option"
                aria-selected={active}
                aria-label={protocol.name}
                tabIndex={active ? 0 : -1}
                onClick={() => handleSelectProtocol(protocol.id)}
                onKeyDown={(event) => handleProtocolListKeyDown(event, index)}
                title={`${protocol.name} · ${protocol.endpoint}`}
                className={cn(
                  'flex min-w-0 items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  active
                    ? 'border-accent/40 bg-surface shadow-sm ring-1 ring-inset ring-accent/15'
                    : 'border-line/80 bg-surface/60 hover:border-line hover:bg-surface',
                )}
              >
                <span
                  className={cn(
                    'min-w-0 truncate text-[11px] font-semibold',
                    active ? 'text-accent' : 'text-ink',
                  )}
                >
                  {chipLabel}
                </span>
                <span className="flex shrink-0 items-center gap-0.5">
                  {protocol.streaming && (
                    <span className="rounded bg-accent/[0.09] px-1 py-0.5 font-mono text-[8.5px] font-medium leading-none text-accent">
                      SSE
                    </span>
                  )}
                  {protocol.nonStreaming && (
                    <span className="rounded bg-subtle px-1 py-0.5 font-mono text-[8.5px] font-medium leading-none text-muted">
                      JSON
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-line/80 bg-surface/80 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h4 className="text-xs font-semibold text-ink">{selected.name}</h4>
            <p className="mt-1 text-[11px] leading-5 text-muted">{selected.description}</p>
          </div>
          <span className="shrink-0 rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9px] text-faint">
            {selected.id}
          </span>
        </div>

        <div className="mt-2.5 flex items-center gap-1.5 rounded-lg border border-line/70 bg-subtle/70 px-2.5 py-1.5">
          <span className="shrink-0 rounded bg-accent/10 px-1 py-0.5 font-mono text-[9px] font-semibold text-accent">
            POST
          </span>
          <code className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink" title={requestSpec.url}>
            {requestSpec.url}
          </code>
          <button
            type="button"
            onClick={() => void handleCopy('endpoint', requestSpec.url)}
            aria-label="复制端点 URL"
            title={copiedTarget === 'endpoint' ? '已复制' : '复制端点 URL'}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {copiedTarget === 'endpoint'
              ? <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
              : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
          </button>
        </div>

        {effectiveStream && requiredHeaders.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] text-faint">SSE 响应头</span>
            {requiredHeaders.map(([key, value]) => (
              <span
                key={key}
                className="inline-flex items-center rounded-md bg-cyan/10 px-1.5 py-0.5 font-mono text-[9.5px] text-cyan ring-1 ring-inset ring-cyan/20"
              >
                {key}: {value}
              </span>
            ))}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-line/80 bg-surface/80 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-subtle p-0.5" role="tablist" aria-label="代码语言">
            <button
              ref={(el) => { snippetTabRefs.current.curl = el; }}
              id={`${snippetTabPrefix}-tab-curl`}
              type="button"
              role="tab"
              aria-selected={snippetLang === 'curl'}
              aria-controls={snippetLang === 'curl' ? `${snippetTabPrefix}-panel-curl` : undefined}
              tabIndex={snippetLang === 'curl' ? 0 : -1}
              onClick={() => setSnippetLang('curl')}
              onKeyDown={handleSnippetTabKeyDown}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                snippetLang === 'curl' ? 'bg-surface text-ink shadow-sm' : 'text-muted hover:text-ink',
              )}
            >
              <Terminal className="h-3 w-3" aria-hidden="true" />
              cURL
            </button>
            <button
              ref={(el) => { snippetTabRefs.current.typescript = el; }}
              id={`${snippetTabPrefix}-tab-typescript`}
              type="button"
              role="tab"
              aria-selected={snippetLang === 'typescript'}
              aria-controls={snippetLang === 'typescript' ? `${snippetTabPrefix}-panel-typescript` : undefined}
              tabIndex={snippetLang === 'typescript' ? 0 : -1}
              onClick={() => setSnippetLang('typescript')}
              onKeyDown={handleSnippetTabKeyDown}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded-md px-2 text-[10.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                snippetLang === 'typescript' ? 'bg-surface text-ink shadow-sm' : 'text-muted hover:text-ink',
              )}
            >
              <Code2 className="h-3 w-3" aria-hidden="true" />
              TypeScript
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleCopy('snippet', snippet)}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line/80 bg-surface px-2 text-[10.5px] font-medium text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {copiedTarget === 'snippet'
              ? <Check className="h-3 w-3 text-success" aria-hidden="true" />
              : <Copy className="h-3 w-3" aria-hidden="true" />}
            {copiedTarget === 'snippet' ? '已复制' : '复制示例'}
          </button>
        </div>

        <div
          id={`${snippetTabPrefix}-panel-${snippetLang}`}
          role="tabpanel"
          aria-labelledby={`${snippetTabPrefix}-tab-${snippetLang}`}
        >
          <pre className="mt-2.5 max-h-52 overflow-auto rounded-lg border border-line/70 bg-subtle/70 p-2.5 font-mono text-[10.5px] leading-[1.55] text-ink">
            {snippet}
          </pre>
        </div>
      </section>

      <section className="rounded-xl border border-line/80 bg-surface/80 p-3" aria-label="在线协议试跑">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Radio className={cn('h-3.5 w-3.5', running ? 'animate-soft-pulse text-accent' : 'text-faint')} aria-hidden="true" />
            <h4 className="text-xs font-semibold text-ink">在线试跑</h4>
          </div>
          {canToggleStream ? (
            <label className="inline-flex cursor-pointer select-none items-center gap-1.5 text-[11px] text-muted">
              <input
                type="checkbox"
                checked={effectiveStream}
                onChange={(event) => setStreamPreferred(event.target.checked)}
                disabled={running}
                className="h-3.5 w-3.5 rounded border-line accent-[rgb(var(--accent))]"
              />
              <span>流式 SSE</span>
            </label>
          ) : (
            <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9.5px] text-faint">
              {effectiveStream ? '仅流式 SSE' : '仅 JSON'}
            </span>
          )}
        </div>

        <form
          className="mt-2.5 space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSendLive();
          }}
        >
          <input
            type="text"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            disabled={running}
            placeholder="输入测试提示词…"
            aria-label="协议试跑提示词"
            className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none placeholder:text-faint focus:border-accent/40 focus:ring-2 focus:ring-accent/10 disabled:opacity-60"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] text-faint">
              直连同源端点，实时展示原始响应帧
            </span>
            <div className="flex items-center gap-1.5">
              {running ? (
                <Button variant="danger" size="xs" onClick={handleAbort}>
                  <Square className="h-3 w-3" aria-hidden="true" />
                  中止
                </Button>
              ) : (
                <Button type="submit" variant="primary" size="xs" disabled={!prompt.trim()}>
                  <Play className="h-3 w-3" aria-hidden="true" />
                  发送测试
                </Button>
              )}
            </div>
          </div>
        </form>

        {(hasResponse || running) && (
          <div className="mt-3 overflow-hidden rounded-lg border border-line/80 bg-subtle/60">
            <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-line/70 bg-surface/70 px-2.5 py-1.5">
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                {result.statusCode !== null && (
                  <span
                    className={cn(
                      'rounded px-1.5 py-0.5 font-semibold',
                      result.statusCode >= 200 && result.statusCode < 300
                        ? 'bg-success/10 text-success'
                        : 'bg-danger/10 text-danger',
                    )}
                  >
                    HTTP {result.statusCode}
                  </span>
                )}
                {running && (
                  <span className="rounded bg-accent/10 px-1.5 py-0.5 text-accent">接收中…</span>
                )}
                {result.aborted && (
                  <span className="rounded bg-warning/10 px-1.5 py-0.5 text-warning">已中止</span>
                )}
                {result.elapsedMs !== null && (
                  <span className="tabular-nums text-faint">{result.elapsedMs} ms</span>
                )}
                {result.chunkCount > 0 && result.executedStreaming && (
                  <span className="tabular-nums text-faint">{result.chunkCount} chunks</span>
                )}
              </div>
              <div className="flex items-center gap-1">
                {result.output && (
                  <button
                    type="button"
                    onClick={() => void handleCopy('output', result.output)}
                    aria-label="复制响应内容"
                    className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {copiedTarget === 'output'
                      ? <Check className="h-3 w-3 text-success" aria-hidden="true" />
                      : <Copy className="h-3 w-3" aria-hidden="true" />}
                    {copiedTarget === 'output' ? '已复制' : '复制'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleClearOutput}
                  aria-label="清空测试输出"
                  className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10px] text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                  清空
                </button>
              </div>
            </div>

            {result.protocolHeaders.length > 0 && (
              <div className="flex flex-wrap gap-1 border-b border-line/60 bg-cyan/[0.04] px-2.5 py-1.5">
                {result.protocolHeaders.map(([key, value]) => (
                  <span key={key} className="font-mono text-[9.5px] text-cyan">
                    {key}: {value}
                  </span>
                ))}
              </div>
            )}

            {result.error && (
              <div className="flex items-start gap-1.5 border-b border-danger/20 bg-danger/[0.05] px-2.5 py-2 text-[11px] text-danger">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="break-words">{result.error}</span>
              </div>
            )}

            <pre
              ref={previewPreRef}
              onScroll={handlePreviewScroll}
              className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-2.5 font-mono text-[10.5px] leading-[1.55] text-ink"
            >
              {result.output || (running ? '等待首帧返回…' : result.error ? '无响应正文' : '空响应')}
            </pre>

            {result.truncated && (
              <p className="border-t border-line/60 bg-warning/[0.06] px-2.5 py-1 text-[10px] text-warning">
                响应内容较长，预览已截断至前 256 KB
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
