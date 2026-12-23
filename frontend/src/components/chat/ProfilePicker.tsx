/* SPDX-License-Identifier: Apache-2.0 */
import { useId, useRef, useState } from 'react';
import { Check, ChevronDown, Sparkles, X } from 'lucide-react';
import type { ProfileSummary } from '../../types';
import { cn } from '../../lib/utils';
import { Popover } from '../ui/Popover';

export interface ProfilePickerProps {
  profiles: ProfileSummary[];
  selectedId: string | null;
  onChange: (profileId: string | null) => void;
  disabled?: boolean;
}

/**
 * Compact role profile selector on the left side of the Composer using the collision-aware Popover.
 * Applies strictly to new runs; switching profiles never mutates an active or historical run.
 *
 * @author kongweiguang
 */
export function ProfilePicker({ profiles, selectedId, onChange, disabled }: ProfilePickerProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  if (!profiles.length) return null;

  const selected = profiles.find((item) => item.id === selectedId) ?? profiles[0] ?? null;

  function choose(profileId: string | null): void {
    onChange(profileId);
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }

  return (
    <div className="relative inline-flex shrink-0">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={selected ? `${selected.displayName}：${selected.description}` : '选择角色配置'}
        className={cn(
          'inline-flex h-8 max-w-[168px] items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50',
          open
            ? 'border-accent/30 bg-accent/[0.08] text-accent'
            : 'border-line/80 bg-subtle/60 text-ink hover:border-accent/25 hover:bg-subtle',
        )}
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        <span className="truncate">{selected?.displayName ?? '默认角色'}</span>
        <ChevronDown
          className={cn('h-3 w-3 shrink-0 text-faint transition-transform duration-150', open && 'rotate-180')}
          aria-hidden="true"
        />
      </button>

      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        id={panelId}
        role="listbox"
        ariaLabel="选择 Agent 角色配置（仅应用于新运行）"
        preferredPlacement="top"
        align="start"
        widthPx={320}
        className="p-2"
      >
        <div className="flex items-center justify-between gap-2 px-2 pb-1.5 pt-1">
          <div>
            <p className="text-xs font-semibold text-ink">角色配置</p>
            <p className="text-[11px] text-faint">仅对新发起的运行生效</p>
          </div>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              requestAnimationFrame(() => triggerRef.current?.focus());
            }}
            aria-label="关闭角色选择"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="mt-1 space-y-1">
          {profiles.map((profile) => {
            const active = selected?.id === profile.id;
            return (
              <button
                key={profile.id}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => choose(profile.id)}
                className={cn(
                  'flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                  active ? 'bg-accent/[0.08]' : 'hover:bg-subtle/80',
                )}
              >
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                  {active && <Check className="h-3.5 w-3.5 text-accent" aria-hidden="true" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className={cn('truncate text-xs font-semibold', active ? 'text-accent' : 'text-ink')}>
                      {profile.displayName}
                    </span>
                    {profile.defaultModel && (
                      <span className="truncate rounded bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-faint">
                        {profile.defaultModel}
                      </span>
                    )}
                  </span>
                  {profile.description && (
                    <span className="mt-0.5 line-clamp-2 block text-[11px] leading-4 text-muted">
                      {profile.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </Popover>
    </div>
  );
}
