import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  Blocks,
  BookOpen,
  Braces,
  CheckCircle2,
  Clock3,
  Eye,
  Layers,
  LoaderCircle,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  UserCog,
  Waypoints,
  Wrench,
  XCircle,
} from 'lucide-react';
import { api, errorMessage, errorTitle } from '../../lib/api';
import { cn, prettyValue } from '../../lib/utils';
import type {
  Capabilities,
  McpServerCapability,
  ProfileSummary,
  RuntimeDiagnostics,
  RuntimeValidationIssue,
  SkillDetail,
  ToolCapability,
} from '../../types';
import { useToast } from '../ui/ToastProvider';
import { Button, IconButton } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { MarkdownView } from '../chat/MarkdownView';
import { ProtocolPlayground } from './ProtocolPlayground';

type CapabilitiesSubTab = 'catalog' | 'protocols';

/** Capability data is fetched from the backend whenever this inspector is opened. */
export function CapabilitiesPanel() {
  const { pushToast } = useToast();
  const [subTab, setSubTab] = useState<CapabilitiesSubTab>('catalog');
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerCapability[]>([]);
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnostics | null>(null);
  const [refreshingMcpId, setRefreshingMcpId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedTool, setSelectedTool] = useState<ToolCapability | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillDetail | null>(null);
  const [skillLoading, setSkillLoading] = useState<string | null>(null);
  const subTabIdPrefix = useId();
  const subTabRefs = useRef<Partial<Record<CapabilitiesSubTab, HTMLButtonElement | null>>>({});

  function handleSubTabKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    const order: CapabilitiesSubTab[] = ['catalog', 'protocols'];
    const currentIndex = order.indexOf(subTab);
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % order.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + order.length) % order.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = order.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = order[nextIndex];
    setSubTab(nextTab);
    subTabRefs.current[nextTab]?.focus();
  }

  async function load(): Promise<void> {
    setLoading(true);
    try {
      const [capResult, profileResult, mcpResult, diagResult] = await Promise.allSettled([
        api.getCapabilities(),
        api.getProfiles(),
        api.getMcpServers(),
        api.getRuntimeDiagnostics(),
      ]);
      if (capResult.status === 'fulfilled') {
        setCapabilities(capResult.value);
        setError(null);
      } else {
        setError(errorMessage(capResult.reason));
      }
      if (profileResult.status === 'fulfilled' && Array.isArray(profileResult.value)) {
        setProfiles(profileResult.value);
      }
      if (mcpResult.status === 'fulfilled' && Array.isArray(mcpResult.value)) {
        setMcpServers(mcpResult.value);
      } else if (capResult.status === 'fulfilled' && Array.isArray(capResult.value?.mcpServers)) {
        setMcpServers(capResult.value.mcpServers);
      }
      if (diagResult.status === 'fulfilled') {
        setDiagnostics(diagResult.value);
      }
    } catch (caught) {
      setError(errorMessage(caught));
      pushToast({ variant: 'error', title: errorTitle(caught), description: errorMessage(caught) });
    } finally {
      setLoading(false);
    }
  }

  async function handleRefreshMcp(serverId: string): Promise<void> {
    if (refreshingMcpId) return;
    setRefreshingMcpId(serverId);
    try {
      const refreshed = await api.refreshMcpServer(serverId);
      setMcpServers((current) => current.map((item) => item.serverId === serverId ? refreshed : item));
      pushToast({
        variant: refreshed.available ? 'success' : 'info',
        title: `MCP ${serverId} 已刷新`,
        description: refreshed.available
          ? `${refreshed.toolCount} 个工具${refreshed.version ? ` · v${refreshed.version}` : ''}`
          : (refreshed.errorMessage ?? '服务暂不可用'),
      });
    } catch (caught) {
      pushToast({ variant: 'error', title: errorTitle(caught), description: errorMessage(caught) });
    } finally {
      setRefreshingMcpId(null);
    }
  }

  useEffect(() => { void load(); }, []);

  async function openSkill(name: string): Promise<void> {
    setSkillLoading(name);
    try {
      setSelectedSkill(await api.getSkill(name));
    } catch (caught) {
      pushToast({ variant: 'error', title: errorTitle(caught), description: errorMessage(caught) });
    } finally {
      setSkillLoading(null);
    }
  }

  const protocols = useMemo(
    () => (Array.isArray(capabilities?.protocols) ? capabilities.protocols : []),
    [capabilities],
  );

  const toolCounts = useMemo(() => {
    const tools = capabilities?.tools ?? [];
    let deferred = 0;
    for (const tool of tools) {
      if (tool.deferred) deferred += 1;
    }
    return {
      total: tools.length,
      eager: tools.length - deferred,
      deferred,
    };
  }, [capabilities]);

  const filtered = useMemo(() => {
    if (!capabilities) return null;
    const contracts = capabilities.outputContracts ?? [];
    const normalized = query.trim().toLowerCase();
    const matchedTools = !normalized
      ? capabilities.tools
      : capabilities.tools.filter((tool) => {
        const tagText = Array.isArray(tool.tags) ? tool.tags.join(' ') : '';
        const deferredText = tool.deferred ? 'deferred 延迟 按需' : 'eager 常驻';
        return `${tool.name} ${tool.description} ${tagText} ${deferredText}`.toLowerCase().includes(normalized);
      });
    const eagerTools = matchedTools.filter((tool) => !tool.deferred);
    const deferredTools = matchedTools.filter((tool) => Boolean(tool.deferred));

    if (!normalized) {
      return {
        tools: matchedTools,
        eagerTools,
        deferredTools,
        skills: capabilities.skills,
        mcpServers,
        profiles,
        outputContracts: contracts,
      };
    }
    return {
      tools: matchedTools,
      eagerTools,
      deferredTools,
      skills: capabilities.skills.filter((skill) => `${skill.name} ${skill.description} ${skill.tags.join(' ')}`.toLowerCase().includes(normalized)),
      mcpServers: mcpServers.filter((server) => `${server.serverId} ${server.endpoint}`.toLowerCase().includes(normalized)),
      profiles: profiles.filter((p) => `${p.id} ${p.displayName} ${p.description}`.toLowerCase().includes(normalized)),
      outputContracts: contracts.filter((contract) => `${contract.id} ${contract.name} ${contract.description} ${contract.strategy}`.toLowerCase().includes(normalized)),
    };
  }, [capabilities, mcpServers, profiles, query]);

  const showDeferredSplit = Boolean(
    capabilities?.toolSearchEnabled || toolCounts.deferred > 0,
  );

  return (
    <div className="h-full overflow-y-auto">
      <div className="sticky top-0 z-10 border-b border-line/70 bg-sidebar/95 px-4 py-3 backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-xs font-semibold text-ink">
              {subTab === 'catalog' ? '已注册能力' : '多协议兼容网关'}
            </h3>
            <p className="mt-0.5 text-[11px] text-faint">
              {subTab === 'catalog'
                ? '查看常驻/延迟工具约束、技能正文、输出合同与 MCP 状态'
                : '一键复制接入示例并直连测试 OpenAI / Anthropic / Gemini / AG-UI / AI SDK'}
            </p>
          </div>
          <IconButton label="刷新能力目录" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          </IconButton>
        </div>

        <div
          className="mt-2.5 grid grid-cols-2 gap-1 rounded-xl border border-line/70 bg-subtle/80 p-1"
          role="tablist"
          aria-label="能力子视图"
        >
          <button
            ref={(el) => { subTabRefs.current.catalog = el; }}
            id={`${subTabIdPrefix}-tab-catalog`}
            type="button"
            role="tab"
            aria-selected={subTab === 'catalog'}
            aria-controls={subTab === 'catalog' ? `${subTabIdPrefix}-panel-catalog` : undefined}
            tabIndex={subTab === 'catalog' ? 0 : -1}
            onClick={() => setSubTab('catalog')}
            onKeyDown={handleSubTabKeyDown}
            className={cn(
              'flex h-7 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              subTab === 'catalog' ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:text-ink',
            )}
          >
            <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
            <span>工具与能力</span>
            {capabilities && (
              <span className="rounded bg-subtle px-1 font-mono text-[9px] tabular-nums text-faint">
                {toolCounts.total}
              </span>
            )}
          </button>
          <button
            ref={(el) => { subTabRefs.current.protocols = el; }}
            id={`${subTabIdPrefix}-tab-protocols`}
            type="button"
            role="tab"
            aria-selected={subTab === 'protocols'}
            aria-controls={subTab === 'protocols' ? `${subTabIdPrefix}-panel-protocols` : undefined}
            tabIndex={subTab === 'protocols' ? 0 : -1}
            onClick={() => setSubTab('protocols')}
            onKeyDown={handleSubTabKeyDown}
            className={cn(
              'flex h-7 items-center justify-center gap-1.5 rounded-lg text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
              subTab === 'protocols' ? 'bg-surface text-accent shadow-sm' : 'text-muted hover:text-ink',
            )}
          >
            <Waypoints className="h-3.5 w-3.5" aria-hidden="true" />
            <span>协议网关</span>
            {protocols.length > 0 && (
              <span className="rounded bg-subtle px-1 font-mono text-[9px] tabular-nums text-faint">
                {protocols.length}
              </span>
            )}
          </button>
        </div>

        {subTab === 'catalog' && (
          <div className="relative mt-2.5">
            <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="过滤 Tools / 标签 / Skills / 合同 / MCP…" aria-label="过滤能力" className="h-9 w-full rounded-xl border border-line bg-surface pl-9 pr-3 text-xs text-ink outline-none placeholder:text-faint focus:border-accent/40 focus:ring-2 focus:ring-accent/10" />
          </div>
        )}
      </div>

      {loading && !capabilities ? (
        <div className="space-y-3 p-4" aria-label="正在加载能力">{[0, 1, 2, 3].map((item) => <div key={item} className="h-24 animate-pulse rounded-xl bg-surface/70" />)}</div>
      ) : error && !capabilities ? (
        <div className="m-4 rounded-xl border border-danger/20 bg-danger/5 p-4 text-xs leading-5 text-muted">
          <p className="font-medium text-danger">能力目录加载失败</p><p className="mt-1 break-words">{error}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => void load()}>重试</Button>
        </div>
      ) : subTab === 'protocols' ? (
        <div
          id={`${subTabIdPrefix}-panel-protocols`}
          role="tabpanel"
          aria-labelledby={`${subTabIdPrefix}-tab-protocols`}
        >
          <ProtocolPlayground protocols={protocols} />
        </div>
      ) : filtered && (
        <div
          id={`${subTabIdPrefix}-panel-catalog`}
          role="tabpanel"
          aria-labelledby={`${subTabIdPrefix}-tab-catalog`}
          className="space-y-6 p-4"
        >
          <CapabilitySection title="Tools" count={filtered.tools.length} icon={Wrench}>
            {showDeferredSplit && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/15 bg-accent/[0.04] px-3 py-2"
                title="延迟工具在首轮不注入模型上下文，仅当模型调用 tool_search 命中后才按需解锁"
              >
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-accent">
                  <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {capabilities?.toolSearchEnabled ? 'Tool Search 已启用' : '包含延迟工具'}
                </span>
                <span className="font-mono text-[10px] tabular-nums text-muted">
                  {toolCounts.eager} 常驻 · {toolCounts.deferred} 延迟
                </span>
              </div>
            )}

            {showDeferredSplit && filtered.deferredTools.length > 0 ? (
              <div className="space-y-3">
                {filtered.eagerTools.length > 0 && (
                  <div className="space-y-2">
                    <p className="px-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-faint">
                      常驻工具 · Eager ({filtered.eagerTools.length})
                    </p>
                    {filtered.eagerTools.map((tool) => (
                      <ToolCapabilityCard key={tool.name} tool={tool} onSelect={setSelectedTool} />
                    ))}
                  </div>
                )}
                <div className="space-y-2">
                  <p className="px-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-cyan">
                    按需延迟工具 · Deferred ({filtered.deferredTools.length})
                  </p>
                  {filtered.deferredTools.map((tool) => (
                    <ToolCapabilityCard key={tool.name} tool={tool} onSelect={setSelectedTool} />
                  ))}
                </div>
              </div>
            ) : (
              filtered.tools.map((tool) => (
                <ToolCapabilityCard key={tool.name} tool={tool} onSelect={setSelectedTool} />
              ))
            )}
            {!filtered.tools.length && <EmptyCapability text="没有匹配的 Tools" />}
          </CapabilitySection>

          <CapabilitySection title="Skills" count={filtered.skills.length} icon={Sparkles}>
            {filtered.skills.map((skill) => (
              <button key={skill.name} type="button" onClick={() => void openSkill(skill.name)} disabled={Boolean(skillLoading)} className="group w-full rounded-xl border border-line/80 bg-surface/70 p-3 text-left transition-all hover:border-accent/25 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60">
                <div className="flex items-center gap-2">
                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink group-hover:text-accent">{skill.name}</span>
                  {skillLoading === skill.name && <LoaderCircle className="h-3.5 w-3.5 animate-spin text-accent" />}
                </div>
                <p className="mt-1.5 line-clamp-2 text-[11px] leading-5 text-muted">{skill.description || '点击阅读完整 SKILL.md'}</p>
                <div className="mt-2 flex flex-wrap gap-1">
                  {skill.tags.map((tag) => <span key={tag} className="rounded-md bg-subtle px-1.5 py-0.5 text-[9px] text-faint">{tag}</span>)}
                </div>
                <p className="mt-2 truncate font-mono text-[9px] text-faint">{skill.sourceId}</p>
              </button>
            ))}
            {!filtered.skills.length && <EmptyCapability text="没有匹配的 Skills" />}
          </CapabilitySection>

          <CapabilitySection title="结构化输出合同" count={filtered.outputContracts.length} icon={Braces}>
            {filtered.outputContracts.map((contract) => (
              <div key={contract.id} className="rounded-xl border border-line/80 bg-surface/70 p-3">
                <div className="flex items-center gap-2">
                  <Braces className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">{contract.name}</span>
                  <span className="rounded-md bg-accent/[0.08] px-1.5 py-0.5 font-mono text-[9px] font-medium text-accent">{contract.strategy}</span>
                </div>
                {contract.description && <p className="mt-1.5 line-clamp-2 text-[11px] leading-5 text-muted">{contract.description}</p>}
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9px] text-faint">{contract.id}</span>
                  <span className="rounded-md bg-subtle px-1.5 py-0.5 text-[9px] text-muted">最多纠正 {contract.maxCorrectionAttempts} 次</span>
                </div>
              </div>
            ))}
            {!filtered.outputContracts.length && <EmptyCapability text="没有匹配的结构化输出合同" />}
          </CapabilitySection>

          <CapabilitySection title="Agent Profiles" count={filtered.profiles.length} icon={UserCog}>
            {filtered.profiles.map((profile) => (
              <div key={profile.id} className="rounded-xl border border-line/80 bg-surface/70 p-3">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs font-semibold text-ink">{profile.displayName}</span>
                  <span className="rounded-md bg-accent/[0.08] px-1.5 py-0.5 font-mono text-[9px] text-accent">{profile.id}</span>
                </div>
                {profile.description && <p className="mt-1 line-clamp-2 text-[11px] leading-5 text-muted">{profile.description}</p>}
                <div className="mt-2 flex flex-wrap gap-1.5 text-[10px] text-faint">
                  {profile.defaultModel && <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono">{profile.defaultModel}</span>}
                  {profile.thinkingLevel && <span className="rounded-md bg-subtle px-1.5 py-0.5">thinking: {profile.thinkingLevel}</span>}
                  <span className="rounded-md bg-subtle px-1.5 py-0.5">{profile.allowedTools.length} 个工具</span>
                </div>
              </div>
            ))}
            {!filtered.profiles.length && <EmptyCapability text="暂无已注册角色配置" />}
          </CapabilitySection>

          <CapabilitySection title="MCP Servers" count={filtered.mcpServers.length} icon={Server}>
            {filtered.mcpServers.map((server) => (
              <div key={server.serverId} className="rounded-xl border border-line/80 bg-surface/70 p-3">
                <div className="flex items-center gap-2">
                  {server.available ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-danger" />}
                  <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink">{server.serverId}</span>
                  <span className={cn('rounded-md px-1.5 py-0.5 text-[9px] font-medium', server.available ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger')}>{server.available ? '在线' : '离线'}</span>
                  <button
                    type="button"
                    disabled={refreshingMcpId === server.serverId}
                    onClick={() => void handleRefreshMcp(server.serverId)}
                    aria-label={`刷新 MCP 服务 ${server.serverId}`}
                    title="手动刷新目录"
                    className="flex h-6 w-6 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5', refreshingMcpId === server.serverId && 'animate-spin')} />
                  </button>
                </div>
                <p className="mt-2 break-all font-mono text-[10px] leading-4 text-faint">{server.endpoint}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-muted">
                  <span>{server.toolCount} 个工具</span>
                  {server.version && (
                    <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9px] text-faint">
                      catalog v{server.version}
                    </span>
                  )}
                </div>
                {server.errorMessage && <p className="mt-2 break-words rounded-lg bg-danger/5 p-2 text-[10px] leading-4 text-danger">{server.errorMessage}</p>}
              </div>
            ))}
            {!filtered.mcpServers.length && <EmptyCapability text="没有匹配的 MCP Servers" />}
          </CapabilitySection>

          {diagnostics && (() => {
            const runtimeVersion = diagnostics.version ?? diagnostics.frameworkVersion ?? diagnostics.runtimeVersion;
            const issues = Array.isArray(diagnostics.validationIssues) ? diagnostics.validationIssues : [];
            return (
              <CapabilitySection
                title="运行诊断 (只读)"
                count={issues.length}
                icon={Activity}
              >
                <div className="rounded-xl border border-line/80 bg-surface/70 p-3 text-[11px]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={cn(
                      'rounded-md px-1.5 py-0.5 text-[10px] font-semibold',
                      issues.length ? 'bg-warning/10 text-warning' : 'bg-success/10 text-success',
                    )}>
                      {issues.length ? `发现 ${issues.length} 项校验提示` : '校验正常'}
                    </span>
                    {runtimeVersion && (
                      <span className="font-mono text-[10px] text-faint">Ja {runtimeVersion}</span>
                    )}
                    {diagnostics.storeKind && (
                      <span className="rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-muted">
                        store: {diagnostics.storeKind}
                      </span>
                    )}
                    {typeof diagnostics.activeSessions === 'number' && (
                      <span className="text-[10px] text-faint">
                        活跃会话 {diagnostics.activeSessions} · 运行中 {diagnostics.activeRuns ?? 0}
                      </span>
                    )}
                  </div>
                  {issues.length > 0 && (
                    <ul className="mt-2.5 space-y-1.5">
                      {issues.map((rawIssue, idx) => {
                        const issue = normalizeValidationIssue(rawIssue);
                        const isError = issue.severity === 'ERROR' || issue.severity === 'DANGER' || issue.severity === 'CRITICAL';
                        const isInfo = issue.severity === 'INFO';
                        return (
                          <li
                            key={`${issue.code ?? 'issue'}-${issue.field ?? idx}-${idx}`}
                            className={cn(
                              'flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[10.5px] leading-4',
                              isError
                                ? 'bg-danger/[0.08] text-danger'
                                : isInfo
                                  ? 'bg-accent/[0.07] text-accent'
                                  : 'bg-warning/[0.07] text-warning',
                            )}
                          >
                            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {issue.severity && (
                                  <span
                                    className={cn(
                                      'rounded px-1 py-0.5 font-mono text-[9px] font-semibold uppercase leading-none',
                                      isError
                                        ? 'bg-danger/15 text-danger'
                                        : isInfo
                                          ? 'bg-accent/15 text-accent'
                                          : 'bg-warning/15 text-warning',
                                    )}
                                  >
                                    {issue.severity}
                                  </span>
                                )}
                                {issue.code && (
                                  <span className="rounded bg-surface/80 px-1 py-0.5 font-mono text-[9px] text-muted">
                                    {issue.code}
                                  </span>
                                )}
                                {issue.field && (
                                  <span className="rounded bg-surface/80 px-1 py-0.5 font-mono text-[9px] text-faint">
                                    {issue.field}
                                  </span>
                                )}
                              </div>
                              <p className="break-words">{issue.message}</p>
                              {issue.suggestion && (
                                <p className="break-words text-[10px] text-muted">
                                  建议：{issue.suggestion}
                                </p>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </CapabilitySection>
            );
          })()}
        </div>
      )}

      <Modal open={Boolean(selectedTool)} onClose={() => setSelectedTool(null)} title={selectedTool?.name ?? '工具 Schema'} description={selectedTool?.description} size="xl" footer={<Button onClick={() => setSelectedTool(null)}>关闭</Button>}>
        {selectedTool && (
          <div>
            <div className="mb-4 flex flex-wrap gap-2">
              {selectedTool.deferred && <CapabilityBadge icon={Clock3} label="延迟按需加载 (Deferred)" tone="cyan" />}
              {selectedTool.readOnly && <CapabilityBadge icon={Eye} label="只读工具" />}
              {selectedTool.concurrencySafe && <CapabilityBadge icon={Layers} label="并发安全" />}
              {selectedTool.requiresApproval && <CapabilityBadge icon={ShieldCheck} label="需要审批" warning />}
              {Array.isArray(selectedTool.tags) && selectedTool.tags.map((tag) => (
                <span key={tag} className="rounded-md bg-subtle px-2 py-0.5 font-mono text-[10px] text-faint">
                  #{tag}
                </span>
              ))}
            </div>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-faint">Input JSON Schema</h3>
            <pre className="max-h-[55dvh] overflow-auto rounded-xl border border-line bg-subtle p-4 font-mono text-[11px] leading-5 text-muted">{prettyValue(selectedTool.inputSchema) || '未提供 Schema'}</pre>
          </div>
        )}
      </Modal>

      <Modal open={Boolean(selectedSkill)} onClose={() => setSelectedSkill(null)} title={selectedSkill?.name ?? 'Skill'} description={selectedSkill?.description} size="xl" footer={<Button onClick={() => setSelectedSkill(null)}>关闭</Button>}>
        {selectedSkill && (
          <article>
            <div className="mb-4 flex flex-wrap gap-1.5">{selectedSkill.tags.map((tag) => <span key={tag} className="rounded-md bg-accent/[0.07] px-2 py-1 text-[10px] text-accent">{tag}</span>)}</div>
            <MarkdownView content={selectedSkill.body} />
          </article>
        )}
      </Modal>
    </div>
  );
}

/** Compact tool capability card highlighting deferred status and searchable tags alongside safety flags. */
function ToolCapabilityCard({ tool, onSelect }: { tool: ToolCapability; onSelect: (tool: ToolCapability) => void }) {
  const tags = Array.isArray(tool.tags) ? tool.tags.filter((tag) => typeof tag === 'string' && tag.trim()) : [];
  const hasSafetyFlags = tool.readOnly || tool.concurrencySafe || tool.requiresApproval;

  return (
    <button
      type="button"
      onClick={() => onSelect(tool)}
      className={cn(
        'group w-full rounded-xl border p-3 text-left transition-all hover:border-accent/25 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
        tool.deferred ? 'border-line/70 bg-surface/55' : 'border-line/80 bg-surface/70',
      )}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink group-hover:text-accent">
          {tool.name}
        </span>
        {tool.deferred ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-cyan/10 px-1.5 py-0.5 text-[9px] font-medium text-cyan ring-1 ring-inset ring-cyan/20"
            title="首轮不占用上下文，需经 tool_search 命中后按需加载"
          >
            <Clock3 className="h-2.5 w-2.5" aria-hidden="true" />
            Deferred
          </span>
        ) : (
          <Blocks className="h-3.5 w-3.5 text-faint" aria-hidden="true" />
        )}
      </div>
      <p className="mt-1.5 line-clamp-2 text-[11px] leading-5 text-muted">{tool.description || '暂无描述'}</p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {tool.readOnly && <CapabilityBadge icon={Eye} label="只读" />}
        {tool.concurrencySafe && <CapabilityBadge icon={Layers} label="并行" />}
        {tool.requiresApproval && <CapabilityBadge icon={ShieldCheck} label="审批" warning />}
        {!hasSafetyFlags && <span className="text-[10px] text-faint">标准执行</span>}
      </div>
      {tags.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {tags.map((tag) => (
            <span key={tag} className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9px] text-faint">
              #{tag}
            </span>
          ))}
        </div>
      )}
    </button>
  );
}

function CapabilitySection({ title, count, icon: Icon, children }: { title: string; count: number; icon: typeof Wrench; children: ReactNode }) {
  return (
    <section>
      <header className="mb-2.5 flex items-center gap-2 px-1">
        <Icon className="h-3.5 w-3.5 text-faint" />
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">{title}</h3>
        <span className="rounded-md bg-subtle px-1.5 py-0.5 font-mono text-[9px] tabular-nums text-faint">{count}</span>
      </header>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function CapabilityBadge({
  icon: Icon,
  label,
  warning,
  tone,
}: {
  icon: typeof Eye;
  label: string;
  warning?: boolean;
  tone?: 'cyan';
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[9px] font-medium',
        warning
          ? 'bg-warning/10 text-warning ring-1 ring-inset ring-warning/25'
          : tone === 'cyan'
            ? 'bg-cyan/10 text-cyan ring-1 ring-inset ring-cyan/20'
            : 'bg-subtle text-muted',
      )}
    >
      <Icon className="h-3 w-3" />
      {label}
    </span>
  );
}

function EmptyCapability({ text }: { text: string }) {
  return <div className="rounded-xl border border-dashed border-line px-3 py-5 text-center text-[11px] text-faint">{text}</div>;
}

interface NormalizedValidationIssue {
  severity: string | null;
  code: string | null;
  field: string | null;
  message: string;
  suggestion: string | null;
}

/** Normalizes both legacy string issues and structured RuntimeValidationIssue objects safely for rendering. */
function normalizeValidationIssue(issue: string | RuntimeValidationIssue | unknown): NormalizedValidationIssue {
  if (typeof issue === 'string') {
    return { severity: null, code: null, field: null, message: issue, suggestion: null };
  }
  if (issue && typeof issue === 'object') {
    const record = issue as RuntimeValidationIssue;
    const message = typeof record.message === 'string' && record.message.trim()
      ? record.message.trim()
      : prettyValue(record);
    return {
      severity: typeof record.severity === 'string' && record.severity.trim() ? record.severity.trim().toUpperCase() : null,
      code: typeof record.code === 'string' && record.code.trim() ? record.code.trim() : null,
      field: typeof record.field === 'string' && record.field.trim() ? record.field.trim() : null,
      message,
      suggestion: typeof record.suggestion === 'string' && record.suggestion.trim() ? record.suggestion.trim() : null,
    };
  }
  return { severity: null, code: null, field: null, message: String(issue ?? ''), suggestion: null };
}
