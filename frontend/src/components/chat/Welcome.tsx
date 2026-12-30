import { useRef } from 'react';
import type { ChangeEvent } from 'react';
import {
  ArrowUpRight,
  Braces,
  FileImage,
  FileText,
  GitBranch,
  Laptop,
  Layers3,
  Pause,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import { findUnsupportedAttachments, resolveAttachmentPolicy } from '../../lib/attachmentValidation';
import type { OutputMode } from '../../types';
import { cn } from '../../lib/utils';
import { BrandMark } from '../ui/BrandMark';
import { useToast } from '../ui/ToastProvider';

export interface WelcomePromptOptions {
  outputMode?: OutputMode;
  outputContractId?: string | null;
  outputStrategy?: string;
  files?: File[];
  /** P1-04: Welcome quick cards are always shortcut submissions. */
  source?: 'composer' | 'shortcut';
  /** Consumes staged composer attachments on acceptance without clearing unsent draft text. */
  consumeStagedAttachments?: boolean;
}

interface WelcomeProps {
  disabled: boolean;
  onPrompt: (prompt: string, options?: WelcomePromptOptions) => void;
}

interface PromptCard {
  id: 'hitl' | 'batch' | 'structured' | 'subrun' | 'multimodal';
  eyebrow: string;
  title: string;
  description: string;
  prompt: string;
  icon: LucideIcon;
  tone: string;
  wide?: boolean;
}

const INCIDENT_CONTRACT_ID = 'incident_report_v1';

const promptCards: PromptCard[] = [
  {
    id: 'hitl',
    eyebrow: '人工审批',
    title: '单笔退款审批',
    description: '工具在人工批准前保持零副作用；批准或拒绝后查看真实执行结果。',
    prompt: '演示一笔退款审批：核对订单 ORD-20261221-1024 库存，并按金额 128 元、原因「商品运输破损」提交退款审批',
    icon: ShieldCheck,
    tone: 'bg-warning/10 text-warning',
  },
  {
    id: 'batch',
    eyebrow: '混合批量审批',
    title: '多工具批量审批',
    description: '库存查询与两笔退款同批提交，逐项决策后按原始顺序执行。',
    prompt: '批量处理两笔退款：先核对 ORD-1024（金额 128 元，原因「商品运输破损」）与 ORD-1025（金额 68 元，原因「重复下单」）的库存，再分别提交退款审批',
    icon: Layers3,
    tone: 'bg-amber-500/10 text-warning',
  },
  {
    id: 'structured',
    eyebrow: '强类型结构化输出',
    title: '事件分析报告',
    description: '选择结构化输出模板，自动完成格式与字段校验，结果可直接用于下游系统。',
    prompt: '分析订单系统近期偶发超时并输出事件分析报告',
    icon: Braces,
    tone: 'bg-success/10 text-success',
  },
  {
    id: 'subrun',
    eyebrow: '子任务委派',
    title: '独立子任务协作',
    description: '在独立会话中运行子任务，自动关联父运行并汇总真实结果。',
    prompt: '委派一个独立子任务核对订单数据库慢查询与库存记录，并汇总结果',
    icon: GitBranch,
    tone: 'bg-accent/10 text-accent',
  },
  {
    id: 'multimodal',
    eyebrow: '多模态附件',
    title: '拖拽图片 / PDF 分析',
    description: '支持图片、PDF 与文本附件，拖拽、粘贴或点击选择文件，可预览原始内容。',
    prompt: '请分析我上传的附件内容，提取关键信息并给出处理建议',
    icon: FileImage,
    tone: 'bg-cyan/10 text-cyan',
    wide: true,
  },
];

/** Empty state offers real Phase 8 end-to-end workflows rather than decorative placeholder content. */
export function Welcome({ disabled, onPrompt }: WelcomeProps) {
  const { pushToast } = useToast();
  const {
    selectedSessionId,
    attachments,
    config,
    outputContracts,
    isRunning,
    isWaitingApproval,
  } = useStudio();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const staged = attachments.attachments;
  const attachmentPolicy = resolveAttachmentPolicy(config?.modelCapabilities);
  const unsupportedStaged = findUnsupportedAttachments(staged, config?.modelCapabilities);
  const multimodalBlocked = !attachmentPolicy.supportsAttachments;
  const locked = disabled || isRunning || isWaitingApproval;

  const incidentContract = outputContracts.find((contract) => contract.id === INCIDENT_CONTRACT_ID)
    ?? outputContracts.find((contract) => /incident|事件/i.test(`${contract.id} ${contract.name}`));
  const structuredContractId = incidentContract?.id ?? INCIDENT_CONTRACT_ID;
  const stagedNames = staged.slice(0, 2).map((item) => item.name).join('、');
  const stagedSummary = unsupportedStaged.length > 0
    ? `当前模型不支持已暂存的 ${unsupportedStaged.length} 个附件，请移除或在设置中切换支持多模态的模型`
    : staged.length > 0
      ? `已暂存 ${staged.length} 个附件${stagedNames ? `（${stagedNames}${staged.length > 2 ? ' 等' : ''}）` : ''} · 点击卡片立即分析并移出暂存栏`
      : undefined;

  function handleCardClick(card: PromptCard): void {
    if (locked) return;
    // Welcome quick cards stay shortcut submissions — they never overwrite unsent draft text
    // or the user's session contract selection. When the multimodal card submits staged files,
    // it explicitly opts into `consumeStagedAttachments` so accepted files leave the Composer tray.
    if (card.id === 'multimodal') {
      if (staged.length > 0) {
        if (unsupportedStaged.length > 0) {
          pushToast({
            variant: 'error',
            title: '当前模型不支持已暂存附件',
            description: attachmentPolicy.supportsAttachments
              ? `仅支持 ${attachmentPolicy.formatSummary}，请先移除不兼容附件或在设置中切换模型`
              : '当前模型仅支持纯文本输入，请在设置中切换支持多模态的模型或 Demo 模式',
          });
          return;
        }
        onPrompt(card.prompt, {
          files: staged.map((item) => item.file),
          outputMode: 'NONE',
          outputContractId: null,
          source: 'shortcut',
          consumeStagedAttachments: true,
        });
      } else if (multimodalBlocked) {
        pushToast({
          variant: 'info',
          title: '当前模型仅支持纯文本',
          description: '请在设置中切换支持多模态的模型或 Demo 模式后再上传附件',
        });
      } else {
        fileInputRef.current?.click();
      }
      return;
    }
    if (card.id === 'structured') {
      onPrompt(card.prompt, {
        outputMode: 'CONTRACT',
        outputContractId: structuredContractId,
        outputStrategy: 'AUTO',
        source: 'shortcut',
      });
      return;
    }
    // Explicitly opt out of the active profile's default structured contract so approval, batch,
    // and sub-run delegation scenarios always execute their advertised multi-step workflow.
    onPrompt(card.prompt, { outputMode: 'NONE', outputContractId: null, source: 'shortcut' });
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const files = event.target.files;
    if (files && files.length > 0) attachments.addFiles(files);
    event.target.value = '';
  }

  return (
    // UX: `my-auto` inside the workspace's plain flex column centers the hero when space
    // allows and top-aligns it when content overflows — the logo/heading never clip.
    <div className="relative mx-auto my-auto w-full max-w-[840px] px-1 py-3 sm:py-4">
      <div className="studio-grid pointer-events-none absolute inset-x-0 top-0 z-0 h-64 opacity-80" aria-hidden="true" />
      <div className="relative">
        <div className="flex animate-fade-slide items-start gap-4">
          <BrandMark className="h-12 w-12 rounded-2xl shadow-soft [&>svg]:h-8 [&>svg]:w-8" />
          <div>
            <div className="mb-2 inline-flex items-center rounded-full border border-line bg-surface/80 px-2.5 py-1 font-mono text-[10px] tracking-wide text-muted shadow-sm">
              JAVA 21 · AGENT RUNTIME
            </div>
            <h1 className="text-balance text-[28px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[34px]">从一个问题，开始探索。</h1>
            <p className="text-pretty mt-2 max-w-xl text-sm leading-6 text-muted">
              Ja 会保留工具现场、审批决策、结构化结果与子任务链路，让每一次实验都可回溯、可介入。
            </p>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={attachmentPolicy.acceptAttribute}
          onChange={handleFileChange}
          disabled={locked || multimodalBlocked}
          tabIndex={-1}
          aria-hidden="true"
          className="hidden"
        />

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {promptCards.map((card, index) => {
            const Icon = card.icon;
            const isMultimodal = card.id === 'multimodal';
            const cardBlocked = isMultimodal && (unsupportedStaged.length > 0 || (staged.length === 0 && multimodalBlocked));
            const description = isMultimodal
              ? stagedSummary
                ?? (multimodalBlocked
                  ? '当前模型仅支持纯文本输入，暂不可上传图片或 PDF 附件。'
                  : attachmentPolicy.formatSummary
                    ? `当前模型支持 ${attachmentPolicy.formatSummary}，拖拽、粘贴或点击选择文件。`
                    : card.description)
              : card.description;
            const hint = card.id === 'structured'
              ? `输出模板 ${incidentContract?.name ?? '事件分析报告'} · 自动策略 · 最多纠正 ${incidentContract?.maxCorrectionAttempts ?? 2} 次`
              : isMultimodal && staged.length === 0
                ? multimodalBlocked
                  ? '可在右侧「设置」中切换支持多模态的模型或 Demo 模式'
                  : '点击选择文件 · 也支持直接拖拽或粘贴附件到工作区'
                : card.prompt;
            return (
              <button
                key={card.id}
                type="button"
                disabled={locked || (isMultimodal && staged.length === 0 && multimodalBlocked)}
                onClick={() => handleCardClick(card)}
                className={cn(
                  'group relative flex min-h-[120px] animate-fade-slide flex-col rounded-2xl border border-line/90 bg-surface/85 p-3.5 text-left shadow-sm backdrop-blur transition-all duration-200 ease-studio hover:-translate-y-0.5 hover:border-accent/30 hover:bg-surface hover:shadow-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-50',
                  card.wide && 'sm:col-span-2',
                  isMultimodal && staged.length > 0 && !cardBlocked && 'border-accent/35 bg-accent/[0.04]',
                  isMultimodal && cardBlocked && 'border-warning/30 bg-warning/[0.04]',
                )}
                style={{ animationDelay: `${80 + index * 55}ms` }}
                aria-label={`${card.eyebrow}：${card.title}`}
              >
                <div className="flex items-center gap-3">
                  <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors', card.tone)}>
                    <Icon className="h-[18px] w-[18px]" strokeWidth={1.8} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-mono text-[9px] font-medium uppercase tracking-[0.1em] text-faint">{card.eyebrow}</span>
                    <span className="mt-0.5 block truncate text-sm font-semibold text-ink">{card.title}</span>
                  </span>
                  <ArrowUpRight className="h-4 w-4 translate-y-1 text-faint opacity-0 transition-all group-hover:translate-y-0 group-hover:text-accent group-hover:opacity-100" aria-hidden="true" />
                </div>
                <span className={cn('mt-1.5 line-clamp-2 text-xs leading-5', cardBlocked ? 'text-warning' : 'text-muted')}>{description}</span>
                <span className="mt-1.5 line-clamp-1 text-[11px] leading-[1.65] text-faint">{hint}</span>
                {isMultimodal && staged.length > 0 && (
                  <span className={cn(
                    'mt-2 inline-flex w-fit items-center gap-1.5 rounded-md border px-2 py-0.5 text-[10px] font-medium',
                    unsupportedStaged.length > 0
                      ? 'border-warning/30 bg-warning/10 text-warning'
                      : 'border-accent/20 bg-accent/10 text-accent',
                  )}>
                    <FileImage className="h-3 w-3" aria-hidden="true" />
                    {unsupportedStaged.length > 0 ? '存在不兼容附件' : '点击分析已选附件'}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
          {[
            {
              id: 'tool-search-demo',
              label: '延迟工具检索',
              icon: Search,
              prompt: '帮我查一下企业发票 INV-2026-8801 和服务健康状态',
            },
            {
              id: 'external',
              label: '客户端工具回传',
              icon: Laptop,
              prompt: '请调用客户端工具 browser_capture_context 获取我当前浏览器视口、时区与页面信息，并汇总展示',
            },
            {
              id: 'large-output',
              label: '大输出分页检索',
              icon: FileText,
              prompt: '请调用 generate_large_report 生成大输出诊断大日志，我将在完整输出查看器中分页并检索关键字',
            },
            {
              id: 'pause-demo',
              label: '协作暂停与恢复',
              icon: Pause,
              prompt: '请执行可暂停的多步诊断任务（暂停演示），方便我体验运行中暂停与继续控制',
            },
            {
              id: 'guardrail-demo',
              label: '安全护栏检测',
              icon: ShieldAlert,
              prompt: '请演示 PII 脱敏护栏检测，检查示例联系邮箱与手机号输出并自动脱敏',
            },
          ].map((chip) => {
            const ChipIcon = chip.icon;
            return (
              <button
                key={chip.id}
                type="button"
                disabled={locked}
                onClick={() => onPrompt(chip.prompt, { outputMode: 'NONE', outputContractId: null, source: 'shortcut' })}
                className="inline-flex items-center gap-1.5 rounded-full border border-line/90 bg-surface/85 px-3 py-1.5 text-[11px] font-medium text-muted shadow-sm transition-colors hover:border-accent/35 hover:bg-surface hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-50"
              >
                <ChipIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {chip.label}
              </button>
            );
          })}
        </div>
        <p className="mt-3 text-center text-[11px] leading-5 text-faint">
          {selectedSessionId ? '当前会话已就绪 · 点击卡片立即运行' : '点击卡片将自动创建会话并运行'} · 支持审批暂停、结构化报告、子任务协作与附件分析
        </p>
      </div>
    </div>
  );
}
