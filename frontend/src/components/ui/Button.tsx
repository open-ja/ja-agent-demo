import { LoaderCircle } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { cn } from '../../lib/utils';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost' | 'warning' | 'soft';
type ButtonSize = 'xs' | 'sm' | 'md' | 'icon';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

const variants: Record<ButtonVariant, string> = {
  primary: 'bg-[rgb(var(--accent-solid))] text-[rgb(var(--on-accent-solid))] shadow-sm hover:bg-[rgb(var(--accent-solid-hover))] disabled:bg-[rgb(var(--accent-solid))]/50',
  secondary: 'border border-line bg-surface text-ink shadow-sm hover:border-line hover:bg-subtle',
  ghost: 'text-muted hover:bg-subtle hover:text-ink',
  danger: 'border border-danger/20 bg-danger/5 text-danger hover:bg-danger/10',
  'danger-ghost': 'text-muted hover:bg-danger/10 hover:text-danger',
  warning: 'border border-warning/35 bg-warning/10 text-warning hover:bg-warning/15',
  soft: 'bg-accent/10 text-accent hover:bg-accent/15',
};

const sizes: Record<ButtonSize, string> = {
  xs: 'h-7 gap-1.5 rounded-lg px-2.5 text-[11px]',
  sm: 'h-8 gap-1.5 rounded-lg px-3 text-xs',
  md: 'h-10 gap-2 rounded-xl px-4 text-sm',
  icon: 'h-9 w-9 rounded-xl',
};

/**
 * Shared button semantics keep keyboard focus, loading, and disabled states consistent.
 * Defaults `type` to `'button'` so buttons placed inside forms never submit accidentally.
 *
 * @author kongweiguang
 */
export function Button({ type = 'button', className, variant = 'secondary', size = 'md', loading, disabled, children, ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex shrink-0 items-center justify-center font-medium transition-all duration-150 ease-studio active:scale-[.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:pointer-events-none disabled:opacity-50',
        variants[variant],
        sizes[size],
        className,
      )}
      disabled={disabled || loading}
      {...props}
    >
      {loading && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />}
      {children}
    </button>
  );
}

type IconButtonVariant = 'default' | 'primary' | 'danger-ghost' | 'warning-ghost';
type IconButtonSize = 'xs' | 'sm' | 'md';

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  children: ReactNode;
  active?: boolean;
  variant?: IconButtonVariant;
  size?: IconButtonSize;
}

const iconButtonVariants: Record<IconButtonVariant, string> = {
  default: 'text-muted hover:bg-subtle hover:text-ink',
  primary: 'bg-[rgb(var(--accent-solid))] text-[rgb(var(--on-accent-solid))] hover:bg-[rgb(var(--accent-solid-hover))]',
  'danger-ghost': 'text-danger/80 hover:bg-danger/10 hover:text-danger',
  'warning-ghost': 'text-warning/80 hover:bg-warning/15 hover:text-warning',
};

const iconButtonSizes: Record<IconButtonSize, string> = {
  xs: 'h-7 w-7 rounded-lg',
  sm: 'h-8 w-8 rounded-lg',
  md: 'h-9 w-9 rounded-xl',
};

/**
 * Icon-only actions always expose an accessible name, native tooltip, and explicit variant/size
 * so callers never need to override conflicting background or hover utilities.
 *
 * @author kongweiguang
 */
export function IconButton({
  type = 'button',
  label,
  children,
  className,
  active,
  variant = 'default',
  size = 'md',
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        'inline-flex shrink-0 items-center justify-center transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent active:scale-95 disabled:pointer-events-none disabled:opacity-40',
        iconButtonSizes[size],
        iconButtonVariants[variant],
        active && variant === 'default' && 'bg-accent/10 text-accent hover:bg-accent/15 hover:text-accent',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}
