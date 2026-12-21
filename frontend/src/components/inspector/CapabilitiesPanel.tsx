import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Blocks,
  BookOpen,
  Braces,
  CheckCircle2,
  Eye,
  Layers,
  LoaderCircle,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { api, errorMessage, errorTitle } from '../../lib/api';
import { cn, prettyValue } from '../../lib/utils';
import type { Capabilities, SkillDetail, ToolCapability } from '../../types';
import { useToast } from '../ui/ToastProvider';
import { Button, IconButton } from '../ui/Button';
import { Modal } from '../ui/Modal';
import { MarkdownView } from '../chat/MarkdownView';

/** Capability data is fetched from the backend whenever this inspector is opened. */
export function CapabilitiesPanel() {
  const { pushToast } = useToast();
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedTool, setSelectedTool] = useState<ToolCapability | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillDetail | null>(null);
  const [skillLoading, setSkillLoading] = useState<string | null>(null);

  async function load(): Promise<void> {
    setLoading(true);
    try {
      const result = await api.getCapabilities();
      setCapabilities(result);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
      pushToast({ variant: 'error', title: errorTitle(caught), description: errorMessage(caught) });
    } finally {
      setLoading(false);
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

  const filtered = useMemo(() => {
    if (!capabilities) return null;
    const contracts = capabilities.outputContracts ?? [];
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      return {
        tools: capabilities.tools,
        skills: capabilities.skills,
        mcpServers: capabilities.mcpServers,
        outputContracts: contracts,
      };
    }
    return {
      tools: capabilities.tools.filter((tool) => `${tool.name} ${tool.description}`.toLowerCase().includes(normalized)),
      skills: capabilities.skills.filter((skill) => `${skill.name} ${skill.description} ${skill.tags.join(' ')}`.toLowerCase().includes(normalized)),
      mcpServers: capabilities.mcpServers.filter((server) => `${server.serverId} ${server.endpoint}`.toLowerCase().includes(normalized)),
      outputContracts: contracts.filter((contract) => `${contract.id} ${contract.name} ${contract.description} ${contract.strategy}`.toLowerCase().includes(normalized)),
    };
  }, [capabilities, query]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="sticky top-0 z-10 border-b border-line/70 bg-sidebar/95 p-4 backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-xs font-semibold text-ink">已注册能力</h3>
            <p className="mt-1 text-[11px] text-faint">查看工具约束、技能正文、输出合同与 MCP 连接状态</p>
          </div>
          <IconButton label="刷新能力目录" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          </IconButton>
        </div>
        <div className="relative mt-3">
          <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="过滤 Tools / Skills / 合同 / MCP…" aria-label="过滤能力" className="h-9 w-full rounded-xl border border-line bg-surface pl-9 pr-3 text-xs text-ink outline-none placeholder:text-faint focus:border-accent/40 focus:ring-2 focus:ring-accent/10" />
        </div>
      </div>

      {loading && !capabilities ? (
        <div className="space-y-3 p-4" aria-label="正在加载能力">{[0, 1, 2, 3].map((item) => <div key={item} className="h-24 animate-pulse rounded-xl bg-surface/70" />)}</div>
      ) : error && !capabilities ? (
        <div className="m-4 rounded-xl border border-danger/20 bg-danger/5 p-4 text-xs leading-5 text-muted">
          <p className="font-medium text-danger">能力目录加载失败</p><p className="mt-1 break-words">{error}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => void load()}>重试</Button>
        </div>
      ) : filtered && (
        <div className="space-y-6 p-4">
          <CapabilitySection title="Tools" count={filtered.tools.length} icon={Wrench}>
            {filtered.tools.map((tool) => (
              <button key={tool.name} type="button" onClick={() => setSelectedTool(tool)} className="group w-full rounded-xl border border-line/80 bg-surface/70 p-3 text-left transition-all hover:border-accent/25 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink group-hover:text-accent">{tool.name}</span>
                  <Blocks className="h-3.5 w-3.5 text-faint" />
                </div>
                <p className="mt-1.5 line-clamp-2 text-[11px] leading-5 text-muted">{tool.description || '暂无描述'}</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {tool.readOnly && <CapabilityBadge icon={Eye} label="只读" />}
                  {tool.concurrencySafe && <CapabilityBadge icon={Layers} label="并行" />}
                  {tool.requiresApproval && <CapabilityBadge icon={ShieldCheck} label="审批" warning />}
                  {!tool.readOnly && !tool.concurrencySafe && !tool.requiresApproval && <span className="text-[10px] text-faint">标准执行</span>}
                </div>
              </button>
            ))}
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

          <CapabilitySection title="MCP Servers" count={filtered.mcpServers.length} icon={Server}>
            {filtered.mcpServers.map((server) => (
              <div key={server.serverId} className="rounded-xl border border-line/80 bg-surface/70 p-3">
                <div className="flex items-center gap-2">
                  {server.available ? <CheckCircle2 className="h-4 w-4 text-success" /> : <XCircle className="h-4 w-4 text-danger" />}
                  <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-ink">{server.serverId}</span>
                  <span className={cn('rounded-md px-1.5 py-0.5 text-[9px] font-medium', server.available ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger')}>{server.available ? '已连接' : '不可用'}</span>
                </div>
                <p className="mt-2 break-all font-mono text-[10px] leading-4 text-faint">{server.endpoint}</p>
                <p className="mt-2 text-[10px] text-muted">{server.toolCount} 个工具</p>
                {server.errorMessage && <p className="mt-2 break-words rounded-lg bg-danger/5 p-2 text-[10px] leading-4 text-danger">{server.errorMessage}</p>}
              </div>
            ))}
            {!filtered.mcpServers.length && <EmptyCapability text="没有匹配的 MCP Servers" />}
          </CapabilitySection>
        </div>
      )}

      <Modal open={Boolean(selectedTool)} onClose={() => setSelectedTool(null)} title={selectedTool?.name ?? '工具 Schema'} description={selectedTool?.description} size="xl" footer={<Button onClick={() => setSelectedTool(null)}>关闭</Button>}>
        {selectedTool && (
          <div>
            <div className="mb-4 flex flex-wrap gap-2">
              {selectedTool.readOnly && <CapabilityBadge icon={Eye} label="只读工具" />}
              {selectedTool.concurrencySafe && <CapabilityBadge icon={Layers} label="并发安全" />}
              {selectedTool.requiresApproval && <CapabilityBadge icon={ShieldCheck} label="需要审批" warning />}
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

function CapabilityBadge({ icon: Icon, label, warning }: { icon: typeof Eye; label: string; warning?: boolean }) {
  return <span className={cn('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[9px] font-medium', warning ? 'bg-warning/10 text-warning ring-1 ring-inset ring-warning/25' : 'bg-subtle text-muted')}><Icon className="h-3 w-3" />{label}</span>;
}

function EmptyCapability({ text }: { text: string }) {
  return <div className="rounded-xl border border-dashed border-line px-3 py-5 text-center text-[11px] text-faint">{text}</div>;
}
