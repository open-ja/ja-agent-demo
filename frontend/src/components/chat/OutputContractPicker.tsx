import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import type { OutputContract } from '../../types';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';

export interface OutputContractPickerProps {
  contracts: OutputContract[];
  selectedId: string | null;
  strategy: string;
  onChange: (contractId: string | null, strategy?: string) => void;
}

const STRATEGY_OPTIONS = [
  { value: 'AUTO', label: '自动选择', hint: '优先使用 Provider 原生 Schema，不兼容时自动回退工具模式' },
  { value: 'NATIVE_JSON_SCHEMA', label: '原生 Schema', hint: '使用 Provider 原生结构化输出能力' },
  { value: 'TOOL_FALLBACK', label: '工具回退', hint: '通过受约束的工具调用收集并校验结构化 JSON' },
] as const;

function normalizeStrategy(value: string): string {
  return STRATEGY_OPTIONS.some((option) => option.value === value) ? value : 'AUTO';
}

function formatSchema(schema: Record<string, unknown>): string {
  try {
    return JSON.stringify(schema, null, 2);
  } catch {
    return '{}';
  }
}

interface PickerSelectProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  children: ReactNode;
}

function PickerSelect({ label, value, onChange, disabled, children }: PickerSelectProps) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[11px] font-medium text-muted">{label}</span>
      <span className="relative block">
        <select
          aria-label={label}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          className="h-9 w-full appearance-none rounded-xl border border-line bg-surface pl-3 pr-8 text-xs text-ink shadow-sm outline-none transition-colors focus:border-accent/50 focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {children}
        </select>
        <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
      </span>
    </label>
  );
}

/**
 * Compact composer pill plus anchored popover. Draft selections stay local until "使用此模板"
 * is applied so closing via Escape/outside click never mutates the active run configuration.
 */
export function OutputContractPicker({ contracts, selectedId, strategy, onChange }: OutputContractPickerProps) {
  const [open, setOpen] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(selectedId);
  const [draftStrategy, setDraftStrategy] = useState<string>(() => normalizeStrategy(strategy));
  const [schemaOpen, setSchemaOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const schemaId = useId();

  const selectedContract = contracts.find((contract) => contract.id === selectedId) ?? null;
  const draftContract = draftId ? contracts.find((contract) => contract.id === draftId) ?? null : null;
  const activeStrategy = STRATEGY_OPTIONS.find((option) => option.value === draftStrategy) ?? STRATEGY_OPTIONS[0];

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: Event): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', handleOutside, true);
    document.addEventListener('mousedown', handleOutside, true);
    document.addEventListener('click', handleOutside, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutside, true);
      document.removeEventListener('mousedown', handleOutside, true);
      document.removeEventListener('click', handleOutside, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  function openPopover(): void {
    setDraftId(selectedContract ? selectedContract.id : null);
    setDraftStrategy(normalizeStrategy(strategy));
    setSchemaOpen(false);
    setOpen(true);
  }

  function togglePopover(): void {
    if (open) {
      setOpen(false);
      return;
    }
    openPopover();
  }

  function closePopover(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }

  function handleApply(): void {
    onChange(draftId, draftStrategy);
    closePopover(true);
  }

  function handleClear(): void {
    onChange(null);
    closePopover(true);
  }

  return (
    <div ref={rootRef} className="relative inline-flex min-w-0 shrink-0">
      {selectedContract ? (
        <div className="inline-flex h-8 max-w-[240px] items-center rounded-xl border border-accent/25 bg-accent/[0.08] text-accent shadow-sm">
          <button
            ref={triggerRef}
            type="button"
            onClick={togglePopover}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            title={`结构化输出：${selectedContract.name}`}
            className="flex h-full min-w-0 items-center gap-1.5 rounded-l-xl pl-2.5 pr-1.5 text-xs font-medium transition-colors hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span aria-hidden="true" className="font-mono text-[11px] font-semibold leading-none">{'{}'}</span>
            <span className="truncate">{selectedContract.name}</span>
          </button>
          <button
            type="button"
            onClick={handleClear}
            aria-label="清除结构化输出模板"
            title="清除结构化输出模板"
            className="flex h-full items-center rounded-r-xl px-1.5 text-accent/75 transition-colors hover:bg-accent/10 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={togglePopover}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          title="配置结构化输出"
          className={cn(
            'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            open
              ? 'border-accent/30 bg-accent/[0.08] text-accent'
              : 'border-transparent text-muted hover:bg-subtle hover:text-ink',
          )}
        >
          <span aria-hidden="true" className="font-mono text-[11px] font-semibold leading-none">{'{}'}</span>
          结构化输出
        </button>
      )}

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label="结构化输出设置"
          className="absolute bottom-full left-0 z-50 mb-2 w-[min(22rem,calc(100vw-2.5rem))] animate-fade-slide rounded-2xl border border-line bg-surface p-4 shadow-float"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-accent/10 font-mono text-[10px] font-semibold text-accent" aria-hidden="true">
                {'{}'}
              </span>
              <h3 className="text-xs font-semibold text-ink">结构化输出</h3>
            </div>
            <button
              type="button"
              onClick={() => closePopover(true)}
              aria-label="关闭结构化输出设置"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-faint transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-3 space-y-3">
            <PickerSelect label="输出模板" value={draftId ?? ''} onChange={(value) => setDraftId(value || null)}>
              <option value="">无（自由文本）</option>
              {contracts.map((contract) => (
                <option key={contract.id} value={contract.id}>{contract.name}</option>
              ))}
            </PickerSelect>

            {draftContract?.description && (
              <p className="rounded-lg bg-subtle/60 px-2.5 py-2 text-[11px] leading-5 text-muted">{draftContract.description}</p>
            )}
            {!draftContract && contracts.length === 0 && (
              <p className="text-[11px] leading-5 text-faint">当前没有可用的结构化输出模板。</p>
            )}

            <div>
              <PickerSelect label="输出策略" value={draftStrategy} onChange={setDraftStrategy}>
                {STRATEGY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </PickerSelect>
              <p className="mt-1 text-[10px] leading-4 text-faint">{activeStrategy.hint}</p>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-line/70 bg-subtle/50 px-3 py-2 text-[11px]">
              <span className="text-muted">校验纠正</span>
              <span className="font-medium tabular-nums text-ink">
                {draftContract ? `${draftContract.maxCorrectionAttempts} 次` : '—'}
              </span>
            </div>

            <div className="overflow-hidden rounded-xl border border-line/70">
              <button
                type="button"
                aria-expanded={schemaOpen}
                aria-controls={schemaId}
                onClick={() => setSchemaOpen((current) => !current)}
                className="flex w-full items-center gap-1.5 bg-subtle/30 px-3 py-2 text-left text-[11px] font-medium text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
              >
                <ChevronRight className={cn('h-3.5 w-3.5 transition-transform duration-150', schemaOpen && 'rotate-90')} aria-hidden="true" />
                查看 JSON Schema
              </button>
              {schemaOpen && (
                <div id={schemaId} className="border-t border-line/70 bg-surface p-2">
                  {draftContract ? (
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/60 bg-subtle/50 p-2.5 font-mono text-[10.5px] leading-5 text-ink">
                      {formatSchema(draftContract.schema)}
                    </pre>
                  ) : (
                    <p className="px-1 py-2 text-[11px] leading-5 text-faint">选择输出模板后可查看对应的 JSON Schema。</p>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="mt-4 flex items-center justify-end gap-2">
            <Button type="button" variant="primary" size="sm" onClick={handleApply}>使用此模板</Button>
          </div>
        </div>
      )}
    </div>
  );
}
