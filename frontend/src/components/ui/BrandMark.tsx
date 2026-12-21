import { cn } from '../../lib/utils';

/** A code-drawn double-loop mark keeps the brand crisp without external image assets. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <div className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-[13px] bg-accent text-white shadow-sm', className)} aria-hidden="true">
      <svg viewBox="0 0 32 32" className="h-7 w-7" fill="none">
        <path d="M8.5 7.5v10a4.5 4.5 0 0 0 9 0v-10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M20 12h4v7.5a4.5 4.5 0 0 1-9 0" stroke="#a5f3fc" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="23.5" cy="7.5" r="2" fill="#67e8f9" />
      </svg>
    </div>
  );
}
