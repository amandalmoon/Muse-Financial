// P2-4 client error reporting. Render errors (error-boundary),
// window errors and unhandled rejections are reported to
// reportClientError, which deduplicates by fingerprint server-side.
// Client-side throttling keeps a crash loop from flooding the store:
// the same kind+message is sent at most once per 5 minutes, and at
// most 10 reports per page load. Reporting failures are silent.
import { api } from "./api";

export type ClientErrorKind =
  | "render" | "window" | "unhandledrejection" | "mount";

const sentAt = new Map<string, number>();
let sentCount = 0;
const MAX_PER_LOAD = 10;
const DEDUPE_MS = 5 * 60 * 1000;

export function reportClientError(
  kind: ClientErrorKind,
  error: unknown,
): void {
  try {
    if (sentCount >= MAX_PER_LOAD) return;
    const message = (
      error instanceof Error ? error.message : String(error ?? "unknown error")
    ).slice(0, 500) || "unknown error";
    const key = `${kind}\n${message}`;
    const now = Date.now();
    if (now - (sentAt.get(key) ?? 0) < DEDUPE_MS) return;
    sentAt.set(key, now);
    sentCount += 1;
    const stack = error instanceof Error && error.stack
      ? error.stack.slice(0, 4000)
      : undefined;
    const screen = window.location.hash.slice(0, 200) || undefined;
    api.reportClientError({ kind, message, stack, screen }).catch(() => {
      // Observability must never break the screen it observes.
    });
  } catch {
    // Same: never throw from the reporter.
  }
}

/** Install window-level handlers once (called from main.tsx). */
export function installClientErrorReporting(): void {
  window.addEventListener("error", (event) => {
    reportClientError("window", event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", (event) => {
    reportClientError("unhandledrejection", event.reason);
  });
}
