// Snapshot materialization + stale-while-revalidate reads.
//
// Separation plan stages 1-2 (2026-12-25): opening a screen must not
// write, collect, or pay a heavy recomputation. Heavy read models are
// materialized into analysis_snapshots by the collection pipeline
// (ingest post-processing, scheduled ops, warmAnalysisSnapshots) and
// read actions only serve the stored payload:
//
// - fingerprint matches: serve stored payload (fresh).
// - fingerprint differs: serve the last good payload anyway, marked
//   stale with its computedAt basis time; regeneration happens in the
//   collection pipeline, never on the read path
//   (stale-while-revalidate). A stale value is never presented as
//   fresh: every snapshot response carries computedAt + stale.
// - no stored payload yet: compute synchronously from stored rows
//   (read-only) and say so (fromCache=false, persisted=false). The
//   next collection/warming materializes it.
//
// The only write path is materializeSnapshot /
// withSnapshotMaterialization, called from write/collect/ingest
// actions. scripts/check.mjs fails the build if a read-classified
// handler references them (or any DB write / spawn / fetch).
//
// Fingerprints err toward changing: a false change only marks the
// snapshot stale until the next warming, while a missed change would
// serve old analysis as current. A UTC day bucket is included where
// the computation itself is wall-clock dependent.

import { z, type Ctx } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { dashboardDataVersion } from "./data-version";
import { decideSnapshotServe } from "./snapshot-policy";

export interface SnapshotResult<T> {
  payload: T;
  /** ISO time the payload was computed (the basis time shown on screen). */
  computedAt: string;
  fromCache: boolean;
  /** True when inputs changed since computedAt; last good payload served. */
  stale: boolean;
  /**
   * Whether the payload is actually stored in analysis_snapshots.
   * False on a read means nothing was stored yet (computed live,
   * read-only); false on a materialization means the store failed.
   * Surfaced on screen and in operations instead of being swallowed.
   */
  persisted: boolean;
}

/** Freshness contract carried by every snapshot-backed read response. */
export const snapshotMetaSchema = z.object({
  cacheKey: z.string(),
  computedAt: z.string(),
  ageMinutes: z.number(),
  fromCache: z.boolean(),
  stale: z.boolean(),
  persisted: z.boolean(),
  /** Korean freshness line: basis time + age + stale/live state. */
  freshnessKo: z.string(),
});
export type SnapshotMeta = z.infer<typeof snapshotMetaSchema>;

export function snapshotMeta<T>(cacheKey: string, snap: SnapshotResult<T>): SnapshotMeta {
  const ageMinutes = Math.max(
    0, Math.round((Date.now() - new Date(snap.computedAt).getTime()) / 60_000),
  );
  const ageKo = ageMinutes < 60
    ? `${ageMinutes}분 전`
    : ageMinutes < 60 * 24
      ? `${Math.floor(ageMinutes / 60)}시간 ${ageMinutes % 60}분 전`
      : `${Math.floor(ageMinutes / (60 * 24))}일 전`;
  const stateKo = !snap.fromCache
    ? "저장된 스냅샷이 없어 지금 저장 데이터로 계산 (다음 수집 후 물질화)"
    : snap.stale
      ? "입력이 바뀌어 마지막 정상본 표시 중 (수집 후 재계산 예정)"
      : "최신 스냅샷";
  return {
    cacheKey,
    computedAt: snap.computedAt,
    ageMinutes,
    fromCache: snap.fromCache,
    stale: snap.stale,
    persisted: snap.persisted,
    freshnessKo: `기준시점 ${snap.computedAt} · ${ageKo} 계산 · ${stateKo}`,
  };
}

/**
 * The materialized read models, for operations status/warming.
 * slaMinutes: age beyond which operations/alerts flag the snapshot
 * as overdue for re-materialization (stage 5 SLO).
 */
export const SNAPSHOT_DEFS = [
  { cacheKey: "dashboard:v2", labelKo: "홈 대시보드 조립 결과", slaMinutes: 180 },
  { cacheKey: "news-default:v1", labelKo: "뉴스 목록 (기본 정렬)", slaMinutes: 240 },
  { cacheKey: "indicators:v1", labelKo: "지표 요약", slaMinutes: 720 },
  { cacheKey: "policy:v1", labelKo: "정책 사건 목록", slaMinutes: 360 },
  { cacheKey: "bills:v1", labelKo: "법안 목록 (기본)", slaMinutes: 720 },
  { cacheKey: "calendar-home:v1", labelKo: "홈 캘린더 (오늘부터 30일)", slaMinutes: 360 },
  { cacheKey: "calendar:v1", labelKo: "캘린더 (과거 14일·미래 60일)", slaMinutes: 360 },
  { cacheKey: "operations-summary:v1", labelKo: "운영 요약", slaMinutes: 120 },
  { cacheKey: "screener:v1", labelKo: "스크리너 전종목 지표", slaMinutes: 1440 },
  { cacheKey: "practitioner-market:v1", labelKo: "시장 실무분석 (브레드스·팩터)", slaMinutes: 1440 },
] as const;

export type SnapshotKey = (typeof SNAPSHOT_DEFS)[number]["cacheKey"];

/** Cache key for the home dashboard payload (fingerprint = version token). */
export const DASHBOARD_SNAPSHOT_KEY = "dashboard:v2";

async function fingerprintOf(ctx: Ctx, query: ReturnType<typeof sql>): Promise<string> {
  const rows = await ctx.db<typeof schema>().all<{ v: string | null }>(query);
  return rows[0]?.v ?? "";
}

const DAY_BUCKET = sql`strftime('%Y-%m-%d', 'now')`;
const RUNS_FP = sql`(
  SELECT coalesce(max(id), 0) || ':' || coalesce(max(finished_at), 0)
  FROM operation_runs)`;
const NEWS_FP = sql`(
  SELECT count(*) || ':' || coalesce(max(updated_at), 0) || ':' || coalesce(max(id), 0)
  FROM news_events)`;
const USER_STATE_FP = sql`(
  SELECT count(*) || ':' || coalesce(max(updated_at), 0) || ':'
    || coalesce(sum(read), 0) || ':' || coalesce(sum(bookmarked), 0)
  FROM user_state)`;
const POLICY_FP = sql`(
  SELECT count(*) || ':' || coalesce(max(id), 0) || ':' || coalesce(max(fetched_at), 0)
  FROM policy_events)`;
const INDICATORS_FP = sql`(
  SELECT (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM indicator_series)
    || '|' || (SELECT coalesce(max(id), 0) FROM indicator_observations))`;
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

/** Fingerprint per materialized read model (dashboard = version token). */
export async function snapshotFingerprint(ctx: Ctx, cacheKey: SnapshotKey): Promise<string> {
  switch (cacheKey) {
    case "dashboard:v2":
      return dashboardDataVersion(ctx);
    case "screener:v1":
      return screenerFingerprint(ctx);
    case "practitioner-market:v1":
      return practitionerMarketFingerprint(ctx);
    case "news-default:v1":
      return fingerprintOf(ctx, sql`
        SELECT ${NEWS_FP} || '|' || ${USER_STATE_FP} || '|' ||
          (SELECT count(*) || ':' || coalesce(max(id), 0) FROM news_sources) || '|' ||
          (SELECT count(*) || ':' || coalesce(max(created_at), 0) FROM news_ticker_tags) || '|' ||
          ${RUNS_FP} AS v`);
    case "indicators:v1":
      return fingerprintOf(ctx, sql`SELECT ${INDICATORS_FP} || '|' || ${RUNS_FP} AS v`);
    case "policy:v1":
      return fingerprintOf(ctx, sql`SELECT ${POLICY_FP} || '|' || ${RUNS_FP} AS v`);
    case "bills:v1":
      return fingerprintOf(ctx, sql`
        SELECT (SELECT count(*) || ':' || coalesce(max(fetched_at), 0) FROM bills)
          || '|' || ${POLICY_FP} || '|' || ${NEWS_FP} || '|' || ${RUNS_FP} AS v`);
    case "calendar-home:v1":
    case "calendar:v1":
      return fingerprintOf(ctx, sql`
        SELECT ${DAY_BUCKET} || '|' ||
          (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM calendar_events)
          || '|' || ${INDICATORS_FP} || '|' || ${RUNS_FP} AS v`);
    case "operations-summary:v1":
      return fingerprintOf(ctx, sql`
        SELECT ${RUNS_FP} || '|' ||
          (SELECT coalesce(group_concat(job_key || ':' || enabled || ':' || auto_paused
            || ':' || consecutive_failures || ':' || coalesce(paused_until, 0)
            || ':' || coalesce(last_success_at, 0), ''), '')
           FROM (SELECT * FROM operation_job_state ORDER BY job_key)) || '|' ||
          (SELECT count(*) || ':' || coalesce(max(last_attempt_at), 0)
             || ':' || coalesce(max(last_success_at), 0) FROM provider_status)
        AS v`);
  }
}

// Materialization is opt-in per call context: write/collect/ingest
// actions wrap their warming in withSnapshotMaterialization, and
// only then may getOrComputeSnapshot persist. Read actions never
// wrap, so a screen open cannot write the cache (stage 1 purity),
// while the existing screener/practitioner/dashboard handlers keep
// one code path for read and warming.
const materializing = new WeakSet<object>();

export async function withSnapshotMaterialization<T>(
  ctx: Ctx,
  run: () => Promise<T>,
): Promise<T> {
  materializing.add(ctx as object);
  try {
    return await run();
  } finally {
    materializing.delete(ctx as object);
  }
}

async function storeSnapshot(
  ctx: Ctx,
  cacheKey: string,
  fingerprint: string,
  payload: unknown,
  computedAt: Date,
): Promise<boolean> {
  try {
    await ctx.db<typeof schema>().insert(schema.analysisSnapshots)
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
    return true;
  } catch {
    // Derived cache only; never fail the caller because storing
    // failed, but report persisted=false so the failure is visible.
    return false;
  }
}

/**
 * Read path (pure): serve the stored payload when present — fresh
 * when the fingerprint matches, stale-marked last-good otherwise —
 * and compute read-only only when nothing is stored yet.
 * Materialization path (inside withSnapshotMaterialization):
 * recompute when the fingerprint differs and persist the result.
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
  const mayMaterialize = materializing.has(ctx as object);
  const decision = decideSnapshotServe({
    exists: row !== undefined,
    fingerprintMatches: row?.fingerprint === fingerprint,
    mayMaterialize,
  });
  if (row && decision === "serve-stored") {
    try {
      return {
        payload: JSON.parse(row.payloadJson) as T,
        computedAt: row.computedAt.toISOString(),
        fromCache: true,
        stale: row.fingerprint !== fingerprint,
        persisted: true,
      };
    } catch {
      // Corrupt stored payload: fall through to a read-only compute
      // (or a materializing recompute that overwrites it).
    }
  }
  const payload = await compute();
  const computedAt = new Date();
  if (!mayMaterialize) {
    return {
      payload,
      computedAt: computedAt.toISOString(),
      fromCache: false,
      stale: false,
      persisted: false,
    };
  }
  const persisted = await storeSnapshot(ctx, cacheKey, fingerprint, payload, computedAt);
  return {
    payload,
    computedAt: computedAt.toISOString(),
    fromCache: false,
    stale: false,
    persisted,
  };
}

/**
 * Explicit materialization for read models whose builder is called
 * directly (not through a read handler): compute and persist.
 * Write/collect/ingest actions only.
 */
export async function materializeSnapshot<T>(
  ctx: Ctx,
  cacheKey: SnapshotKey,
  compute: () => Promise<T>,
): Promise<SnapshotResult<T>> {
  const fingerprint = await snapshotFingerprint(ctx, cacheKey);
  return withSnapshotMaterialization(ctx, () =>
    getOrComputeSnapshot(ctx, cacheKey, fingerprint, compute));
}

export interface SnapshotStatus {
  cacheKey: string;
  labelKo: string;
  exists: boolean;
  computedAt: string | null;
  payloadBytes: number | null;
  /** Stored fingerprint still matches current inputs (next open is fresh). */
  fingerprintMatches: boolean;
  /** Minutes since computedAt; null when nothing is stored. */
  ageMinutes: number | null;
  /** Age SLA for re-materialization (stage 5). */
  slaMinutes: number;
  /** Stored but older than the SLA, or missing entirely. */
  slaBreached: boolean;
}

/**
 * Actual-store snapshot status for the operations screen: which
 * snapshots are really stored, when they were computed, whether the
 * next open would serve fresh or stale last-good, and whether the
 * age exceeds the re-materialization SLA.
 */
export async function loadSnapshotStatus(ctx: Ctx): Promise<SnapshotStatus[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select({
    cacheKey: schema.analysisSnapshots.cacheKey,
    fingerprint: schema.analysisSnapshots.fingerprint,
    computedAt: schema.analysisSnapshots.computedAt,
    payloadBytes: sql<number>`length(${schema.analysisSnapshots.payloadJson})`,
  }).from(schema.analysisSnapshots);
  const now = Date.now();
  const statuses: SnapshotStatus[] = [];
  for (const def of SNAPSHOT_DEFS) {
    const row = rows.find((r) => r.cacheKey === def.cacheKey);
    const fingerprint = await snapshotFingerprint(ctx, def.cacheKey);
    const ageMinutes = row
      ? Math.max(0, Math.round((now - row.computedAt.getTime()) / 60_000))
      : null;
    statuses.push({
      cacheKey: def.cacheKey,
      labelKo: def.labelKo,
      exists: row !== undefined,
      computedAt: row?.computedAt.toISOString() ?? null,
      payloadBytes: row ? Number(row.payloadBytes) : null,
      fingerprintMatches: row !== undefined && row.fingerprint === fingerprint,
      ageMinutes,
      slaMinutes: def.slaMinutes,
      slaBreached: ageMinutes === null || ageMinutes > def.slaMinutes,
    });
  }
  return statuses;
}
