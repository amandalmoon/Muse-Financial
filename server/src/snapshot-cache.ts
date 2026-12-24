// P1-3 recalculation snapshot cache.
//
// Heavy analyses whose inputs only change when a collection runs
// (screener per-stock metrics over ~500 names x 400 bars + SEC facts,
// practitioner-market breadth/factors over the full bar history) used
// to rescan millions of rows on every screen open. The computed
// payload is now stored in analysis_snapshots together with a cheap
// input fingerprint (aggregate counts / max timestamps / rounded sums
// over exactly the tables the computation reads, plus the latest
// operation run as a safety net so any recorded collection moves the
// fingerprint even if a source table was missed). A matching
// fingerprint serves the stored payload; the screen shows computedAt
// as the calculation basis time (기준시점), so a cached value is never
// presented as freshly computed.
//
// Fingerprints err toward changing, like data-version.ts: a false
// change only costs one recomputation, while a missed change would
// serve stale analysis. A UTC day bucket is included where the
// computation itself is wall-clock dependent (insider 90-day window,
// plausibility-gate as-of), bounding staleness to one recomputation
// per day even if no collection runs.

import type { Ctx } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { dashboardDataVersion } from "./data-version";

export interface SnapshotResult<T> {
  payload: T;
  /** ISO time the payload was computed (the basis time shown on screen). */
  computedAt: string;
  fromCache: boolean;
  /**
   * Whether the payload is actually stored in analysis_snapshots.
   * False means the cache write failed (the computed value is still
   * served) — surfaced on screen and in operations instead of being
   * swallowed, after the 2026-12-24 regression audit found the cache
   * empty in the real store with no signal anywhere.
   */
  persisted: boolean;
}

/** The snapshot-cached computations, for operations status/warming. */
export const SNAPSHOT_DEFS = [
  { cacheKey: "dashboard:v1", labelKo: "홈 대시보드 조립 결과" },
  { cacheKey: "screener:v1", labelKo: "스크리너 전종목 지표" },
  { cacheKey: "practitioner-market:v1", labelKo: "시장 실무분석 (브레드스·팩터)" },
] as const;

/** Cache key for the home dashboard payload (fingerprint = version token). */
export const DASHBOARD_SNAPSHOT_KEY = "dashboard:v1";

async function fingerprintOf(ctx: Ctx, query: ReturnType<typeof sql>): Promise<string> {
  const rows = await ctx.db<typeof schema>().all<{ v: string | null }>(query);
  return rows[0]?.v ?? "";
}

const DAY_BUCKET = sql`strftime('%Y-%m-%d', 'now')`;
const RUNS_FP = sql`(
  SELECT coalesce(max(id), 0) || ':' || coalesce(max(finished_at), 0)
  FROM operation_runs)`;
// Active top-500 member metadata maintained at collection time
// (price_rows / price_last_date / financial_fact_count / screener
// figures), so any price, financial, or list collection moves it
// without scanning the bar/fact tables themselves.
const ACTIVE_MEMBERS_FP = sql`(
  SELECT count(*) || ':' || coalesce(sum(price_rows), 0) || ':'
    || coalesce(max(price_last_date), '') || ':'
    || coalesce(sum(financial_fact_count), 0) || ':'
    || coalesce(round(sum(coalesce(market_cap, 0))), 0) || ':'
    || coalesce(max(screener_at), 0) || ':'
    || coalesce(round(sum(coalesce(dollar_volume_60, 0))), 0) || ':'
    || coalesce(group_concat(symbol, ','), '')
  FROM (SELECT * FROM universe_members WHERE active = 1 ORDER BY symbol))`;

/** Inputs of the screener computation (terminal.ts getScreener). */
export async function screenerFingerprint(ctx: Ctx): Promise<string> {
  return fingerprintOf(ctx, sql`
    SELECT ${DAY_BUCKET} || '|' || ${ACTIVE_MEMBERS_FP} || '|' ||
      (SELECT count(*) || ':' || coalesce(max(settlement_date), '')
       FROM short_interest) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(date), '')
       FROM short_volume_daily) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(transaction_date), '')
       FROM insider_transactions) || '|' ||
      ${RUNS_FP}
    AS v
  `);
}

/** Inputs of the practitioner-market computation (breadth/factors/cross-asset/rates/macro). */
export async function practitionerMarketFingerprint(ctx: Ctx): Promise<string> {
  return fingerprintOf(ctx, sql`
    SELECT ${DAY_BUCKET} || '|' || ${ACTIVE_MEMBERS_FP} || '|' ||
      (SELECT COUNT(*) || ':' || coalesce(max(date), '') FROM price_history WHERE symbol IN ('SPY', 'QQQ', 'IWM', 'DIA')) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(id), 0)
       FROM indicator_observations) || '|' ||
      (SELECT count(*) || ':' || coalesce(max(updated_at), 0)
       FROM indicator_series) || '|' ||
      ${RUNS_FP}
    AS v
  `);
}

/**
 * Serves the stored snapshot when its fingerprint matches the current
 * inputs; otherwise computes, stores, and returns the fresh payload.
 * A corrupt/unparseable stored payload falls through to recomputation
 * rather than failing the screen. Cache writes are best-effort: if
 * storing fails, the computed payload is still returned.
 */
export async function getOrComputeSnapshot<T>(
  ctx: Ctx,
  cacheKey: string,
  fingerprint: string,
  compute: () => Promise<T>,
): Promise<SnapshotResult<T>> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.analysisSnapshots)
    .where(eq(schema.analysisSnapshots.cacheKey, cacheKey)).limit(1);
  const row = existing[0];
  if (row && row.fingerprint === fingerprint) {
    try {
      return {
        payload: JSON.parse(row.payloadJson) as T,
        computedAt: row.computedAt.toISOString(),
        fromCache: true,
        persisted: true,
      };
    } catch {
      // Fall through and recompute over the corrupt snapshot.
    }
  }
  const payload = await compute();
  const computedAt = new Date();
  let persisted = true;
  try {
    await db.insert(schema.analysisSnapshots)
      .values({
        cacheKey,
        fingerprint,
        payloadJson: JSON.stringify(payload),
        computedAt,
      })
      .onConflictDoUpdate({
        target: schema.analysisSnapshots.cacheKey,
        set: { fingerprint, payloadJson: JSON.stringify(payload), computedAt },
      });
  } catch {
    // Derived cache only; never fail the read because storing failed,
    // but report persisted=false so the failure is visible.
    persisted = false;
  }
  return { payload, computedAt: computedAt.toISOString(), fromCache: false, persisted };
}

export interface SnapshotStatus {
  cacheKey: string;
  labelKo: string;
  exists: boolean;
  computedAt: string | null;
  payloadBytes: number | null;
  /** Stored fingerprint still matches current inputs (next open is a cache hit). */
  fingerprintMatches: boolean;
}

/**
 * Actual-store snapshot status for the operations screen: which
 * snapshots are really stored, when they were computed, and whether
 * the next open would hit the cache or recompute because inputs
 * changed since (a collection moved the fingerprint).
 */
export async function loadSnapshotStatus(ctx: Ctx): Promise<SnapshotStatus[]> {
  const db = ctx.db<typeof schema>();
  const [rows, dashboardFp, screenerFp, practitionerFp] = await Promise.all([
    db.select({
      cacheKey: schema.analysisSnapshots.cacheKey,
      fingerprint: schema.analysisSnapshots.fingerprint,
      computedAt: schema.analysisSnapshots.computedAt,
      payloadBytes: sql<number>`length(${schema.analysisSnapshots.payloadJson})`,
    }).from(schema.analysisSnapshots),
    dashboardDataVersion(ctx),
    screenerFingerprint(ctx),
    practitionerMarketFingerprint(ctx),
  ]);
  const currentFp: Record<string, string> = {
    "dashboard:v1": dashboardFp,
    "screener:v1": screenerFp,
    "practitioner-market:v1": practitionerFp,
  };
  return SNAPSHOT_DEFS.map((def) => {
    const row = rows.find((r) => r.cacheKey === def.cacheKey);
    return {
      cacheKey: def.cacheKey,
      labelKo: def.labelKo,
      exists: row !== undefined,
      computedAt: row?.computedAt.toISOString() ?? null,
      payloadBytes: row ? Number(row.payloadBytes) : null,
      fingerprintMatches: row !== undefined && row.fingerprint === currentFp[def.cacheKey],
    };
  });
}
