import { useMemo, useState } from 'react';
import {
  Archive,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  UserRound,
  Wrench,
} from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import type { SessionTreeNode } from '../../types';
import { cn, roleLabel, truncate } from '../../lib/utils';
import { Button, IconButton } from '../ui/Button';

interface TreeBranchProps {
  node: SessionTreeNode;
  depth: number;
  childrenMap: Map<string, SessionTreeNode[]>;
  tipEntryId: string | null;
  branchingId: string | null;
  disabled: boolean;
  onSelect: (entryId: string) => void;
}

const MAX_TREE_INDENT = 4;

const roleColors: Record<string, string> = {
  user: 'bg-cyan',
  assistant: 'bg-accent',
  tool: 'bg-warning',
  system: 'bg-faint',
  compaction: 'bg-success',
};

/** Only real forks add indentation so long linear chains stay aligned and easy to scan. */
function TreeBranch({ node, depth, childrenMap, tipEntryId, branchingId, disabled, onSelect }: TreeBranchProps) {
  const children = childrenMap.get(node.id) ?? [];
  const branching = children.length > 1;
  const canIndent = branching && depth < MAX_TREE_INDENT;
  const childDepth = branching ? Math.min(depth + 1, MAX_TREE_INDENT) : depth;
  const isTip = node.id === tipEntryId;
  const isCompactionNode = node.role === 'compaction' || node.type.toLowerCase().includes('compact');
  const displayRole = isCompactionNode ? 'compaction' : node.role;
  const RoleIcon = isCompactionNode
    ? Archive
    : node.role === 'user' ? UserRound : node.role === 'tool' ? Wrench : node.role === 'system' ? Archive : Sparkles;
  return (
    <div className="relative">
      <button
        type="button"
        disabled={disabled || Boolean(branchingId)}
        onClick={() => onSelect(node.id)}
        className={cn(
          'group relative flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-wait disabled:opacity-60',
          isTip ? 'border-accent/25 bg-accent/[0.08]' : node.onActivePath ? 'border-transparent bg-accent/[0.035] hover:bg-accent/[0.07]' : 'border-transparent opacity-60 hover:bg-surface hover:opacity-100',
        )}
        title={node.onActivePath ? '点击从此节点分叉继续探索' : '此节点不在当前活跃路径，点击切换到此分支'}
      >
        <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full ring-2 ring-surface', roleColors[displayRole] ?? 'bg-faint', isTip && 'animate-soft-pulse')} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <RoleIcon className={cn('h-3.5 w-3.5 shrink-0', isCompactionNode ? 'text-success' : 'text-faint')} />
            <span className={cn('text-[11px] font-medium', isCompactionNode ? 'text-success' : 'text-muted')}>{roleLabel(displayRole)}</span>
            <span className="font-mono text-[9px] text-faint">r{node.revision}</span>
            {isTip && <span className="rounded bg-[rgb(var(--accent-solid))] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[rgb(var(--on-accent-solid))]">当前</span>}
            {branchingId === node.id && <LoaderCircle className="h-3 w-3 animate-spin text-accent" />}
          </span>
          <span className="mt-1 line-clamp-2 block text-[11px] leading-[1.55] text-muted group-hover:text-ink">{truncate(node.preview, 120) || '（空消息）'}</span>
          <span className="mt-1 block truncate font-mono text-[9px] text-faint">{node.id}</span>
        </span>
      </button>
      {children.length > 0 && (
        <div className={cn('relative mt-1', branching && canIndent && 'ml-[14px] pl-1.5')}>
          {branching && (
            <span
              aria-hidden="true"
              className={cn('pointer-events-none absolute inset-y-1 w-px rounded-full', node.onActivePath ? 'bg-accent/25' : 'bg-line')}
              style={{ left: canIndent ? 0 : -8 }}
            />
          )}
          <div className={cn(children.length > 1 && 'space-y-1.5')}>
            {children.map((child) => (
              <TreeBranch
                key={child.id}
                node={child}
                depth={childDepth}
                childrenMap={childrenMap}
                tipEntryId={tipEntryId}
                branchingId={branchingId}
                disabled={disabled}
                onSelect={onSelect}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Tree actions use the same branch/compact commands as the message canvas and header. */
export function SessionTreePanel() {
  const { tree, treeLoading, treeError, detail, isRunning, isWaitingApproval, interactionState, isCompacting, refreshTree, branchTo, compactSession, selectedSessionId } = useStudio();
  const [branchingId, setBranchingId] = useState<string | null>(null);
  const childrenMap = useMemo(() => {
    const map = new Map<string, SessionTreeNode[]>();
    const ids = new Set((tree?.nodes ?? []).map((node) => node.id));
    for (const node of tree?.nodes ?? []) {
      const parentId = node.parentId && ids.has(node.parentId) ? node.parentId : '__root__';
      map.set(parentId, [...(map.get(parentId) ?? []), node]);
    }
    for (const siblings of map.values()) {
      siblings.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || a.revision - b.revision);
    }
    return map;
  }, [tree]);
  const roots = childrenMap.get('__root__') ?? [];
  const tipEntryId = detail?.tipEntryId ?? tree?.tipEntryId ?? null;
  /**
   * P2: ONE shared eligibility check matching useSessionCatalog's `blockingRunForSession` —
   * branch switching and manual compaction are both blocked while a run is executing OR
   * suspended waiting for approval (SUSPENDED).
   */
  const actionsBlocked = isRunning || isWaitingApproval || isCompacting;

  async function handleSelect(entryId: string): Promise<void> {
    if (entryId === tipEntryId) return;
    setBranchingId(entryId);
    await branchTo(entryId);
    setBranchingId(null);
  }

  async function handleCompact(): Promise<void> {
    if (isCompacting) return;
    await compactSession();
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-line/70 p-4">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-xs font-semibold text-ink">分支与记忆路径</h3>
            <p className="mt-1 text-[11px] leading-5 text-faint">点击任意历史节点即可从该处分叉继续探索，当前活跃节点已高亮标记。</p>
          </div>
          <IconButton label="刷新会话树" onClick={() => void refreshTree()} disabled={!selectedSessionId || treeLoading}>
            <RefreshCw className={cn('h-4 w-4', treeLoading && 'animate-spin')} />
          </IconButton>
        </div>
        <Button variant="soft" size="sm" className="mt-3 w-full" onClick={() => void handleCompact()} loading={isCompacting} disabled={!selectedSessionId || actionsBlocked || isCompacting}>
          {!isCompacting && <Archive className="h-3.5 w-3.5" />} {isCompacting ? '正在压缩…' : '手动压缩上下文'}
        </Button>
        {actionsBlocked && (
          <p className="mt-2 text-center text-[11px] text-warning">
            {isCompacting
              ? '上下文压缩中，完成后可切换分支'
              : interactionState.isBlocked
                ? `${interactionState.headerLabel}，完成后可切换分支或压缩`
                : '运行结束后可切换分支或压缩'}
          </p>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {treeLoading && !tree ? (
          <div className="space-y-2" aria-label="正在加载会话树">{[0, 1, 2, 3].map((item) => <div key={item} className="h-20 animate-pulse rounded-xl bg-surface/70" style={{ marginLeft: `${item * 8}px` }} />)}</div>
        ) : treeError && !tree ? (
          <div className="rounded-xl border border-danger/20 bg-danger/5 p-4 text-xs leading-5 text-muted">
            <p className="font-medium text-danger">会话树加载失败</p><p className="mt-1 break-words">{treeError}</p>
            <button type="button" onClick={() => void refreshTree()} className="mt-3 font-medium text-accent hover:underline">重新加载</button>
          </div>
        ) : roots.length ? (
          <div className="space-y-1.5">
            {roots.map((node) => (
              <TreeBranch key={node.id} node={node} depth={0} childrenMap={childrenMap} tipEntryId={tipEntryId} branchingId={branchingId} disabled={actionsBlocked} onSelect={(id) => void handleSelect(id)} />
            ))}
          </div>
        ) : (
          <div className="flex h-full min-h-64 flex-col items-center justify-center px-6 text-center">
            <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-accent/[0.07] text-accent"><GitBranch className="h-5 w-5" /></span>
            <p className="mt-3 text-xs font-medium text-muted">还没有分支节点</p>
            <p className="mt-1 text-[11px] leading-5 text-faint">发送第一条消息后，这里会生成可回溯的会话树。</p>
          </div>
        )}
      </div>
      <footer className="flex shrink-0 items-center gap-3 border-t border-line/70 px-4 py-2.5 text-[9px] text-faint">
        <span className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-accent" /> 活跃路径</span>
        <span className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-faint" /> 历史分支</span>
        <span className="ml-auto font-mono">{tree?.nodes.length ?? 0} 个节点</span>
      </footer>
    </div>
  );
}
