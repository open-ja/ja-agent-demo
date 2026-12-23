/* SPDX-License-Identifier: Apache-2.0 */
import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import type { OutputContract, OutputMode } from '../../types';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';
import { Popover } from '../ui/Popover';

export interface OutputContractPickerProps {
  contracts: OutputContract[];
  selectedId: string | null;
  strategy: string;
  /** Explicit 3-way output policy; defaults to CONTRACT when selectedId is set, else PROFILE_DEFAULT. */
  outputMode?: OutputMode;
  /** Optional display name of the active profile's default output contract for helpful context. */
  profileDefaultContractName?: string | null;
  onChange: (contractId: string | null, strategy?: string) => void;
  onOutputModeChange?: (mode: OutputMode, contractId: string | null, strategy?: string) => void;
}

const STRATEGY_OPTIONS = [
  { value: 'AUTO', label: '自动选择', hint: '优先使用 Provider 原生 Schema，不兼容时自动回退工具模式' },
  { value: 'NATIVE_JSON_SCHEMA', label: '原生 Schema', hint: '使用 Provider 原生结构化输出能力（要求模型支持）' },
  { value: 'TOOL_FALLBACK', label: '工具回退', hint: '通过受约束的工具调用收集并校验结构化 JSON' },
] as const;

const PROFILE_DEFAULT_VALUE = '__profile_default__';
const FREE_TEXT_VALUE = '__none__';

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
 * Compact composer pill plus viewport-safe popover (bottom sheet on mobile).
 * Exposes explicit 3-way output policy semantics: inherit profile default (`PROFILE_DEFAULT`),
 * explicit free text (`NONE`), or explicit structured contract (`CONTRACT`).
 *
 * @author kongweiguang
 */
export function OutputContractPicker({
  contracts,
  selectedId,
  strategy,
  outputMode,
  profileDefaultContractName,
  onChange,
  onOutputModeChange,
}: OutputContractPickerProps) {
  const effectiveMode: OutputMode = selectedId ? 'CONTRACT' : (outputMode ?? 'PROFILE_DEFAULT');
  const [open, setOpen] = useState(false);
  const [draftMode, setDraftMode] = useState<OutputMode>(effectiveMode);
  const [draftId, setDraftId] = useState<string | null>(selectedId);
  const [draftStrategy, setDraftStrategy] = useState<string>(() => normalizeStrategy(strategy));
  const [schemaOpen, setSchemaOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const schemaId = useId();

  const selectedContract = effectiveMode === 'CONTRACT'
    ? contracts.find((contract) => contract.id === selectedId) ?? null
    : null;
  const draftContract = draftMode === 'CONTRACT' && draftId
    ? contracts.find((contract) => contract.id === draftId) ?? null
    : null;
  const activeStrategy = STRATEGY_OPTIONS.find((option) => option.value === draftStrategy) ?? STRATEGY_OPTIONS[0];
  const selectValue = draftMode === 'PROFILE_DEFAULT'
    ? PROFILE_DEFAULT_VALUE
    : draftMode === 'NONE'
      ? FREE_TEXT_VALUE
      : (draftId ?? PROFILE_DEFAULT_VALUE);

  function openPopover(): void {
    setDraftMode(effectiveMode);
    setDraftId(effectiveMode === 'CONTRACT' ? selectedId : null);
    setDraftStrategy(normalizeStrategy(strategy));
    setSchemaOpen(false);
    setOpen(true);
  }

  function closePopover(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }

  function handleSelectChange(value: string): void {
    if (value === PROFILE_DEFAULT_VALUE) {
      setDraftMode('PROFILE_DEFAULT');
      setDraftId(null);
      return;
    }
    if (value === FREE_TEXT_VALUE) {
      setDraftMode('NONE');
      setDraftId(null);
      return;
    }
    setDraftMode('CONTRACT');
    setDraftId(value);
  }

  function handleApply(): void {
    const nextContractId = draftMode === 'CONTRACT' ? draftId : null;
    if (onOutputModeChange) {
      onOutputModeChange(draftMode, nextContractId, draftStrategy);
    } else {
      onChange(nextContractId, draftStrategy);
    }
    closePopover(true);
  }

  function handleClearToDefault(): void {
    if (onOutputModeChange) {
      onOutputModeChange('PROFILE_DEFAULT', null, 'AUTO');
    } else {
      onChange(null);
    }
    closePopover(true);
  }

  return (
    <div className="relative inline-flex min-w-0 shrink-0">
      {selectedContract ? (
        <div className="inline-flex h-8 max-w-[220px] items-center rounded-xl border border-accent/25 bg-accent/[0.08] text-accent shadow-sm">
          <button
            ref={triggerRef}
            type="button"
            onClick={() => (open ? setOpen(false) : openPopover())}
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
            onClick={handleClearToDefault}
            aria-label="恢复为跟随角色默认输出"
            title="恢复为跟随角色默认输出"
            className="flex h-full items-center rounded-r-xl px-1.5 text-accent/75 transition-colors hover:bg-accent/10 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => (open ? setOpen(false) : openPopover())}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          title={effectiveMode === 'NONE'
            ? '当前显式使用自由文本输出（覆盖角色默认模板）'
            : profileDefaultContractName
              ? `跟随角色默认（${profileDefaultContractName}）`
              : '配置结构化输出'}
          className={cn(
            'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
            open || effectiveMode === 'NONE'
              ? 'border-accent/30 bg-accent/[0.08] text-accent'
              : 'border-transparent text-muted hover:bg-subtle hover:text-ink',
          )}
        >
          <span aria-hidden="true" className="font-mono text-[11px] font-semibold leading-none">
            {effectiveMode === 'NONE' ? 'T' : '{}'}
          </span>
          {effectiveMode === 'NONE' ? '自由文本' : '输出格式'}
        </button>
      )}

      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        id={panelId}
        role="dialog"
        ariaLabel="结构化输出设置"
        preferredPlacement="top"
        align="start"
        widthPx={352}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-accent/10 font-mono text-[10px] font-semibold text-accent" aria-hidden="true">
              {'{}'}
            </span>
            <h3 className="text-xs font-semibold text-ink">输出格式与契约</h3>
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
          <PickerSelect label="输出模式 / 模板" value={selectValue} onChange={handleSelectChange}>
            <option value={PROFILE_DEFAULT_VALUE}>
              跟随角色默认{profileDefaultContractName ? `（${profileDefaultContractName}）` : ''}
            </option>
            <option value={FREE_TEXT_VALUE}>无（强制自由文本）</option>
            {contracts.length > 0 && (
              <optgroup label="指定结构化模板">
                {contracts.map((contract) => (
                  <option key={contract.id} value={contract.id}>{contract.name}</option>
                ))}
              </optgroup>
            )}
          </PickerSelect>

          {draftMode === 'PROFILE_DEFAULT' && (
            <p className="rounded-lg bg-subtle/60 px-2.5 py-2 text-[11px] leading-5 text-muted">
              {profileDefaultContractName
                ? `未指定覆盖时，将继承当前角色默认模板「${profileDefaultContractName}」。`
                : '跟随当前角色配置的默认输出方式；若角色未设置默认模板则输出自由文本。'}
            </p>
          )}
          {draftMode === 'NONE' && (
            <p className="rounded-lg bg-subtle/60 px-2.5 py-2 text-[11px] leading-5 text-muted">
              显式要求以自由文本回复，即使当前角色配置了默认结构化模板也会跳过结构化校验。
            </p>
          )}
          {draftContract?.description && (
            <p className="rounded-lg bg-subtle/60 px-2.5 py-2 text-[11px] leading-5 text-muted">{draftContract.description}</p>
          )}

          <div>
            <PickerSelect
              label="结构化输出策略"
              value={draftStrategy}
              onChange={setDraftStrategy}
              disabled={draftMode === 'NONE'}
            >
              {STRATEGY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </PickerSelect>
            <p className="mt-1 text-[11px] leading-4 text-faint">
              {draftMode === 'NONE' ? '自由文本模式下不启用结构化输出策略。' : activeStrategy.hint}
            </p>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-line/70 bg-subtle/50 px-3 py-2 text-[11px]">
            <span className="text-muted">校验纠正上限</span>
            <span className="font-medium tabular-nums text-ink">
              {draftContract ? `${draftContract.maxCorrectionAttempts} 次` : '—'}
            </span>
          </div>

          {draftMode === 'CONTRACT' && (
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
                    <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line/60 bg-subtle/50 p-2.5 font-mono text-[10.5px] leading-5 text-ink">
                      {formatSchema(draftContract.schema)}
                    </pre>
                  ) : (
                    <p className="px-1 py-2 text-[11px] leading-5 text-faint">选择输出模板后可查看对应的 JSON Schema。</p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={() => closePopover(true)}>取消</Button>
          <Button type="button" variant="primary" size="sm" onClick={handleApply}>应用设置</Button>
        </div>
      </Popover>
    </div>
  );
}
