import { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, GitBranch } from 'lucide-react';
import type { ChildRun, ProfileSummary } from '../../types';
import { cn } from '../../lib/utils';
import { Button } from '../ui/Button';
import { Modal } from '../ui/Modal';

interface SpawnChildDialogProps {
  open: boolean;
  profiles?: ProfileSummary[];
  /** Effective default child profile ID provided by the backend (if available). */
  defaultProfileId?: string | null;
  onClose: () => void;
  /**
   * Creates the child run. Return `false` to signal a recoverable failure and keep the dialog
   * open; returning a created ChildRun, `true` or `undefined` closes the dialog after success.
   */
  onSubmit: (
    task: string,
    backgroundSummary: string | undefined,
    inheritContext: boolean,
    profileId?: string,
  ) => Promise<boolean | ChildRun | undefined | void>;
}

const textareaClass = 'w-full resize-y rounded-xl border border-line bg-surface px-3 py-2.5 text-[13px] leading-6 text-ink outline-none transition placeholder:text-faint focus:border-accent/45 focus:ring-2 focus:ring-accent/10 disabled:cursor-not-allowed disabled:opacity-60';

/** Modal form for spawning a child run with role profile, prompt, optional summary, and context inheritance. */
export function SpawnChildDialog({ open, profiles = [], defaultProfileId, onClose, onSubmit }: SpawnChildDialogProps) {
  const [task, setTask] = useState('');
  const [summary, setSummary] = useState('');
  const [profileId, setProfileId] = useState<string>('');
  const [inheritContext, setInheritContext] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taskRef = useRef<HTMLTextAreaElement>(null);
  const formId = useId();
  const profileSelectId = useId();
  const taskInputId = useId();
  const summaryInputId = useId();
  const inheritInputId = useId();

  useEffect(() => {
    if (open) {
      // Modal's own focus timer targets the first control (the close button); defer slightly so
      // the primary prompt receives focus instead and keyboard users can type immediately.
      const timer = window.setTimeout(() => taskRef.current?.focus(), 40);
      return () => window.clearTimeout(timer);
    }
    setTask('');
    setSummary('');
    setProfileId('');
    setInheritContext(true);
    setSubmitting(false);
    setError(null);
    return undefined;
  }, [open]);

  const trimmedTask = task.trim();
  const defaultProfile = defaultProfileId
    ? profiles.find((profile) => profile.id === defaultProfileId) ?? null
    : null;

  function handleClose(): void {
    if (submitting) return;
    onClose();
  }

  async function handleSubmit(): Promise<void> {
    const nextTask = task.trim();
    if (!nextTask) {
      setError('请填写子任务提示词');
      taskRef.current?.focus();
      return;
    }
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const nextSummary = summary.trim();
      const result = await onSubmit(nextTask, nextSummary || undefined, inheritContext, profileId || undefined);
      if (result === false) {
        setError('创建子任务失败，请稍后重试');
        setSubmitting(false);
        return;
      }
      setSubmitting(false);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '创建子任务失败，请稍后重试');
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title="新建子任务"
      description="子任务会在独立会话中运行，并关联当前父运行；可随时查看独立会话或复制结果。"
      size="md"
      footer={(
        <>
          <Button type="button" variant="ghost" onClick={handleClose} disabled={submitting}>取消</Button>
          <Button type="submit" form={formId} variant="primary" loading={submitting} disabled={!trimmedTask}>
            {!submitting && <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />}
            创建子任务
          </Button>
        </>
      )}
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
        className="space-y-4"
      >
        {error && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-danger/20 bg-danger/5 px-3 py-2 text-xs leading-5 text-danger">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        )}

        {profiles.length > 0 && (
          <div>
            <label htmlFor={profileSelectId} className="mb-1.5 block text-[11px] font-medium text-muted">
              角色配置（可选）
            </label>
            <select
              id={profileSelectId}
              value={profileId}
              onChange={(event) => setProfileId(event.target.value)}
              disabled={submitting}
              className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-xs text-ink outline-none focus:border-accent/45 focus:ring-2 focus:ring-accent/15 disabled:opacity-60"
            >
              <option value="">
                {defaultProfile
                  ? `默认：${defaultProfile.displayName}`
                  : '默认（跟随当前父运行角色）'}
              </option>
              {profiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.displayName}{profile.description ? ` — ${profile.description}` : ''}
                </option>
              ))}
            </select>
          </div>
        )}

        <div>
          <label htmlFor={taskInputId} className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-muted">
            <span>
              任务提示词 <span className="text-danger" aria-hidden="true">*</span>
            </span>
            <span className="text-[10px] font-normal tabular-nums text-faint">{trimmedTask.length} 字</span>
          </label>
          <textarea
            ref={taskRef}
            id={taskInputId}
            value={task}
            onChange={(event) => {
              setTask(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter'
                && (event.ctrlKey || event.metaKey)
                && !event.nativeEvent.isComposing
                && event.nativeEvent.keyCode !== 229) {
                event.preventDefault();
                void handleSubmit();
              }
            }}
            rows={4}
            required
            disabled={submitting}
            placeholder="描述需要子任务完成的目标、范围与验收要求…"
            className={textareaClass}
          />
          <p className="mt-1 text-[10px] leading-4 text-faint">Ctrl / ⌘ + Enter 快速提交</p>
        </div>

        <div>
          <label htmlFor={summaryInputId} className="mb-1.5 block text-[11px] font-medium text-muted">
            背景摘要（可选）
          </label>
          <textarea
            id={summaryInputId}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            rows={2}
            disabled={submitting}
            placeholder="补充父任务的关键背景，便于子任务快速对齐上下文…"
            className={textareaClass}
          />
        </div>

        <label
          htmlFor={inheritInputId}
          className={cn(
            'flex cursor-pointer items-start gap-2.5 rounded-xl border border-line/80 bg-subtle/40 px-3 py-2.5 transition-colors hover:border-accent/30',
            submitting && 'cursor-not-allowed opacity-60',
          )}
        >
          <input
            id={inheritInputId}
            type="checkbox"
            checked={inheritContext}
            onChange={(event) => setInheritContext(event.target.checked)}
            disabled={submitting}
            className="mt-0.5 h-4 w-4 shrink-0 accent-[rgb(var(--accent))]"
          />
          <span className="min-w-0">
            <span className="block text-xs font-medium text-ink">继承当前冻结父上下文</span>
            <span className="mt-0.5 block text-[10px] leading-4 text-faint">
              开启后会携带父运行冻结的上下文快照；关闭则仅使用上方任务与背景摘要。
            </span>
          </span>
        </label>
      </form>
    </Modal>
  );
}
