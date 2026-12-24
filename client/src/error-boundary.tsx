// Last-resort render guard. Without it, one screen's render error
// unmounts the whole React tree and the user sees a blank page with no
// way back (reported 2026-12-22: "화면이 안보입니다" — the fresh-profile
// capture rendered fine, so a restored-screen crash had no recovery
// path). The fallback keeps the shell alive and offers retry / home.
import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportClientError } from "./error-report";

interface Props {
  children: ReactNode;
  /** Extra recovery action (e.g. go home, clear restored workspace). */
  onRecover?: () => void;
  recoverLabel?: string;
}

interface State {
  error: Error | null;
}

export class ScreenErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep the failure visible in the console for diagnosis; the
    // fallback below is what the user acts on.
    console.error("Financial Monitor screen error", error, info.componentStack);
    // P2-4: also report to the store so the failure is visible in
    // the operations observability section after the fact.
    reportClientError("render", error);
  }

  private retry = () => this.setState({ error: null });

  private recover = () => {
    this.props.onRecover?.();
    this.setState({ error: null });
  };

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        role="alert"
        className="mx-auto my-10 max-w-xl border border-[var(--border-strong)] bg-[var(--surface)] px-5 py-6"
      >
        <p className="headline text-xl font-bold">화면을 표시하지 못했습니다</p>
        <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
          이 화면을 그리는 중 오류가 발생했습니다. 저장된 데이터는 그대로입니다.
          다시 시도하거나 홈 화면으로 돌아가세요.
        </p>
        {error.message && (
          <p className="mt-3 break-words bg-[var(--surface-alt)] px-3 py-2 font-mono text-[12px] leading-relaxed text-[var(--dim)]">
            {error.message}
          </p>
        )}
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={this.retry}
            className="border border-[var(--border-strong)] bg-[var(--surface)] px-4 py-2 text-sm font-bold"
          >
            다시 시도
          </button>
          {this.props.onRecover && (
            <button
              type="button"
              onClick={this.recover}
              className="bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)]"
            >
              {this.props.recoverLabel ?? "홈으로 돌아가기"}
            </button>
          )}
        </div>
      </div>
    );
  }
}
