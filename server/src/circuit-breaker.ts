// Per-source circuit breaker / backoff (separation plan stage 4).
//
// One shared rule for every collection source instead of per-source
// ad-hoc gates: after CIRCUIT_FAILURE_THRESHOLD consecutive failures
// the circuit opens and the source is not called again until the
// backoff window passes; then exactly one half-open probe is allowed
// (the next scheduled attempt), success closes the circuit, failure
// re-opens it with a longer backoff. This is the Nasdaq no-response
// lesson generalized: a blocked source must not be hammered, and one
// source's outage must not propagate to other sources or screens —
// screens show last success + delay, never a loading error.
//
// State is derived from the recorded call log (provider_logs), so
// there is no second state table to drift. Job-level backoff
// (job-lease.ts) uses the same BACKOFF schedule.

/** Backoff after the n-th consecutive failure (minutes, capped). */
export const CIRCUIT_BACKOFF_MINUTES = [15, 30, 60, 120, 240] as const;

/** Consecutive failures that open the circuit. */
export const CIRCUIT_FAILURE_THRESHOLD = 3;

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitStatus {
  state: CircuitState;
  consecutiveFailures: number;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
  /** When the half-open probe becomes allowed; null when closed. */
  retryAt: string | null;
  /** Korean operator line: state + last success + retry time. */
  detailKo: string;
}

export function circuitBackoffMs(consecutiveFailures: number): number {
  const index = Math.min(
    Math.max(consecutiveFailures - CIRCUIT_FAILURE_THRESHOLD, 0),
    CIRCUIT_BACKOFF_MINUTES.length - 1,
  );
  return (CIRCUIT_BACKOFF_MINUTES[index] ?? 240) * 60_000;
}

/**
 * Derive circuit state from a source's recent outcomes, newest
 * first. `now` is injectable for the isolated gate test.
 */
export function circuitStatus(
  outcomesNewestFirst: { ok: boolean; atMs: number }[],
  now: number = Date.now(),
): CircuitStatus {
  let consecutiveFailures = 0;
  let lastFailureAt: number | null = null;
  let lastSuccessAt: number | null = null;
  for (const outcome of outcomesNewestFirst) {
    if (outcome.ok) {
      if (lastSuccessAt === null) lastSuccessAt = outcome.atMs;
      break;
    }
    consecutiveFailures += 1;
    if (lastFailureAt === null) lastFailureAt = outcome.atMs;
  }
  if (lastSuccessAt === null) {
    const success = outcomesNewestFirst.find((o) => o.ok);
    lastSuccessAt = success?.atMs ?? null;
  }
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  if (consecutiveFailures < CIRCUIT_FAILURE_THRESHOLD || lastFailureAt === null) {
    return {
      state: "closed",
      consecutiveFailures,
      lastFailureAt: iso(lastFailureAt),
      lastSuccessAt: iso(lastSuccessAt),
      retryAt: null,
      detailKo: consecutiveFailures === 0
        ? "정상 (최근 실패 없음)"
        : `연속 실패 ${consecutiveFailures}회 (차단 기준 ${CIRCUIT_FAILURE_THRESHOLD}회 미만)`,
    };
  }
  const retryAtMs = lastFailureAt + circuitBackoffMs(consecutiveFailures);
  const open = now < retryAtMs;
  return {
    state: open ? "open" : "half-open",
    consecutiveFailures,
    lastFailureAt: iso(lastFailureAt),
    lastSuccessAt: iso(lastSuccessAt),
    retryAt: iso(retryAtMs),
    detailKo: open
      ? `서킷 열림 — 연속 실패 ${consecutiveFailures}회, ${iso(retryAtMs)}까지 호출 중단 (기존 저장 데이터 유지, 마지막 성공 ${iso(lastSuccessAt) ?? "없음"})`
      : `half-open — 연속 실패 ${consecutiveFailures}회 후 백오프 경과, 다음 시도 1회 허용 (마지막 성공 ${iso(lastSuccessAt) ?? "없음"})`,
  };
}

import type { Ctx } from "@hatch/space-sdk";
import { desc, eq } from "drizzle-orm";
import * as schema from "./schema";

/** Circuit state for one provider from its recorded call log. */
export async function loadProviderCircuit(ctx: Ctx, provider: string): Promise<CircuitStatus> {
  const rows = await ctx.db<typeof schema>()
    .select({ ok: schema.providerLogs.ok, calledAt: schema.providerLogs.calledAt })
    .from(schema.providerLogs)
    .where(eq(schema.providerLogs.provider, provider))
    .orderBy(desc(schema.providerLogs.id)).limit(12);
  return circuitStatus(rows.map((r) => ({ ok: r.ok, atMs: r.calledAt.getTime() })));
}
