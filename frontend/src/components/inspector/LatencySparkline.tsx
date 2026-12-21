import { useState } from 'react';
import { cn } from '../../lib/utils';

interface LatencySparklineProps {
  values: number[];
  className?: string;
}

const VIEW_WIDTH = 240;
const VIEW_HEIGHT = 46;
const TOP_PADDING = 6;
const BOTTOM_PADDING = 5;
const MAX_SAMPLES = 32;

/** Latency values are stored in milliseconds; switch to seconds once a sample reaches one second. */
export function formatLatencyMs(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 ms';
  if (value < 1000) {
    if (value < 10) return `${Number(value.toFixed(1))} ms`;
    return `${Math.round(value)} ms`;
  }
  return `${Number((value / 1000).toFixed(2))}s`;
}

/** Pure SVG bar sparkline for recent model latency samples, with hover readout and an explicit empty state. */
export function LatencySparkline({ values, className }: LatencySparklineProps) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const clean = values.filter((value) => Number.isFinite(value)).map((value) => Math.max(0, value));
  const startIndex = Math.max(0, clean.length - MAX_SAMPLES);
  const samples = clean.slice(-MAX_SAMPLES);

  if (samples.length === 0) {
    return (
      <div
        role="status"
        aria-label="暂无模型延迟采样"
        className={cn(
          'flex h-[84px] flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-line/80 bg-subtle/30 px-3 text-center',
          className,
        )}
      >
        <span className="text-[11px] font-medium text-muted">暂无延迟采样</span>
        <span className="text-[9px] text-faint">发起模型调用后将在此绘制最近延迟趋势</span>
      </div>
    );
  }

  const peak = Math.max(...samples);
  const scaleMax = Math.max(peak, 1);
  const latest = samples[samples.length - 1];
  const plotHeight = VIEW_HEIGHT - TOP_PADDING - BOTTOM_PADDING;
  const baselineY = VIEW_HEIGHT - BOTTOM_PADDING;
  const step = VIEW_WIDTH / samples.length;
  const barWidth = Math.min(12, Math.max(2, step * 0.6));
  const hoveredValue = hoverIndex !== null ? samples[hoverIndex] : undefined;
  const ariaLabel = `模型延迟趋势：最近 ${samples.length} 次调用，最新 ${formatLatencyMs(latest)}，峰值 ${formatLatencyMs(peak)}`;

  return (
    <div className={cn('select-none rounded-xl border border-line/70 bg-surface/60 p-3', className)}>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[9px] leading-none text-faint">
        <span className="min-w-0 truncate">
          {hoverIndex !== null && hoveredValue !== undefined
            ? `样本 #${startIndex + hoverIndex + 1} · ${formatLatencyMs(hoveredValue)}`
            : `最近 ${samples.length} 次采样`}
        </span>
        <span className="shrink-0 font-mono tabular-nums">峰值 {formatLatencyMs(peak)}</span>
      </div>
      <svg
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        className="block h-auto w-full"
        role="img"
        aria-label={ariaLabel}
        onMouseLeave={() => setHoverIndex(null)}
      >
        <line
          x1={0}
          y1={baselineY + 0.5}
          x2={VIEW_WIDTH}
          y2={baselineY + 0.5}
          className="stroke-line"
          strokeWidth={1}
          strokeDasharray="2 3"
        />
        {samples.map((value, index) => {
          const height = Math.max(2, (value / scaleMax) * plotHeight);
          const x = index * step + (step - barWidth) / 2;
          const y = baselineY - height;
          const active = hoverIndex === index;
          const dimmed = hoverIndex !== null && !active;
          return (
            <rect
              key={startIndex + index}
              x={x}
              y={y}
              width={barWidth}
              height={height}
              rx={Math.min(2, barWidth / 2)}
              className="fill-accent transition-opacity duration-150"
              opacity={dimmed ? 0.3 : active || index === samples.length - 1 ? 1 : 0.72}
              onMouseEnter={() => setHoverIndex(index)}
            >
              <title>{`样本 #${startIndex + index + 1} · ${Math.round(value)} ms`}</title>
            </rect>
          );
        })}
      </svg>
    </div>
  );
}
