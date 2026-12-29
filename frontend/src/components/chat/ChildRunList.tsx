/* SPDX-License-Identifier: Apache-2.0 */
import { useState } from 'react';
import { Clock3, GitBranch, Plus } from 'lucide-react';
import type { ChildRun, SubRunLiveEvent } from '../../types';
import { hasNonTerminalChildRuns, isTerminalChildState } from '../../lib/childRuns.ts';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';
import { ChildRunCard } from './ChildRunCard';

export interface ChildWaitTarget {
  parentRunId: string;
  childRunIds: string[];
}

interface ChildRunListProps {
  children: ChildRun[];
  forwardedSubRunEvents?: SubRunLiveEvent[];
  onOpenSession?: (childSessionId: string) => void;
  onOpenChildSession?: (child: ChildRun) => void;
  onSpawnClick?: () => void;
  spawnDisabled?: boolean;
  spawnDisabledReason?: string | null;
  onWaitChildren?: (target?: ChildWaitTarget) => Promise<unknown> | void;
  onCancelChild?: (childRunId: string) => Promise<boolean> | void;
  className?: string;
}

/**
 * Lists session child runs and always passes explicit `(parentRunId, childRunIds)` targets
 * to the bounded wait endpoint so waiting never accidentally targets an unrelated newer run.
 *
 * @author kongweiguang
 */
export function ChildRunList({
  children,
  forwardedSubRunEvents = [],
  onOpenSession,
  onOpenChildSession,
  onSpawnClick,
  spawnDisabled = false,
  spawnDisabledReason,
  onWaitChildren,
  onCancelChild,
  className,
}: ChildRunListProps) {
  const [waitingParentId, setWaitingParentId] = useState<string | null>(null);
  const items = Array.isArray(children) ? children : [];
  if (!items.length && !onSpawnClick) return null;
  const hasActive = hasNonTerminalChildRuns(items);

  // Pick the newest parent that still owns non-terminal children as the explicit wait target.
  const activeGroups = new Map<string, string[]>();
  for (const child of items) {
    if (!isTerminalChildState(child.state) && child.parentRunId) {
      const list = activeGroups.get(child.parentRunId) ?? [];
      list.push(child.childRunId);
      activeGroups.set(child.parentRunId, list);
    }
  }
  const activeEntries = [...activeGroups.entries()];
  const primaryWaitTarget: ChildWaitTarget | undefined = activeEntries.length > 0
    ? {
      parentRunId: activeEntries[activeEntries.length - 1][0],
      childRunIds: activeEntries[activeEntries.length - 1][1],
    }
    : undefined;

  async function handleWait(target?: ChildWaitTarget): Promise<void> {
    if (!onWaitChildren || waitingParentId) return;
    setWaitingParentId(target?.parentRunId ?? '__all__');
    try {
      await onWaitChildren(target);
    } finally {
      setWaitingParentId(null);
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
          {hasActive && onWaitChildren && primaryWaitTarget && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={waitingParentId !== null}
              disabled={waitingParentId !== null}
              onClick={() => void handleWait(primaryWaitTarget)}
              className="h-7 px-2.5 text-[11px]"
              title={`有界等待父运行 ${primaryWaitTarget.parentRunId} 下 ${primaryWaitTarget.childRunIds.length} 个子任务完成`}
            >
              {waitingParentId === null && <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />}
              等待完成
            </Button>
          )}
          {onSpawnClick && (
            <Button
              type="button"
              size="sm"
              variant="soft"
              disabled={spawnDisabled}
              title={spawnDisabled ? (spawnDisabledReason ?? '当前会话暂无可委派的有效运行') : '新建子任务'}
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
          {items.map((child) => {
            const liveEvents = forwardedSubRunEvents.filter((ev) =>
              (ev.childRunId && ev.childRunId === child.childRunId)
              || (!ev.childRunId && ev.childSessionId && ev.childSessionId === child.childSessionId));
            return (
              <ChildRunCard
                key={`${child.parentRunId}:${child.childRunId}:${child.childSessionId}`}
                child={child}
                liveEvents={liveEvents}
                onOpenSession={onOpenSession}
                onOpenChildSession={onOpenChildSession}
                onCancel={onCancelChild}
              />
            );
          })}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-line bg-subtle/30 px-3 py-4 text-center text-[11px] leading-5 text-faint">
          还没有关联子任务，点击「新建子任务」把工作交给独立会话执行。
        </div>
      )}
    </section>
  );
}
