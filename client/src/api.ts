// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. `createActionClient` returns a proxy that POSTs `{action, args}`
// to `./actions` and returns the typed response.
//
// `import type { Actions }` is type-only by design: the client bundle never
// pulls in any server runtime (bun:sqlite, file APIs, etc.). With
// `verbatimModuleSyntax: true`, dropping `type` is a compile error.

// P2-4 action latency telemetry: every call through `api` is timed on
// the client (the latency the user feels) and batched to
// reportActionTelemetry every 5s, 5 samples, or page hide. Only the action
// name, duration and success are sent — never arguments or payloads.
// The report actions themselves are excluded so reporting cannot
// recurse or inflate its own numbers. Telemetry failures are silent:
// observability must never break the screen it observes.
import type { Actions } from "../../server/src/actions";
import { createActionClient } from "@hatch/space-sdk/client";

const rawApi = createActionClient<typeof Actions>();

interface TelemetrySample {
  action: string;
  durationMs: number;
  ok: boolean;
}

const TELEMETRY_EXCLUDED = new Set(["reportActionTelemetry", "reportClientError"]);
const buffer: TelemetrySample[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flushTelemetry(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (buffer.length === 0) return;
  const samples = buffer.splice(0, buffer.length);
  rawApi.reportActionTelemetry({ samples }).catch(() => {
    // Dropped samples are acceptable; retrying would distort timing.
  });
}

function recordTelemetry(action: string, durationMs: number, ok: boolean): void {
  if (TELEMETRY_EXCLUDED.has(action)) return;
  buffer.push({
    action,
    durationMs: Math.min(600_000, Math.max(0, Math.round(durationMs))),
    ok,
  });
  if (buffer.length >= 5) {
    flushTelemetry();
  } else if (flushTimer === null) {
    flushTimer = setTimeout(flushTelemetry, 5_000);
  }
}

// Flush before the page goes away: the 30s/50-sample batch alone
// left action_telemetry at 0 rows in the actual store because
// short visits closed before the timer fired (operations
// verification bundle). pagehide/visibilitychange cover tab
// switches and app backgrounding on phones.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushTelemetry);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushTelemetry();
  });
}

export const api = new Proxy(rawApi, {
  get(target, prop, receiver) {
    const value: unknown = Reflect.get(target, prop, receiver);
    if (typeof value !== "function" || typeof prop !== "string") return value;
    return async (...args: unknown[]) => {
      const started = performance.now();
      try {
        const result: unknown = await Reflect.apply(value, target, args);
        recordTelemetry(prop, performance.now() - started, true);
        return result;
      } catch (error) {
        recordTelemetry(prop, performance.now() - started, false);
        throw error;
      }
    };
  },
});

// Re-exported for convenience so client code can do
//
//     import { api, type ApiResponse } from "./api";
//     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
//
// They are also available directly from "@hatch/space-sdk/client".
export type { ApiRequest, ApiResponse } from "@hatch/space-sdk/client";
