import { ArrowUpRight, Calculator, GitBranch, Search, Zap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useStudio } from '../../store/StudioProvider';
import { BrandMark } from '../ui/BrandMark';

interface WelcomeProps {
  disabled: boolean;
  onPrompt: (prompt: string) => void;
}

interface PromptCard {
  title: string;
  description: string;
  prompt: string;
  icon: LucideIcon;
}

const promptCards: PromptCard[] = [
  {
    title: '服务端指标与排障',
    description: '读取指标、定位异常并给出可执行建议',
    prompt: '请调用服务端监控指标和线上故障排查技能，帮我分析当前 JVM 运行状态并给出建议',
    icon: Search,
  },
  {
    title: '精准计算 + 架构问答',
    description: '链式调用计算与知识库技能',
    prompt: '先帮我精确计算 (512000 - 16384) * 0.8，再检索知识库总结 Ja 框架的 DDD 与 Pi 双层循环设计',
    icon: Calculator,
  },
  {
    title: '运行中 Steer 引导演示',
    description: '观察工具进度，并可在运行中引导',
    prompt: '请启动批处理诊断任务，展示实时工具进度，并在完成后总结',
    icon: Zap,
  },
  {
    title: '多轮记忆与分支探索',
    description: '保存关键约束，从任意节点探索分支',
    prompt: '请记住我们的服务代号是 Orion-21、目标延迟 < 50ms，接下来我会从这里创建分支讨论两种架构方案',
    icon: GitBranch,
  },
];

/** Empty state offers real end-to-end workflows rather than decorative placeholder content. */
export function Welcome({ disabled, onPrompt }: WelcomeProps) {
  const { selectedSessionId } = useStudio();
  return (
    <div className="relative mx-auto w-full max-w-[820px] px-1 py-8 sm:py-12">
      <div className="studio-grid pointer-events-none absolute inset-x-0 top-0 z-0 h-64 opacity-70" aria-hidden="true" />
      <div className="relative">
        <div className="flex animate-fade-slide items-start gap-4">
          <BrandMark className="h-12 w-12 rounded-2xl shadow-soft [&>svg]:h-8 [&>svg]:w-8" />
          <div>
            <div className="mb-2 inline-flex items-center rounded-full border border-line bg-surface/80 px-2.5 py-1 font-mono text-[10px] tracking-wide text-muted shadow-sm">
              JAVA 21 · AGENT RUNTIME
            </div>
            <h1 className="text-balance text-[28px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[34px]">从一个问题，开始探索。</h1>
            <p className="text-pretty mt-3 max-w-xl text-sm leading-6 text-muted">Ja 会保留工具现场、推理过程与分支路径，让每一次实验都可回溯、可介入。</p>
          </div>
        </div>

        <div className="mt-8 grid gap-3 sm:grid-cols-2">
          {promptCards.map((card, index) => {
            const Icon = card.icon;
            return (
              <button
                key={card.title}
                type="button"
                disabled={disabled}
                onClick={() => onPrompt(card.prompt)}
                className="group relative flex min-h-[132px] animate-fade-slide flex-col rounded-2xl border border-line/90 bg-surface/85 p-4 text-left shadow-sm backdrop-blur transition-all duration-200 ease-studio hover:-translate-y-0.5 hover:border-accent/30 hover:bg-surface hover:shadow-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-50"
                style={{ animationDelay: `${80 + index * 55}ms` }}
              >
                <div className="flex items-center gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/[0.08] text-accent transition-colors group-hover:bg-accent/10">
                    <Icon className="h-[18px] w-[18px]" strokeWidth={1.8} />
                  </span>
                  <span className="min-w-0 flex-1 text-sm font-semibold text-ink">{card.title}</span>
                  <ArrowUpRight className="h-4 w-4 translate-y-1 text-faint opacity-0 transition-all group-hover:translate-y-0 group-hover:text-accent group-hover:opacity-100" />
                </div>
                <span className="mt-2 text-xs leading-5 text-muted">{card.description}</span>
                <span className="mt-2 line-clamp-2 text-[11px] leading-[1.65] text-faint">{card.prompt}</span>
              </button>
            );
          })}
        </div>
        <p className="mt-5 text-center text-[11px] leading-5 text-faint">
          {selectedSessionId ? '当前会话已就绪 · 点击卡片立即运行' : '点击卡片将自动创建会话并运行'} · 支持实时 Steer 与分支记忆
        </p>
      </div>
    </div>
  );
}
