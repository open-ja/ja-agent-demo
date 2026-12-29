import { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  AudioLines,
  Check,
  CircleAlert,
  HelpCircle,
  LoaderCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pause,
  Pencil,
  Plus,
  Search,
  Settings2,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { SessionSummary } from '../../types';
import { deriveRunInteractionState } from '../../lib/runInteractionState.ts';
import type { RunInteractionState } from '../../lib/runInteractionState.ts';
import { cn, formatRelativeTime } from '../../lib/utils';
import { BrandMark } from '../ui/BrandMark';
import { Button, IconButton } from '../ui/Button';
import { ConfirmDialog } from '../ui/Modal';

interface SessionSidebarProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onCloseMobile: () => void;
  onOpenSettings: () => void;
  onOpenVoiceMode?: () => void;
}

const providerNames: Record<string, string> = {
  magpie: 'Magpie',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  deepseek: 'DeepSeek',
  demo: 'Demo',
};

/** Derives one sidebar status from the authoritative summary plus the selected live interactionState. */
function sessionRunStatus(
  session: SessionSummary,
  selected: boolean,
  selectedState: RunInteractionState,
): RunInteractionState {
  if (selected) return selectedState;
  return deriveRunInteractionState({
    activeRunId: session.activeRunId,
    suspendedRunId: session.suspendedRunId,
    runState: session.runState,
    pendingSuspensionCount: session.pendingSuspensionCount,
    hasSession: true,
  });
}

/** Session navigation keeps search, inline rename and destructive confirmation in one compact rail. */
export function SessionSidebar({ collapsed, onToggleCollapsed, onCloseMobile, onOpenSettings, onOpenVoiceMode }: SessionSidebarProps) {
  const {
    sessions,
    sessionsLoading,
    sessionsError,
    selectedSessionId,
    interactionState,
    isCompacting,
    compactingBySessionId,
    config,
    health,
    selectSession,
    createSession,
    renameSession,
    deleteSession,
    refreshSessions,
  } = useStudio();
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const renameSavingRef = useRef(false);
  const cancelRenameRef = useRef(false);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return sessions;
    return sessions.filter((session) => session.title.toLowerCase().includes(normalized));
  }, [query, sessions]);

  async function handleCreate(): Promise<void> {
    setCreating(true);
    const created = await createSession();
    setCreating(false);
    if (created) onCloseMobile();
  }

  function startRename(session: SessionSummary): void {
    setRenamingId(session.sessionId);
    setRenameValue(session.title);
    cancelRenameRef.current = false;
  }

  async function commitRename(): Promise<void> {
    if (!renamingId || renameSavingRef.current) return;
    const session = sessions.find((item) => item.sessionId === renamingId);
    if (!session || !renameValue.trim() || renameValue.trim() === session.title) {
      setRenamingId(null);
      return;
    }
    renameSavingRef.current = true;
    const success = await renameSession(renamingId, renameValue);
    renameSavingRef.current = false;
    if (success) setRenamingId(null);
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget) return;
    setDeleting(true);
    const success = await deleteSession(deleteTarget.sessionId);
    setDeleting(false);
    if (success) setDeleteTarget(null);
  }

  const modelStatus = config?.mode === 'demo'
    ? 'Demo 模拟模式'
    : config
      ? `${providerNames[config.provider] ?? config.provider} · ${config.model}`
      : '正在读取模型配置…';
  const healthColor = health === 'online' ? 'bg-success' : health === 'offline' ? 'bg-danger' : 'bg-warning';

  return (
    <>
      <div className="flex h-full w-full flex-col bg-sidebar text-ink">
        <header className={cn('flex h-[68px] shrink-0 items-center border-b border-line/80', collapsed ? 'justify-center px-3' : 'gap-3 px-4')}>
          <BrandMark className="h-9 w-9 rounded-[12px]" />
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <div className="truncate text-[15px] font-semibold tracking-[-0.02em]">Ja · Agent Studio</div>
              <div className="mt-0.5 font-mono text-[10px] tracking-[0.08em] text-faint">Java 21 Runtime</div>
            </div>
          )}
          {!collapsed && (
            <>
              <IconButton label="收起会话栏" size="sm" onClick={onToggleCollapsed} className="hidden lg:inline-flex">
                <PanelLeftClose className="h-4 w-4" />
              </IconButton>
              <IconButton label="关闭会话栏" size="sm" onClick={onCloseMobile} className="lg:hidden">
                <X className="h-4 w-4" />
              </IconButton>
            </>
          )}
        </header>

        <div className={cn('flex min-h-0 flex-1 flex-col', collapsed ? 'items-center px-3 py-4' : 'px-3 py-4')}>
          {collapsed ? (
            <div className="flex flex-col items-center gap-2">
              <IconButton label="展开会话栏" onClick={onToggleCollapsed} className="hidden lg:inline-flex">
                <PanelLeftOpen className="h-4 w-4" />
              </IconButton>
              <IconButton label="新建会话" variant="primary" onClick={() => void handleCreate()} disabled={creating}>
                <Plus className="h-[18px] w-[18px]" />
              </IconButton>
              {onOpenVoiceMode && (
                <IconButton
                  label="进入数字人语音模式"
                  onClick={onOpenVoiceMode}
                  className="border border-accent/20 bg-accent/[0.08] text-accent hover:bg-accent/15 hover:text-accent"
                >
                  <AudioLines className="h-[18px] w-[18px]" />
                </IconButton>
              )}
            </div>
          ) : (
            <>
              <Button variant="primary" className="w-full justify-start" onClick={() => void handleCreate()} loading={creating}>
                <Plus className="h-4 w-4" />
                新建会话
              </Button>
              {onOpenVoiceMode && (
                <Button
                  variant="soft"
                  className="mt-2 w-full justify-between border border-accent/20"
                  onClick={onOpenVoiceMode}
                >
                  <span className="inline-flex items-center gap-2">
                    <AudioLines className="h-4 w-4" aria-hidden="true" />
                    数字人模式
                  </span>
                  <span className="rounded-md bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold">
                    Live
                  </span>
                </Button>
              )}
              <div className="relative mt-3">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索会话…"
                  aria-label="搜索会话"
                  className="h-9 w-full rounded-xl border border-transparent bg-surface/70 pl-9 pr-8 text-xs text-ink outline-none transition placeholder:text-faint focus:border-accent/30 focus:bg-surface focus:ring-2 focus:ring-accent/10"
                />
                {query && (
                  <button type="button" onClick={() => setQuery('')} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-faint hover:text-ink" aria-label="清空搜索">
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </>
          )}

          <div className={cn('mt-5 flex min-h-0 flex-1 flex-col', collapsed && 'mt-4 w-full items-center')}>
            {!collapsed && (
              <div className="mb-2 flex items-center justify-between px-2 text-[11px] font-medium text-faint">
                <span>会话</span>
                <span className="font-mono tabular-nums">{filtered.length}</span>
              </div>
            )}
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overflow-x-hidden pb-3">
              {sessionsLoading && !sessions.length && (
                <div className="space-y-2 p-2" aria-label="正在加载会话">
                  {[0, 1, 2].map((item) => <div key={item} className="h-16 animate-pulse rounded-xl bg-surface/70" />)}
                </div>
              )}
              {sessionsError && !sessions.length && !collapsed && (
                <div className="mx-1 rounded-xl border border-danger/20 bg-danger/5 p-3 text-xs leading-5 text-muted">
                  <p className="font-medium text-danger">会话加载失败</p>
                  <p className="mt-1 line-clamp-2">{sessionsError}</p>
                  <button type="button" onClick={() => void refreshSessions()} className="mt-2 font-medium text-accent hover:underline">重新连接</button>
                </div>
              )}
              {!sessionsLoading && !filtered.length && !sessionsError && !collapsed && (
                <div className="px-3 py-8 text-center text-xs leading-5 text-faint">
                  {query ? '没有匹配的会话' : '还没有会话，从一条消息开始'}
                </div>
              )}
              {filtered.map((session, index) => {
                const selected = session.sessionId === selectedSessionId;
                const sessionCompacting = Boolean(compactingBySessionId[session.sessionId]) || (selected && isCompacting);
                const status = sessionRunStatus(session, selected, interactionState);
                const waiting = status.isBlocked;
                const paused = status.kind === 'paused';
                const failed = status.kind === 'failed';
                const cancelling = status.kind === 'cancel_requested';
                const running = status.kind === 'running';
                const waitingLabel = status.sidebarLabel || status.headerLabel;
                const statusTitle = waiting || paused || failed || cancelling
                  ? status.headerTitle
                  : running ? '正在工作' : '';
                if (collapsed) {
                  return (
                    <button
                      key={session.sessionId}
                      type="button"
                      title={`${session.title}${statusTitle ? ` · ${statusTitle}` : ''}`}
                      aria-label={`打开会话：${session.title}${statusTitle ? `（${statusTitle}）` : ''}`}
                      aria-current={selected ? 'true' : undefined}
                      onClick={() => selectSession(session.sessionId)}
                      className={cn(
                        'relative mx-auto flex h-10 w-10 items-center justify-center rounded-xl font-mono text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                        selected ? 'bg-accent/[0.12] text-accent' : 'text-muted hover:bg-surface hover:text-ink',
                        waiting && !selected && (
                          status.tone === 'danger'
                            ? 'bg-danger/[0.08] text-danger hover:bg-danger/[0.14]'
                            : status.tone === 'accent'
                              ? 'bg-accent/[0.08] text-accent hover:bg-accent/[0.14]'
                              : 'bg-warning/[0.08] text-warning hover:bg-warning/[0.14]'
                        ),
                      )}
                    >
                      {session.title.slice(0, 1).toUpperCase() || <MessageSquare className="h-4 w-4" />}
                      {waiting && (
                        status.pendingCount > 0 ? (
                          <span className={cn(
                            'absolute right-0 top-0 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none ring-2 ring-sidebar',
                            status.tone === 'danger'
                              ? 'bg-danger text-white dark:text-slate-950'
                              : status.tone === 'accent'
                                ? 'bg-[rgb(var(--accent-solid))] text-[rgb(var(--on-accent-solid))]'
                                : 'bg-warning text-white dark:text-slate-950',
                          )} aria-hidden="true">
                            {status.pendingCount}
                          </span>
                        ) : (
                          <span className={cn(
                            'absolute right-0 top-0 h-2.5 w-2.5 animate-soft-pulse rounded-full ring-2 ring-sidebar',
                            status.tone === 'danger' ? 'bg-danger' : status.tone === 'accent' ? 'bg-accent' : 'bg-warning',
                          )} aria-hidden="true" />
                        )
                      )}
                      {!waiting && paused && <span className="absolute right-0 top-0 h-2.5 w-2.5 rounded-full bg-warning ring-2 ring-sidebar" aria-hidden="true" />}
                      {!waiting && !paused && cancelling && <span className="absolute right-0 top-0 h-2 w-2 animate-soft-pulse rounded-full bg-warning ring-2 ring-sidebar" />}
                      {!waiting && !paused && !cancelling && running && <span className="absolute right-0 top-0 h-2 w-2 animate-soft-pulse rounded-full bg-success ring-2 ring-sidebar" />}
                      {!waiting && !paused && !cancelling && !running && failed && <span className="absolute right-0 top-0 h-2 w-2 rounded-full bg-danger ring-2 ring-sidebar" aria-hidden="true" />}
                      <span className="sr-only">{index + 1}</span>
                    </button>
                  );
                }
                return (
                  <div
                    key={session.sessionId}
                    className={cn(
                      'group relative rounded-xl border transition-colors',
                      selected
                        ? waiting
                          ? status.tone === 'danger'
                            ? 'border-danger/35 bg-danger/[0.06] shadow-sm'
                            : status.tone === 'accent'
                              ? 'border-accent/35 bg-accent/[0.06] shadow-sm'
                              : 'border-warning/35 bg-warning/[0.06] shadow-sm'
                          : 'border-accent/15 bg-surface shadow-sm'
                        : waiting
                          ? status.tone === 'danger'
                            ? 'border-danger/20 bg-danger/[0.03] hover:bg-danger/[0.06]'
                            : status.tone === 'accent'
                              ? 'border-accent/20 bg-accent/[0.03] hover:bg-accent/[0.06]'
                              : 'border-warning/20 bg-warning/[0.03] hover:bg-warning/[0.06]'
                          : 'border-transparent hover:bg-surface/65',
                    )}
                  >
                    {renamingId === session.sessionId ? (
                      <div className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <input
                            value={renameValue}
                            onChange={(event) => setRenameValue(event.target.value)}
                            onBlur={() => { if (!cancelRenameRef.current) void commitRename(); else cancelRenameRef.current = false; }}
                            onKeyDown={(event) => {
                              // P2: guard IME composition so confirming Chinese pinyin via Enter
                              // never prematurely commits the rename (matches Composer/ApprovalCard).
                              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                              if (event.key === 'Enter') { event.preventDefault(); void commitRename(); }
                              if (event.key === 'Escape') { event.preventDefault(); cancelRenameRef.current = true; setRenamingId(null); }
                            }}
                            autoFocus
                            aria-label="会话名称"
                            className="h-7 min-w-0 flex-1 rounded-md border border-accent/30 bg-surface px-2 text-[13px] font-medium text-ink outline-none ring-2 ring-accent/10"
                          />
                          <Check className="h-3.5 w-3.5 shrink-0 text-accent" />
                        </div>
                        <div className="mt-1.5 text-[11px] text-faint">Enter 保存 · Esc 取消</div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => { selectSession(session.sessionId); onCloseMobile(); }}
                        onDoubleClick={() => startRename(session)}
                        aria-current={selected ? 'true' : undefined}
                        className="block w-full rounded-xl px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        title="双击重命名"
                      >
                        <div className="flex items-center gap-2 pr-12">
                          {sessionCompacting ? (
                            <Archive className="h-3.5 w-3.5 shrink-0 animate-soft-pulse text-cyan" aria-hidden="true" />
                          ) : waiting ? (
                            status.kind === 'awaiting_reconciliation' ? (
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
                            ) : status.kind === 'awaiting_input' ? (
                              <HelpCircle className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                            ) : status.kind === 'waiting_children' ? (
                              <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
                            ) : (
                              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                            )
                          ) : paused ? (
                            <Pause className="h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                          ) : failed ? (
                            <CircleAlert className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
                          ) : cancelling ? (
                            <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-warning" aria-hidden="true" />
                          ) : running ? (
                            <span className="h-1.5 w-1.5 shrink-0 animate-soft-pulse rounded-full bg-accent" aria-hidden="true" />
                          ) : null}
                          <span className={cn('min-w-0 flex-1 truncate text-[13px] leading-5', selected ? 'font-medium text-ink' : 'text-muted group-hover:text-ink')}>{session.title}</span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-faint">
                          {sessionCompacting && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-cyan/10 px-1.5 py-0.5 text-[10px] font-medium leading-4 text-cyan">
                              <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
                              压缩中
                            </span>
                          )}
                          {!sessionCompacting && waiting && (
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold leading-4',
                                status.tone === 'danger' && 'border-danger/25 bg-danger/10 text-danger',
                                status.tone === 'accent' && 'border-accent/25 bg-accent/10 text-accent',
                                status.tone !== 'danger' && status.tone !== 'accent' && 'border-warning/25 bg-warning/10 text-warning',
                              )}
                              title={statusTitle}
                            >
                              <span className={cn(
                                'h-1.5 w-1.5 animate-soft-pulse rounded-full',
                                status.tone === 'danger' ? 'bg-danger' : status.tone === 'accent' ? 'bg-accent' : 'bg-warning',
                              )} aria-hidden="true" />
                              {waitingLabel}
                            </span>
                          )}
                          {!sessionCompacting && paused && (
                            <span
                              className="inline-flex items-center gap-1 rounded-md border border-warning/25 bg-warning/10 px-1.5 py-0.5 text-[10px] font-semibold leading-4 text-warning"
                              title={statusTitle}
                            >
                              <Pause className="h-2.5 w-2.5" aria-hidden="true" />
                              已暂停
                            </span>
                          )}
                          {!sessionCompacting && !paused && failed && (
                            <span
                              className="inline-flex items-center gap-1 rounded-md border border-danger/20 bg-danger/[0.07] px-1.5 py-0.5 text-[10px] font-medium leading-4 text-danger"
                              title={statusTitle}
                            >
                              失败
                            </span>
                          )}
                          {!sessionCompacting && !paused && cancelling && (
                            <span
                              className="inline-flex items-center gap-1 rounded-md border border-warning/25 bg-warning/10 px-1.5 py-0.5 text-[10px] font-semibold leading-4 text-warning"
                              title={statusTitle}
                            >
                              <LoaderCircle className="h-2.5 w-2.5 animate-spin" aria-hidden="true" />
                              {waitingLabel}
                            </span>
                          )}
                          {!sessionCompacting && !cancelling && running && (
                            <span className="inline-flex items-center gap-1 rounded-md bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium leading-4 text-accent">
                              <span className="h-1.5 w-1.5 animate-soft-pulse rounded-full bg-accent" aria-hidden="true" />
                              正在工作
                            </span>
                          )}
                          <span className="font-mono tabular-nums" title="会话历史节点数（含工具调用与分支节点）">{session.messageCount} 个节点</span>
                          <span aria-hidden="true">·</span>
                          <span title={new Date(session.updatedAt).toLocaleString('zh-CN')}>{formatRelativeTime(session.updatedAt)}</span>
                        </div>
                      </button>
                    )}
                    {renamingId !== session.sessionId && (
                      <div className="absolute right-2 top-2 flex translate-x-0 gap-0.5 rounded-lg border border-line bg-surface p-0.5 opacity-100 shadow-sm transition-all sm:translate-x-1 sm:opacity-0 sm:group-hover:translate-x-0 sm:group-hover:opacity-100 sm:group-focus-within:translate-x-0 sm:group-focus-within:opacity-100">
                        <button type="button" onClick={() => startRename(session)} className="rounded-md p-1.5 text-faint hover:bg-subtle hover:text-ink" aria-label={`重命名 ${session.title}`} title="重命名">
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button type="button" onClick={() => setDeleteTarget(session)} className="rounded-md p-1.5 text-faint hover:bg-danger/10 hover:text-danger" aria-label={`删除 ${session.title}`} title="删除">
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <footer className={cn('shrink-0 border-t border-line/80 p-3', collapsed && 'flex justify-center')}>
          {collapsed ? (
            <button type="button" onClick={onOpenSettings} className="relative rounded-xl p-2 text-muted transition-colors hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label="打开模型设置" title={modelStatus}>
              <Settings2 className="h-5 w-5" />
              <span className={cn('absolute right-1 top-1 h-2 w-2 rounded-full ring-2 ring-sidebar', healthColor)} />
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenSettings}
              className="group w-full rounded-xl border border-line/80 bg-surface/65 px-3 py-4 text-left transition-all hover:border-accent/25 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <div className="flex items-center gap-2">
                <span className={cn('h-2 w-2 shrink-0 rounded-full', healthColor, health === 'online' && 'animate-soft-pulse')} />
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium text-muted group-hover:text-ink">{modelStatus}</span>
                <Settings2 className="h-3.5 w-3.5 shrink-0 text-faint" />
              </div>
              <div className="mt-1.5 pl-4 text-[10px] text-faint">
                {health === 'offline' ? '后端离线 · 点击检查设置' : '当前连接模型 · 点击打开设置'}
              </div>
            </button>
          )}
        </footer>
      </div>
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={() => void confirmDelete()}
        loading={deleting}
        title="删除这个会话？"
        description={deleteTarget ? `“${deleteTarget.title}”将从工作台移除。` : ''}
      />
    </>
  );
}
