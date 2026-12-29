/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useState } from 'react';
import type { AgentVoiceState } from '../voiceTypes.ts';
import { cn } from '../../lib/utils';

export interface BarStageProps {
  agentState: AgentVoiceState;
  frequencyBands: readonly number[];
  audioLevel: number;
  reducedMotion?: boolean;
  className?: string;
}

const BAR_COUNT = 7;

/** Symmetric envelope weights so center bars naturally rise higher like Apple/LiveKit visualizers. */
const CENTER_WEIGHTS = [0.56, 0.76, 0.94, 1.0, 0.94, 0.76, 0.56];

/**
 * Computes normalized height ratio (0.14..1.0) for each frequency bar based on state,
 * live spectrum bands, and animation step.
 */
function computeBarHeights(
  state: AgentVoiceState,
  bands: readonly number[],
  audioLevel: number,
  step: number,
  reducedMotion: boolean,
): { heights: number[]; highlighted: Set<number> } {
  const heights = new Array<number>(BAR_COUNT).fill(0.18);
  const highlighted = new Set<number>();

  if (state === 'speaking') {
    for (let i = 0; i < BAR_COUNT; i += 1) {
      const band = bands[i] ?? audioLevel;
      const weighted = Math.min(1, band * CENTER_WEIGHTS[i] * 1.15);
      const floor = reducedMotion ? 0.24 : 0.2;
      heights[i] = Math.max(floor, Math.min(1, floor + weighted * 0.8));
      highlighted.add(i);
    }
    return { heights, highlighted };
  }

  if (state === 'listening') {
    const center = Math.floor(BAR_COUNT / 2);
    for (let i = 0; i < BAR_COUNT; i += 1) {
      const band = bands[i] ?? audioLevel;
      const liveBoost = reducedMotion ? band * 0.28 : band * 0.62 * CENTER_WEIGHTS[i];
      const base = i === center ? 0.3 : i === center - 1 || i === center + 1 ? 0.24 : 0.18;
      heights[i] = Math.min(0.92, base + liveBoost);
    }
    highlighted.add(center);
    if (audioLevel > 0.08) {
      highlighted.add(center - 1);
      highlighted.add(center + 1);
    }
    return { heights, highlighted };
  }

  if (state === 'thinking') {
    const activeIdx = reducedMotion ? Math.floor(BAR_COUNT / 2) : step % BAR_COUNT;
    const mirrorIdx = BAR_COUNT - 1 - activeIdx;
    for (let i = 0; i < BAR_COUNT; i += 1) {
      const isLit = i === activeIdx || i === mirrorIdx;
      heights[i] = isLit ? 0.52 * CENTER_WEIGHTS[i] + 0.18 : 0.2;
      if (isLit) highlighted.add(i);
    }
    return { heights, highlighted };
  }

  if (state === 'connecting' || state === 'initializing') {
    const activeIdx = reducedMotion ? Math.floor(BAR_COUNT / 2) : step % BAR_COUNT;
    for (let i = 0; i < BAR_COUNT; i += 1) {
      const dist = Math.abs(i - activeIdx);
      heights[i] = dist === 0 ? 0.48 : dist === 1 ? 0.32 : 0.18;
      if (dist <= 1) highlighted.add(i);
    }
    return { heights, highlighted };
  }

  if (state === 'error') {
    for (let i = 0; i < BAR_COUNT; i += 1) {
      heights[i] = 0.2 + (i % 2 === 0 ? 0.08 : 0);
      highlighted.add(i);
    }
    return { heights, highlighted };
  }

  // Idle / disconnected calm resting silhouette.
  for (let i = 0; i < BAR_COUNT; i += 1) {
    heights[i] = 0.18 + CENTER_WEIGHTS[i] * 0.14;
  }
  return { heights, highlighted };
}

/**
 * Refined multi-bar audio visualizer that doubles as a crisp standalone visual mode
 * and an automatic fallback when WebGL is unavailable or `prefers-reduced-motion` is active.
 *
 * @author kongweiguang
 */
export function BarStage({
  agentState,
  frequencyBands,
  audioLevel,
  reducedMotion = false,
  className,
}: BarStageProps) {
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (reducedMotion) return;
    if (agentState !== 'thinking' && agentState !== 'connecting' && agentState !== 'initializing') {
      return;
    }
    const intervalMs = agentState === 'thinking' ? 160 : 240;
    const id = window.setInterval(() => {
      setStep((current) => (current + 1) % BAR_COUNT);
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [agentState, reducedMotion]);

  const { heights, highlighted } = computeBarHeights(
    agentState,
    frequencyBands,
    audioLevel,
    step,
    reducedMotion,
  );

  const barTone =
    agentState === 'error'
      ? 'from-danger/90 to-danger/60'
      : agentState === 'speaking'
        ? 'from-cyan to-accent'
        : agentState === 'thinking'
          ? 'from-accent to-cyan/80'
          : agentState === 'connecting' || agentState === 'initializing'
            ? 'from-warning/90 to-warning/60'
            : 'from-accent/90 to-accent/65';

  return (
    <div
      data-voice-stage="bar"
      data-agent-state={agentState}
      aria-hidden="true"
      className={cn(
        'relative flex h-[220px] w-[260px] items-center justify-center gap-3.5 sm:h-[250px] sm:w-[320px] sm:gap-4',
        className,
      )}
    >
      {heights.map((ratio, idx) => {
        const isHighlighted = highlighted.has(idx);
        const heightPct = Math.round(ratio * 100);
        return (
          <div
            key={idx}
            data-bar-index={idx}
            data-highlighted={isHighlighted ? 'true' : 'false'}
            style={{
              height: `${heightPct}%`,
              transitionProperty: reducedMotion ? 'none' : 'height, opacity, transform',
            }}
            className={cn(
              'w-4 rounded-full bg-gradient-to-t transition-all duration-150 ease-out sm:w-5',
              barTone,
              isHighlighted
                ? 'opacity-100 shadow-[0_0_24px_rgb(var(--accent)/0.25)]'
                : 'opacity-25 dark:opacity-30',
            )}
          />
        );
      })}
    </div>
  );
}
