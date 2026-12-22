import { useState } from 'react';
import { Clock3, GitBranch, Plus } from 'lucide-react';
import type { ChildRun } from '../../types';
import { hasNonTerminalChildRuns } from '../../lib/childRuns.ts';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';
import { ChildRunCard } from './ChildRunCard';

interface ChildRunListProps {
  children: ChildRun[];
  onOpenSession: (childSessionId: string) => void;
  onSpawnClick?: () => void;
  onWaitChildren?: () => Promise<unknown> | void;
  onCancelChild?: (childRunId: string) => Promise<boolean> | void;
  className?: string;
}

/** Lists child runs under a compact header and exposes spawn, bounded wait, and cancel controls. */
export function ChildRunList({
  children,
  onOpenSession,
  onSpawnClick,
  onWaitChildren,
  onCancelChild,
  className,
}: ChildRunListProps) {
  const [waiting, setWaiting] = useState(false);
  const items = Array.isArray(children) ? children : [];
  if (!items.length && !onSpawnClick) return null;
  const hasActive = hasNonTerminalChildRuns(items);

  async function handleWait(): Promise<void> {
    if (!onWaitChildren || waiting) return;
    setWaiting(true);
    try {
      await onWaitChildren();
    } finally {
      setWaiting(false);
    }
  }

  return (
    <section className={cn('space-y-2', className)} aria-label="关联子任务">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden="true" />
          <span className="truncate">关联子任务 ({items.length})</span>
        </div>
        <div className="flex items-center gap-1.5">
          {hasActive && onWaitChildren && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={waiting}
              disabled={waiting}
              onClick={() => void handleWait()}
              className="h-7 px-2.5 text-[11px]"
              title="有界等待运行中的子任务返回结果"
            >
              {!waiting && <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />}
              等待完成
            </Button>
          )}
          {onSpawnClick && (
            <Button
              type="button"
              size="sm"
              variant="soft"
              onClick={onSpawnClick}
              className="h-7 px-2.5 text-[11px]"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              新建子任务
            </Button>
          )}
        </div>
      </header>

      {items.length > 0 ? (
        <div className="space-y-2">
          {items.map((child) => (
            <ChildRunCard
              key={`${child.parentRunId}:${child.childRunId}:${child.childSessionId}`}
              child={child}
              onOpenSession={onOpenSession}
              onCancel={onCancelChild}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-line bg-subtle/30 px-3 py-4 text-center text-[11px] leading-5 text-faint">
          还没有关联子任务，点击「新建子任务」把工作交给独立会话执行。
        </div>
      )}
    </section>
  );
}
