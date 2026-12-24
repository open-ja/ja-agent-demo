/* SPDX-License-Identifier: Apache-2.0 */
import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from './Button';

interface ErrorBoundaryProps {
  children: ReactNode;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Top-level React error boundary preventing unexpected render exceptions from leaving a blank
 * screen while giving operators an accessible reload and in-place reset recovery path.
 *
 * @author kongweiguang
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(_error: Error, _errorInfo: ErrorInfo): void {
    // Intentionally kept silent in production console beyond React's own reporting;
    // the fallback UI surfaces the sanitized error message inside a collapsible block.
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, error: null });
    this.props.onReset?.();
  };

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const message = this.state.error?.message?.trim() || '页面渲染过程中发生未知错误';

    return (
      <div
        role="alert"
        aria-live="assertive"
        className="flex min-h-dvh w-full items-center justify-center bg-canvas p-6 text-ink"
      >
        <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-float">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-danger/10 text-danger">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="text-base font-semibold text-ink">界面渲染出现异常</h1>
              <p className="mt-1 text-xs leading-5 text-muted">
                当前视图未能正常显示。你可以尝试重置界面状态或刷新整个页面，服务端运行记录不受影响。
              </p>
            </div>
          </div>

          <details className="mt-4 rounded-xl border border-line/80 bg-subtle/60 px-3 py-2 text-xs">
            <summary className="cursor-pointer font-medium text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
              查看错误详情
            </summary>
            <p className="mt-2 break-words font-mono text-[11px] leading-5 text-danger select-text">
              {message}
            </p>
          </details>

          <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={this.handleReset}>
              重置界面
            </Button>
            <Button type="button" variant="primary" size="sm" onClick={this.handleReload}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              刷新页面
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
