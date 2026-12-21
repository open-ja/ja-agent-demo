import { GitBranch, Plus } from 'lucide-react';
import type { ChildRun } from '../../types';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';
import { ChildRunCard } from './ChildRunCard';

interface ChildRunListProps {
  children: ChildRun[];
  onOpenSession: (childSessionId: string) => void;
  onSpawnClick?: () => void;
  className?: string;
}

/** Lists child runs under a compact header and exposes the spawn entry point when available. */
export function ChildRunList({ children, onOpenSession, onSpawnClick, className }: ChildRunListProps) {
  const items = Array.isArray(children) ? children : [];
  if (!items.length && !onSpawnClick) return null;

  return (
    <section className={cn('space-y-2', className)} aria-label="关联子任务">
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden="true" />
          <span className="truncate">关联子任务 ({items.length})</span>
        </div>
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
      </header>

      {items.length > 0 ? (
        <div className="space-y-2">
          {items.map((child) => (
            <ChildRunCard
              key={`${child.parentRunId}:${child.childRunId}:${child.childSessionId}`}
              child={child}
              onOpenSession={onOpenSession}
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
