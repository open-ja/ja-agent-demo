import { useState } from 'react';
import { cn } from '../../lib/utils';

/** Render the canonical Ja artwork with a subtle glow border and a code-drawn fallback. */
export function BrandMark({ className }: { className?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <div
      className={cn(
        'relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-[13px] border border-white/60 bg-surface p-[2px] shadow-sm ring-1 ring-accent/15',
        className,
      )}
      aria-hidden="true"
    >
      {!failed ? (
        <img
          src="/ja-icon.png"
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
          className="h-full w-full rounded-[inherit] object-cover"
        />
      ) : (
        <span className="flex h-full w-full items-center justify-center rounded-[inherit] bg-accent text-white">
          <svg viewBox="0 0 32 32" className="h-7 w-7" fill="none">
            <path d="M8.5 7.5v10a4.5 4.5 0 0 0 9 0v-10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
            <path d="M20 12h4v7.5a4.5 4.5 0 0 1-9 0" stroke="#a5f3fc" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="23.5" cy="7.5" r="2" fill="#67e8f9" />
          </svg>
        </span>
      )}
    </div>
  );
}
