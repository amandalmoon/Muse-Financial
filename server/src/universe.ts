// Listed universe: full Nasdaq-screener inventory graded by market cap +
// liquidity, plus the S&P 500 subset (top-500) breadth/sector/return
// aggregates computed from stored Nasdaq daily bars, plus the chunked
// collection action. Everything here reads stored rows; collection is
// the only path that calls out, and it never deletes stored history.
//
// Honesty constraints surfaced to the client:
// - The universe is the CURRENT constituent list, so historical breadth
//   has survivorship bias (removed companies are absent).
// - Returns are dividend-excluded price returns; total return is not
//   provided by the source and is never synthesized.
// - Cap weights use the Nasdaq screener's vendor market cap, which
//   double-counts dual share classes; they are approximate.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, inArray, sql } from "drizzle-orm";
import {
  CLASSIFICATION_VERSION,
  GRADE_ANALYSIS_POLICY,
  GRADE_LABEL_KO,
  GRADE_THRESHOLDS,
  LIQUIDITY_WINDOW,
  SECURITY_TYPE_LABEL_KO,
  classifyGrade,
  classifyGradeWithFallback,
  gradePolicy,
  isEquityType,
  marketCapSourceLabelKo,
  medianDollarVolume60,
  type Grade,
  type SecurityType,
} from "./grades";
import {
  SEC_TICKERS_EXCHANGE_URL,
  UNIVERSE_LIST_PAGE,
  UNIVERSE_LIST_URL,
  UNIVERSE_SCREENER_URL,
    collectSharesOutstanding,
  collectUniversePrices,
  collectYahooHistory,
  recomputeGrades,
  recordProviderOutcome,
  refreshFullUniverse,
  refreshUniverse,
} from "./providers";
import { collectPriceCompletionChunk } from "./price-completion";
import { collectFinancialsBatch } from "./history";
import {
  NORMALIZATION_PAUSE_MESSAGE,
  isNormalizationActive,
} from "./financials-store";
import { dayChangeGate, gateSchema } from "./plausibility";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { idempotencyKeySchema, withIdempotency } from "./idempotency";
import { syncSecurityMaster } from "./security-master";
import { recordGradeUniverseHistory } from "./grade-history";
import { recordAttributeHistory } from "./attribute-history";

export {
  CLASSIFICATION_VERSION,
  GRADE_ANALYSIS_POLICY,
  GRADE_THRESHOLDS,
  LIQUIDITY_WINDOW,
  classifyGrade,
  classifyGradeWithFallback,
  gradePolicy,
  marketCapSourceLabelKo,
  medianDollarVolume60,
  type Grade,
};


// Yahoo recent-bar rotation for Nasdaq tarpits: while Nasdaq times
// out, universe daily bars otherwise freeze at the last backfill
// date (2026-12-16 while tracked names stayed fresh via Yahoo).
// Fill missing recent dates for the stalest core/extended/SP500
// names from the Yahoo chart surface (gap-fill only, source=yahoo,
// never overwriting Nasdaq bars) and refresh their coverage stamps
// from the canonical rows. Does not mark 10y backfill complete.
export async function collectYahooRecentUniverse(
  ctx: Ctx, limit: number,
): Promise<{ processed: number; succeeded: number; savedRows: number; failures: string[] }> {
  const db = ctx.db<typeof schema>();
  const staleBefore = new Date(Date.now() - 4 * 86400_000).toISOString().slice(0, 10);
  const targets = await db.all<{ symbol: string }>(sql`
    SELECT symbol FROM universe_members
    WHERE listed = 1 AND security_type IN ('common', 'adr')
      AND price_last_date IS NOT NULL AND price_last_date < ${staleBefore}
      AND (in_sp500 = 1 OR grade IN ('core', 'extended')
        OR provisional_grade IN ('core', 'extended'))
    ORDER BY price_last_date ASC, market_cap DESC
    LIMIT ${limit}`);
  if (targets.length === 0) {
    return { processed: 0, succeeded: 0, savedRows: 0, failures: [] };
  }
  const symbols = targets.map((t) => t.symbol);
  // Four lanes keep a 40-symbol chunk inside the action time
  // budget; sequential Yahoo fetches timed out at 100 symbols.
  const lanes: string[][] = [[], [], [], []];
  symbols.forEach((symbol, i) => lanes[i % 4]?.push(symbol));
  const parts = await Promise.all(lanes
    .filter((lane) => lane.length > 0)
    .map((lane) => collectYahooHistory(ctx, lane, "1y", { delayMs: 150 })));
  const yahoo = {
    processed: parts.reduce((sum, part) => sum + part.processed, 0),
    succeeded: parts.reduce((sum, part) => sum + part.succeeded, 0),
    barRowsInserted: parts.reduce((sum, part) => sum + part.barRowsInserted, 0),
    failures: parts.flatMap((part) => part.failures),
  };
  const coverage = await db.select({
    symbol: schema.priceHistoryCanonical.symbol,
    rows: sql<number>`count(*)`,
    first: sql<string | null>`min(${schema.priceHistoryCanonical.date})`,
    last: sql<string | null>`max(${schema.priceHistoryCanonical.date})`,
  }).from(schema.priceHistoryCanonical)
    .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
    .groupBy(schema.priceHistoryCanonical.symbol);
  const now = new Date();
  for (const cov of coverage) {
    await db.update(schema.universeMembers).set({
      priceFirstDate: cov.first,
      priceLastDate: cov.last,
      priceRows: cov.rows,
      priceFetchedAt: now,
      priceError: null,
    }).where(eq(schema.universeMembers.symbol, cov.symbol)).catch(() => undefined);
  }
  return {
    processed: yahoo.processed,
    succeeded: yahoo.succeeded,
    savedRows: yahoo.barRowsInserted,
    failures: yahoo.failures.slice(0, 10),
  };
}

const HORIZONS = [
  { key: "ret1d", labelKo: "1일", bars: 1 },
  { key: "ret1w", labelKo: "1주", bars: 5 },
  { key: "ret1m", labelKo: "1개월", bars: 21 },
  { key: "ret3m", labelKo: "3개월", bars: 63 },
  { key: "ret1y", labelKo: "1년", bars: 252 },
] as const;

type HorizonKey = (typeof HORIZONS)[number]["key"];

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  const lo = sorted[mid - 1] ?? hi;
  return sorted.length % 2 === 1 ? hi : (lo + hi) / 2;
}

function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export interface GradeInfo {
  symbol: string;
  name: string;
  sector: string | null;
  marketCap: number | null;
  marketCapSource: string | null;
  grade: Grade;
  gradeLabelKo: string;
  gradeReasonKo: string;
  dollarVolume60: number | null;
  ret1d: number | null;
  lastDate: string | null;
}

interface GradeMember {
  symbol: string;
  name: string;
  sector: string | null;
  marketCap: number | null;
  marketCapSource: string | null;
  lastSale: number | null;
  dayVolume: number | null;
  priceLastDate: string | null;
}
const gradeMemberCols = {
  symbol: schema.universeMembers.symbol,
  name: schema.universeMembers.name,
  sector: schema.universeMembers.sector,
  marketCap: schema.universeMembers.marketCap,
  marketCapSource: schema.universeMembers.marketCapSource,
  lastSale: schema.universeMembers.lastSale,
  dayVolume: schema.universeMembers.dayVolume,
  priceLastDate: schema.universeMembers.priceLastDate,
};

async function gradeInfoFor(
  ctx: Ctx,
  members: GradeMember[],
): Promise<Map<string, GradeInfo>> {
  const out = new Map<string, GradeInfo>();
  if (members.length === 0) return out;
  const db = ctx.db<typeof schema>();
  const symbols = members.map((m) => m.symbol);
  const maxRow = await db
    .select({ last: sql<string | null>`max(${schema.priceHistoryCanonical.date})` })
    .from(schema.priceHistoryCanonical)
    .where(inArray(schema.priceHistoryCanonical.symbol, symbols));
  const latestDate = maxRow[0]?.last ?? null;
  const barsBy = new Map<string, { date: string; close: number; volume: number | null }[]>();
  if (latestDate) {
    // 60거래일 유동성 + 전일 수익률이면 최근 약 100일이면 충분하다.
    const cutoff = new Date(`${latestDate}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - 100);
    const rows = await db
      .select({
        symbol: schema.priceHistoryCanonical.symbol,
        date: schema.priceHistoryCanonical.date,
        close: schema.priceHistoryCanonical.close,
        volume: schema.priceHistoryCanonical.volume,
      })
      .from(schema.priceHistoryCanonical)
      .where(
        sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join(symbols.map((s) => sql`${s}`), sql`, `)}) AND ${schema.priceHistoryCanonical.date} >= ${cutoff.toISOString().slice(0, 10)}`,
      )
      .orderBy(schema.priceHistoryCanonical.symbol, schema.priceHistoryCanonical.date);
    for (const row of rows) {
      const list = barsBy.get(row.symbol) ?? [];
      list.push({ date: row.date, close: row.close, volume: row.volume });
      barsBy.set(row.symbol, list);
    }
  }
  for (const member of members) {
    const bars = barsBy.get(member.symbol) ?? [];
    const last = bars[bars.length - 1] ?? null;
    const prev = bars[bars.length - 2] ?? null;
    const dollarVolume60 = medianDollarVolume60(bars);
    const classified = classifyGradeWithFallback(
      member.marketCap, dollarVolume60,
      member.lastSale !== null && member.dayVolume !== null && member.lastSale > 0 && member.dayVolume > 0
        ? member.lastSale * member.dayVolume : null,
      member.marketCapSource,
    );
    out.set(member.symbol, {
      symbol: member.symbol,
      name: member.name,
      sector: member.sector,
      marketCap: member.marketCap,
      marketCapSource: member.marketCapSource,
      grade: classified.grade,
      gradeLabelKo: classified.labelKo,
      gradeReasonKo: classified.reasonKo,
      dollarVolume60,
      ret1d: last && prev && prev.close > 0
        ? ((last.close - prev.close) / prev.close) * 100
        : null,
      lastDate: last?.date ?? member.priceLastDate,
    });
  }
  return out;
}

/** 지정 종목들의 등급 (유니버스 구성종목만; ETF·유니버스 외는 없음). */
export async function loadGradeMap(
  ctx: Ctx,
  symbols: string[],
): Promise<Map<string, GradeInfo>> {
  const unique = [...new Set(symbols.map((s) => s.toUpperCase()))];
  if (unique.length === 0) return new Map();
  const members = await ctx.db<typeof schema>()
    .select(gradeMemberCols)
    .from(schema.universeMembers)
    .where(inArray(schema.universeMembers.symbol, unique));
  return gradeInfoFor(ctx, members);
}

/** 전체 구성종목의 등급 스냅샷 (등급별 시장 폭·알림 판정용). */
export async function loadGradeSnapshot(
  ctx: Ctx,
): Promise<{ asOfDate: string | null; rows: GradeInfo[]; bySymbol: Map<string, GradeInfo> }> {
  const members = await ctx.db<typeof schema>()
    .select(gradeMemberCols)
    .from(schema.universeMembers)
    .where(eq(schema.universeMembers.active, true));
  const bySymbol = await gradeInfoFor(ctx, members);
  const rows = [...bySymbol.values()];
  const asOfDate = rows.reduce<string | null>(
    (acc, r) => (r.lastDate && (!acc || r.lastDate > acc) ? r.lastDate : acc),
    null,
  );
  return { asOfDate, rows, bySymbol };
}

// One aggregate row for collection summaries — loading every member
// row (all columns) just to count listed/equity/backfilled was pure
// overhead at the end of every collection chunk.
async function fullUniverseCounts(ctx: Ctx): Promise<{
  listed: number; equity: number; backfilled: number;
  missingMarketCap: number; unclassified: number;
}> {
  const rows = await ctx.db<typeof schema>()
    .select({
      listed: sql<number>`sum(CASE WHEN ${schema.universeMembers.listed} = 1 THEN 1 ELSE 0 END)`,
      equity: sql<number>`sum(CASE WHEN ${schema.universeMembers.listed} = 1
        AND ${schema.universeMembers.securityType} IN ('common', 'adr') THEN 1 ELSE 0 END)`,
      backfilled: sql<number>`sum(CASE WHEN ${schema.universeMembers.listed} = 1
        AND ${schema.universeMembers.securityType} IN ('common', 'adr')
        AND ${schema.universeMembers.priceBackfilledAt} IS NOT NULL THEN 1 ELSE 0 END)`,
      missingMarketCap: sql<number>`sum(CASE WHEN ${schema.universeMembers.listed} = 1
        AND ${schema.universeMembers.securityType} IN ('common', 'adr')
        AND ${schema.universeMembers.marketCap} IS NULL THEN 1 ELSE 0 END)`,
      unclassified: sql<number>`sum(CASE WHEN ${schema.universeMembers.listed} = 1
        AND ${schema.universeMembers.securityType} IN ('common', 'adr')
        AND coalesce(${schema.universeMembers.grade}, ${schema.universeMembers.provisionalGrade}, 'unclassified') = 'unclassified'
        THEN 1 ELSE 0 END)`,
    })
    .from(schema.universeMembers)
    .catch(() => []);
  const r = rows[0];
  return {
    listed: Number(r?.listed ?? 0),
    equity: Number(r?.equity ?? 0),
    backfilled: Number(r?.backfilled ?? 0),
    missingMarketCap: Number(r?.missingMarketCap ?? 0),
    unclassified: Number(r?.unclassified ?? 0),
  };
}

function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const k = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(k);
  const hi = Math.ceil(k);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  return lo === hi ? loVal : loVal * (hi - k) + hiVal * (k - lo);
}

function distribution(xs: number[]) {
  return {
    count: xs.length,
    min: xs.length ? Math.min(...xs) : null,
    p5: percentile(xs, 5),
    p10: percentile(xs, 10),
    p25: percentile(xs, 25),
    median: percentile(xs, 50),
    p75: percentile(xs, 75),
    p90: percentile(xs, 90),
    max: xs.length ? Math.max(...xs) : null,
  };
}

const memberSchema = z.object({
  symbol: z.string(),
  name: z.string(),
  sector: z.string().nullable(),
  marketCap: z.number().nullable(),
  marketCapSource: z.string().nullable(),
  marketCapSourceLabelKo: z.string().nullable(),
  sharesOutstanding: z.number().nullable(),
  sharesClass: z.string().nullable(),
  sharesPeriodEnd: z.string().nullable(),
  close: z.number().nullable(),
  lastDate: z.string().nullable(),
  ret1d: z.number().nullable(),
  ret1w: z.number().nullable(),
  ret1m: z.number().nullable(),
  ret3m: z.number().nullable(),
  ret1y: z.number().nullable(),
  above50: z.boolean().nullable(),
  above200: z.boolean().nullable(),
  priceRows: z.number(),
  priceFirstDate: z.string().nullable(),
  backfilled: z.boolean(),
  priceError: z.string().nullable(),
  dollarVolume60: z.number().nullable(),
  dollarVolume20: z.number().nullable(),
  volumeDays60: z.number(),
  turnover60Pct: z.number().nullable(),
  grade: z.enum(["core", "extended", "watch", "excluded", "unclassified"]),
  gradeLabelKo: z.string(),
  gradeReasonKo: z.string(),
});

const distributionSchema = z.object({
  count: z.number(),
  min: z.number().nullable(),
  p5: z.number().nullable(),
  p10: z.number().nullable(),
  p25: z.number().nullable(),
  median: z.number().nullable(),
  p75: z.number().nullable(),
  p90: z.number().nullable(),
  max: z.number().nullable(),
});

const horizonSummarySchema = z.object({
  key: z.string(),
  labelKo: z.string(),
  sample: z.number(),
  advancers: z.number(),
  decliners: z.number(),
  medianPct: z.number().nullable(),
  equalWeightPct: z.number().nullable(),
  capWeightPct: z.number().nullable(),
});

export function createUniverseActions(deps: {
  readContactEmail: (ctx: Ctx) => Promise<string>;
  defaultContactEmail: string;
}) {
  return {
    getTop500: defineAction({
      description:
        "Top-500 universe (current S&P 500 constituents, ~503 tickers): collection coverage, market breadth, horizon/sector returns, per-member returns, and the finalized market-cap + liquidity classification (v1, 2026-12-17): per-member grade from market cap (Nasdaq screener vendor figure, or SEC shares-outstanding x price derived cap labeled shares_x_price when the screener publishes none, e.g. BF.B) and 60-trading-day median dollar volume (core ≥$10B & ≥$25M, extended ≥$2B & ≥$5M, watch ≥$0.3B & ≥$1M, else excluded; cap/volume still unconfirmable = unclassified, never estimated), cap/liquidity/turnover distributions, grade counts and cap share, smallest-cap and lowest-liquidity members, ±20% boundary members, and per-grade analysis using grade-appropriate methods (core: cap+equal weight and median; extended: equal weight and median only; watch: counts and median only; excluded/unclassified: excluded from aggregates; samples under 5 get counts only, no fabricated aggregates). Dividend-excluded price returns only; survivorship bias and dual-class cap double-counting are stated in the notes.",
      request: z.object({}),
      response: z.object({
        members: z.array(memberSchema),
        coverage: z.object({
          memberCount: z.number(),
          withPrices: z.number(),
          backfilled: z.number(),
          remainingBackfill: z.number(),
          priceRows: z.number(),
          latestDate: z.string().nullable(),
          listUpdatedAt: z.string().nullable(),
          failures: z.number(),
        }),
        breadth: z.object({
          advancers: z.number(),
          decliners: z.number(),
          unchanged: z.number(),
          pctAbove50: z.number().nullable(),
          pctAbove200: z.number().nullable(),
          newHighs52w: z.number(),
          newLows52w: z.number(),
        }),
        horizons: z.array(horizonSummarySchema),
        sectors: z.array(
          z.object({
            sector: z.string(),
            count: z.number(),
            withPrices: z.number(),
            advancers: z.number(),
            decliners: z.number(),
            medianRet1d: z.number().nullable(),
            medianRet1m: z.number().nullable(),
            marketCap: z.number().nullable(),
          }),
        ),
        classification: z.object({
          version: z.string(),
          asOfDate: z.string().nullable(),
          liquidityWindowDays: z.number(),
          thresholds: z.array(z.object({
            grade: z.string(),
            labelKo: z.string(),
            minMarketCap: z.number(),
            minDollarVolume60: z.number(),
            managementKo: z.string(),
            analysisKo: z.string(),
            count: z.number(),
            capSharePct: z.number().nullable(),
          })),
          gradeAnalysis: z.array(z.object({
            grade: z.string(),
            labelKo: z.string(),
            count: z.number(),
            sample1d: z.number(),
            advancers: z.number(),
            decliners: z.number(),
            pctAbove50: z.number().nullable(),
            pctAbove200: z.number().nullable(),
            medianRet1d: z.number().nullable(),
            medianRet1m: z.number().nullable(),
            medianRet1y: z.number().nullable(),
            equalRet1m: z.number().nullable(),
            capRet1m: z.number().nullable(),
            methodKo: z.string(),
            aggregateNoteKo: z.string(),
          })),
          unclassifiedCount: z.number(),
          marketCapDist: distributionSchema,
          dollarVolume60Dist: distributionSchema,
          turnover60Dist: distributionSchema,
          smallestCap: z.array(z.object({
            symbol: z.string(), name: z.string(),
            marketCap: z.number().nullable(), dollarVolume60: z.number().nullable(),
            gradeLabelKo: z.string(),
          })),
          lowestLiquidity: z.array(z.object({
            symbol: z.string(), name: z.string(),
            marketCap: z.number().nullable(), dollarVolume60: z.number().nullable(),
            gradeLabelKo: z.string(),
          })),
          boundary: z.array(z.object({
            symbol: z.string(), name: z.string(), gradeLabelKo: z.string(),
            marketCap: z.number().nullable(), dollarVolume60: z.number().nullable(),
            nearKo: z.string(),
          })),
          boundaryCount: z.number(),
          rulesKo: z.array(z.string()),
        }),
        notes: z.array(z.string()),
        sources: z.array(z.object({ labelKo: z.string(), url: z.string() })),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const members = await db
          .select({
            symbol: schema.universeMembers.symbol,
            name: schema.universeMembers.name,
            sector: schema.universeMembers.sector,
            marketCap: schema.universeMembers.marketCap,
            marketCapSource: schema.universeMembers.marketCapSource,
            sharesOutstanding: schema.universeMembers.sharesOutstanding,
            sharesClass: schema.universeMembers.sharesClass,
            sharesPeriodEnd: schema.universeMembers.sharesPeriodEnd,
            lastSale: schema.universeMembers.lastSale,
            dayVolume: schema.universeMembers.dayVolume,
            priceRows: schema.universeMembers.priceRows,
            priceFirstDate: schema.universeMembers.priceFirstDate,
            priceLastDate: schema.universeMembers.priceLastDate,
            priceBackfilledAt: schema.universeMembers.priceBackfilledAt,
            priceError: schema.universeMembers.priceError,
            lastSeenAt: schema.universeMembers.lastSeenAt,
          })
          .from(schema.universeMembers)
          .where(eq(schema.universeMembers.active, true));
        const symbols = members.map((m) => m.symbol);
        // Last ~370 calendar days of bars cover 1y returns, 200-day
        // averages and 52-week extremes for every member.
        const maxRow = symbols.length > 0
          ? await db
              .select({ last: sql<string | null>`max(${schema.priceHistoryCanonical.date})` })
              .from(schema.priceHistoryCanonical)
              .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
          : [];
        const latestDate = maxRow[0]?.last ?? null;
        const closesBySymbol = new Map<string, { date: string; close: number; volume: number | null }[]>();
        if (latestDate && symbols.length > 0) {
          const cutoff = new Date(`${latestDate}T00:00:00Z`);
          cutoff.setUTCDate(cutoff.getUTCDate() - 370);
          const cutoffKey = cutoff.toISOString().slice(0, 10);
          const rows = await db
            .select({
              symbol: schema.priceHistoryCanonical.symbol,
              date: schema.priceHistoryCanonical.date,
              close: schema.priceHistoryCanonical.close,
              volume: schema.priceHistoryCanonical.volume,
            })
            .from(schema.priceHistoryCanonical)
            .where(
              sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join(symbols.map((s) => sql`${s}`), sql`, `)}) AND ${schema.priceHistoryCanonical.date} >= ${cutoffKey}`,
            )
            .orderBy(schema.priceHistoryCanonical.symbol, schema.priceHistoryCanonical.date);
          for (const row of rows) {
            const list = closesBySymbol.get(row.symbol) ?? [];
            list.push({ date: row.date, close: row.close, volume: row.volume });
            closesBySymbol.set(row.symbol, list);
          }
        }

        const memberRows = members
          .map((member) => {
            const closes = closesBySymbol.get(member.symbol) ?? [];
            const last = closes[closes.length - 1] ?? null;
            const ret = (bars: number): number | null => {
              const base = closes[closes.length - 1 - bars];
              return last && base && base.close > 0
                ? ((last.close - base.close) / base.close) * 100
                : null;
            };
            const above = (window: number): boolean | null => {
              if (!last || closes.length < window) return null;
              const slice = closes.slice(-window);
              const avg = slice.reduce((a, p) => a + p.close, 0) / slice.length;
              return last.close > avg;
            };
            const year = closes.slice(-252);
            const dollarVolumes = (window: number): number[] =>
              closes.slice(-window)
                .filter((p) => p.volume !== null && p.volume > 0 && p.close > 0)
                .map((p) => p.close * (p.volume ?? 0));
            const dv60Values = dollarVolumes(LIQUIDITY_WINDOW);
            // 최소 40거래일 거래량이 있어야 60일 유동성으로 인정한다.
            const dollarVolume60 = dv60Values.length >= 40 ? median(dv60Values) : null;
            const dv20Values = dollarVolumes(20);
            const dollarVolume20 = dv20Values.length >= 15 ? median(dv20Values) : null;
            const classified = classifyGradeWithFallback(
              member.marketCap, dollarVolume60,
              member.lastSale !== null && member.dayVolume !== null && member.lastSale > 0 && member.dayVolume > 0
                ? member.lastSale * member.dayVolume : null,
              member.marketCapSource,
            );
            return {
              symbol: member.symbol,
              name: member.name,
              sector: member.sector,
              marketCap: member.marketCap,
              marketCapSource: member.marketCapSource,
              marketCapSourceLabelKo: marketCapSourceLabelKo(member.marketCapSource),
              sharesOutstanding: member.sharesOutstanding,
              sharesClass: member.sharesClass,
              sharesPeriodEnd: member.sharesPeriodEnd,
              close: last?.close ?? null,
              lastDate: last?.date ?? member.priceLastDate,
              ret1d: ret(1),
              ret1w: ret(5),
              ret1m: ret(21),
              ret3m: ret(63),
              ret1y: ret(252),
              above50: above(50),
              above200: above(200),
              priceRows: member.priceRows,
              priceFirstDate: member.priceFirstDate,
              backfilled: member.priceBackfilledAt !== null,
              priceError: member.priceError,
              dollarVolume60,
              dollarVolume20,
              volumeDays60: dv60Values.length,
              turnover60Pct: dollarVolume60 !== null && member.marketCap !== null && member.marketCap > 0
                ? (dollarVolume60 / member.marketCap) * 100
                : null,
              grade: classified.grade,
              gradeLabelKo: classified.labelKo,
              gradeReasonKo: classified.reasonKo,
              isHigh52w: last !== null && year.length >= 200
                && last.close >= Math.max(...year.map((p) => p.close)),
              isLow52w: last !== null && year.length >= 200
                && last.close <= Math.min(...year.map((p) => p.close)),
            };
          })
          .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));

        const withRet1d = memberRows.filter((m) => m.ret1d !== null);
        const pctAbove = (key: "above50" | "above200"): number | null => {
          const known = memberRows.filter((m) => m[key] !== null);
          return known.length === 0
            ? null
            : (known.filter((m) => m[key]).length / known.length) * 100;
        };

        const horizons = HORIZONS.map((horizon) => {
          const key = horizon.key as HorizonKey;
          const sample = memberRows.filter((m) => m[key] !== null);
          const values = sample.map((m) => m[key] as number);
          const capped = sample.filter((m) => m.marketCap !== null && m.marketCap > 0);
          const capTotal = capped.reduce((a, m) => a + (m.marketCap ?? 0), 0);
          return {
            key: horizon.key,
            labelKo: horizon.labelKo,
            sample: sample.length,
            advancers: values.filter((v) => v > 0).length,
            decliners: values.filter((v) => v < 0).length,
            medianPct: median(values),
            equalWeightPct: mean(values),
            capWeightPct: capTotal > 0
              ? capped.reduce((a, m) => a + (m[key] as number) * ((m.marketCap ?? 0) / capTotal), 0)
              : null,
          };
        });

        const sectorMap = new Map<string, typeof memberRows>();
        for (const member of memberRows) {
          const sector = member.sector ?? "미분류";
          const list = sectorMap.get(sector) ?? [];
          list.push(member);
          sectorMap.set(sector, list);
        }
        const sectors = [...sectorMap.entries()]
          .map(([sector, list]) => ({
            sector,
            count: list.length,
            withPrices: list.filter((m) => m.ret1d !== null).length,
            advancers: list.filter((m) => (m.ret1d ?? 0) > 0).length,
            decliners: list.filter((m) => (m.ret1d ?? 0) < 0).length,
            medianRet1d: median(list.map((m) => m.ret1d).filter((v): v is number => v !== null)),
            medianRet1m: median(list.map((m) => m.ret1m).filter((v): v is number => v !== null)),
            marketCap: list.some((m) => m.marketCap !== null)
              ? list.reduce((a, m) => a + (m.marketCap ?? 0), 0)
              : null,
          }))
          .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));

        const backfilled = members.filter((m) => m.priceBackfilledAt !== null).length;
        const totalCap = memberRows.reduce((a, m) => a + (m.marketCap ?? 0), 0);
        const brief = (m: (typeof memberRows)[number]) => ({
          symbol: m.symbol, name: m.name, marketCap: m.marketCap,
          dollarVolume60: m.dollarVolume60, gradeLabelKo: m.gradeLabelKo,
        });
        const boundary = memberRows.flatMap((m) => {
          if (m.marketCap === null || m.dollarVolume60 === null) return [];
          const near: string[] = [];
          for (const tier of GRADE_THRESHOLDS) {
            if (tier.grade === "excluded") continue;
            const capRatio = m.marketCap / tier.minMarketCap;
            const dvRatio = m.dollarVolume60 / tier.minDollarVolume60;
            if (capRatio >= 0.8 && capRatio <= 1.2) {
              near.push(`${tier.labelKo} 시가총액 기준의 ${Math.round(capRatio * 100)}%`);
            }
            if (dvRatio >= 0.8 && dvRatio <= 1.2) {
              near.push(`${tier.labelKo} 거래대금 기준의 ${Math.round(dvRatio * 100)}%`);
            }
          }
          return near.length > 0 ? [{ ...brief(m), nearKo: near.join(" · ") }] : [];
        });
        const classification = {
          version: CLASSIFICATION_VERSION,
          asOfDate: latestDate,
          liquidityWindowDays: LIQUIDITY_WINDOW,
          thresholds: GRADE_THRESHOLDS.map((tier) => {
            const inGrade = memberRows.filter((m) => m.grade === tier.grade);
            return {
              grade: tier.grade,
              labelKo: tier.labelKo,
              minMarketCap: tier.minMarketCap,
              minDollarVolume60: tier.minDollarVolume60,
              managementKo: tier.managementKo,
              analysisKo: GRADE_ANALYSIS_POLICY[tier.grade].weightingKo,
              count: inGrade.length,
              capSharePct: totalCap > 0
                ? (inGrade.reduce((a, m) => a + (m.marketCap ?? 0), 0) / totalCap) * 100
                : null,
            };
          }),
          unclassifiedCount: memberRows.filter((m) => m.grade === "unclassified").length,
          marketCapDist: distribution(memberRows.map((m) => m.marketCap).filter((v): v is number => v !== null)),
          dollarVolume60Dist: distribution(memberRows.map((m) => m.dollarVolume60).filter((v): v is number => v !== null)),
          turnover60Dist: distribution(memberRows.map((m) => m.turnover60Pct).filter((v): v is number => v !== null)),
          smallestCap: [...memberRows]
            .filter((m) => m.marketCap !== null)
            .sort((a, b) => (a.marketCap ?? 0) - (b.marketCap ?? 0))
            .slice(0, 10).map(brief),
          lowestLiquidity: [...memberRows]
            .filter((m) => m.dollarVolume60 !== null)
            .sort((a, b) => (a.dollarVolume60 ?? 0) - (b.dollarVolume60 ?? 0))
            .slice(0, 10).map(brief),
          boundary: boundary
            .sort((a, b) => (a.marketCap ?? 0) - (b.marketCap ?? 0))
            .slice(0, 30),
          boundaryCount: boundary.length,
          // 등급별 분석: 방식은 GRADE_ANALYSIS_POLICY를 따른다. 표본이
          // 5개 미만이면 중앙값·가중 수익률을 만들지 않고 종목 수와
          // 상승/하락 개수만 사실로 표시한다. 시총가중은 핵심급만,
          // 동일가중은 핵심급·확장급만 계산한다.
          gradeAnalysis: (["core", "extended", "watch", "excluded", "unclassified"] as Grade[]).map((grade) => {
            const list = memberRows.filter((m) => m.grade === grade);
            const labelKo = grade === "unclassified"
              ? "미분류"
              : GRADE_THRESHOLDS.find((t) => t.grade === grade)?.labelKo ?? grade;
            const withRet = list.filter((m) => m.ret1d !== null);
            const enough = withRet.length >= 5;
            const med = (key: "ret1d" | "ret1m" | "ret1y"): number | null =>
              enough ? median(list.map((m) => m[key]).filter((v): v is number => v !== null)) : null;
            const pctAboveGrade = (key: "above50" | "above200"): number | null => {
              const known = list.filter((m) => m[key] !== null);
              return known.length >= 10
                ? (known.filter((m) => m[key]).length / known.length) * 100
                : null;
            };
            const ret1mValues = list.map((m) => m.ret1m).filter((v): v is number => v !== null);
            const capped = list.filter((m) => m.ret1m !== null && m.marketCap !== null && m.marketCap > 0);
            const capTotalGrade = capped.reduce((a, m) => a + (m.marketCap ?? 0), 0);
            return {
              grade,
              labelKo,
              count: list.length,
              sample1d: withRet.length,
              advancers: withRet.filter((m) => (m.ret1d ?? 0) > 0).length,
              decliners: withRet.filter((m) => (m.ret1d ?? 0) < 0).length,
              pctAbove50: pctAboveGrade("above50"),
              pctAbove200: pctAboveGrade("above200"),
              medianRet1d: med("ret1d"),
              medianRet1m: med("ret1m"),
              medianRet1y: med("ret1y"),
              equalRet1m: enough && (grade === "core" || grade === "extended")
                ? mean(ret1mValues)
                : null,
              capRet1m: grade === "core" && capTotalGrade > 0
                ? capped.reduce((a, m) => a + (m.ret1m as number) * ((m.marketCap ?? 0) / capTotalGrade), 0)
                : null,
              methodKo: GRADE_ANALYSIS_POLICY[grade].weightingKo,
              aggregateNoteKo: list.length === 0
                ? "현재 해당 종목 없음"
                : !enough
                  ? `표본 ${withRet.length}개로 집계 해석 보류 — 종목별 값만 표시`
                  : grade === "core"
                    ? "시총가중과 동일가중의 차이로 대형주 쏠림을 분리해 읽음"
                    : grade === "extended"
                      ? "표본이 작아 시총가중은 만들지 않고 동일가중·중앙값으로 읽음"
                      : "가중 평균 없이 종목 수·중앙값으로만 읽음",
            };
          }),
          rulesKo: [
            "등급은 소속과 분리합니다. 이 패널은 S&P 500 구성종목 부분집합이며, 같은 자로 전체 상장 보통주·ADR을 분류한 결과는 위 전체 상장종목 패널에 있습니다.",
            "두 기준을 모두 충족해야 해당 등급입니다. 시가총액이 커도 거래대금이 낮으면 낮은 등급으로 내려갑니다.",
            "유동성은 최근 60거래일 거래대금(종가×거래량)의 중앙값이며, 거래량이 있는 날이 40일 미만이면 확정 등급을 매기지 않습니다. 하루 급증으로는 등급이 오르지 않습니다. 다만 시가총액을 확인할 수 있고 당일 거래대금이 있으면 임시 등급으로 표시합니다(BF.B처럼 거래량 없는 종가 이력만 있는 종목).",
            "화면에 표시되는 등급은 조회 시점의 시가총액·거래대금으로 즉시 판정한 현재 등급입니다. 완충 규칙(승격은 기준의 110% 이상, 강등은 80% 미만이 2분기 연속)은 확장 유니버스 편입·제외와 수집 범위를 바꾸는 분기 재분류 결정에 적용하는 운영 기준으로 확정하며, 현재 핵심 유니버스 소속과 수집에는 영향을 주지 않습니다.",
            "전체종목 수집은 핵심급→확장급→관찰급→제외급 순으로 일봉·재무를 일괄 수집합니다. 제외급도 목록·시가총액·당일 거래대금은 항상 확보하고 일봉·재무는 최후순위로 수집합니다.",
            "등급별 재무 비율 집계는 해당 등급의 재무 보유율이 80% 이상일 때만 표시합니다. 그 아래에서는 보유 종목 수와 커버리지만 표시하고 평균을 만들지 않습니다.",
            "분석 방식도 등급별로 다릅니다. 핵심급은 시총가중·동일가중·중앙값을 병행하고, 확장급은 동일가중·중앙값 중심, 관찰급은 종목 수·중앙값만 쓰며, 제외급·미분류는 등급 집계에서 뺍니다. 표본 5개 미만 등급은 중앙값·가중 수익률을 만들지 않습니다.",
            "알림도 등급을 따릅니다. 가격 급변 기준은 기본값에 핵심급 1배·확장급 1.5배·관찰급 2배를 적용하고, 제외급·미분류는 관심 종목일 때만 알립니다. 실적 발표 알림은 핵심급과 관심 종목만 포함합니다.",
            "시가총액은 Nasdaq 스크리너 제공값이 원칙이라 복수 주식종류는 기업 시가총액이 중복될 수 있고, 거래대금은 저장된 Nasdaq 일봉 기준입니다. 스크리너가 시가총액을 제공하지 않는 종목(BF.B 등)은 SEC 공시 발행주식수×최신 가격으로 보완해 '발행주식수×가격 보완값'으로 구분 표시합니다. 주식수나 거래량을 끝내 확인할 수 없는 종목만 미분류로 남기며 추정으로 채우지 않습니다.",
          ],
        };
        return {
          members: memberRows.map(({ isHigh52w: _h, isLow52w: _l, ...rest }) => rest),
          coverage: {
            memberCount: members.length,
            withPrices: withRet1d.length,
            backfilled,
            remainingBackfill: members.length - backfilled,
            priceRows: members.reduce((a, m) => a + m.priceRows, 0),
            latestDate,
            listUpdatedAt: members.length > 0
              ? new Date(Math.max(...members.map((m) => m.lastSeenAt.getTime()))).toISOString()
              : null,
            failures: members.filter((m) => m.priceError !== null).length,
          },
          breadth: {
            advancers: withRet1d.filter((m) => (m.ret1d ?? 0) > 0).length,
            decliners: withRet1d.filter((m) => (m.ret1d ?? 0) < 0).length,
            unchanged: withRet1d.filter((m) => m.ret1d === 0).length,
            pctAbove50: pctAbove("above50"),
            pctAbove200: pctAbove("above200"),
            newHighs52w: memberRows.filter((m) => m.isHigh52w).length,
            newLows52w: memberRows.filter((m) => m.isLow52w).length,
          },
          horizons,
          sectors,
          classification,
          notes: [
            "상위 500종목은 현재 S&P 500 구성종목(약 503개 티커, 복수 주식종류 포함)으로 정의했습니다. 과거 구간 시장 폭은 현재 구성종목 기준이라 지수에서 제외된 기업이 빠져 생존편향이 있습니다.",
            "수익률은 Nasdaq 일봉 종가 기준 배당 제외 가격수익률입니다. 배당 조정가·총수익률은 제공처가 제공하지 않아 계산하지 않습니다.",
            "시가총액 가중 수익률은 종목별 시가총액을 가중치로 쓴 근사치입니다. GOOGL/GOOG처럼 복수 주식종류는 기업 시가총액이 중복 반영될 수 있어 공식 지수 수익률과 다릅니다.",
            "일봉은 Nasdaq 무료 제공 범위인 최근 약 10년까지 저장합니다. 신규 상장 종목은 상장 이후 구간만 있습니다. 복수 주식종류 티커(BF.B 등)는 Nasdaq 표기(BF/B 등)로도 조회합니다. 그래도 일봉이 없는 종목은 Muse finance 채널 종가로 보완해 출처를 구분해 저장합니다.",
            `발행주식수×가격으로 시가총액을 보완한 종목 ${memberRows.filter((m) => m.marketCapSource === "shares_x_price").length}개는 보완값을 가중치로 포함하고, 시가총액을 끝내 확인하지 못한 종목 ${memberRows.filter((m) => m.marketCap === null).length}개는 시가총액 가중 수익률에서 제외됩니다 (동일가중·중앙값에는 포함).`,
          ],
          sources: [
            { labelKo: "S&P 500 구성종목 목록 (Wikipedia 목록 미러 CSV)", url: UNIVERSE_LIST_URL },
            { labelKo: "구성종목 목록 원본 페이지 (Wikipedia)", url: UNIVERSE_LIST_PAGE },
            { labelKo: "Nasdaq 스크리너 (시가총액) · 일봉 OHLCV", url: UNIVERSE_SCREENER_URL },
          ],
        };
      },
    }),

    collectTop500: defineAction({
      description:
        "Collects the top-500 universe: refreshes the S&P 500 constituent list and Nasdaq screener market caps when empty or stale, then stores Nasdaq daily bars in a resumable chunk — backfill mode saves each symbol's full ~10y history (largest market cap first), recent mode upserts the last 45 days for the stalest symbols. Safe to call repeatedly until remainingBackfill is 0; failures are recorded per symbol and stored data is never deleted.",
      request: z.object({
        mode: z.enum(["backfill", "recent", "list"]).default("backfill"),
        maxSymbols: z.number().int().min(1).max(600).default(120),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        ok: z.boolean(),
        message: z.string(),
        members: z.number(),
        backfilled: z.number(),
        remainingBackfill: z.number(),
        processed: z.number(),
        succeeded: z.number(),
        savedRows: z.number(),
        failures: z.array(z.string()),
        duplicate: z.boolean().optional(),
      }),
      async handler(ctx: Ctx, args) {
      return withIdempotency(ctx, {
        action: "collectTop500", key: args.idempotencyKey,
        payload: { ...args, idempotencyKey: undefined },
        isSuccess: (r) => (r as { ok?: boolean }).ok !== false,
      }, async () => {
        const startedAt = new Date();
        try {
          const db = ctx.db<typeof schema>();
          const existingAgg = await db
            .select({
              n: sql<number>`count(*)`,
              fresh: sql<number>`sum(CASE WHEN ${schema.universeMembers.lastSeenAt} > ${Date.now() - 7 * 24 * 3600 * 1000} THEN 1 ELSE 0 END)`,
            })
            .from(schema.universeMembers)
            .where(eq(schema.universeMembers.active, true));
          const existingCount = Number(existingAgg[0]?.n ?? 0);
          const listStale = existingCount === 0
            || Number(existingAgg[0]?.fresh ?? 0) === 0;
          let listNote = "";
          if (args.mode === "list" || listStale) {
            try {
              const refreshed = await refreshUniverse(ctx);
              // P2-2b: new symbols get a security_id immediately;
              // a sync failure is reported, not hidden, and does not
              // undo the list refresh that already landed.
              const master = await syncSecurityMaster(ctx).catch((error: unknown) => {
                listNote += `보안 마스터 동기화 실패: ${error instanceof Error ? error.message : String(error)} `;
                return null;
              });
              if (master && master.issued > 0) {
                listNote += `보안 ID 신규 발급 ${master.issued}개. `;
              }
              // P2-2c: provisional-grade and composition history.
              await recordGradeUniverseHistory(ctx, { source: "list_refresh" })
                .catch(() => undefined);
              // Stage 4: cap/shares/index/classification history.
              await recordAttributeHistory(ctx, { source: "list_refresh" })
                .catch(() => undefined);
              listNote = `구성종목 ${refreshed.members}개 (신규 ${refreshed.added}, 제외 ${refreshed.deactivated}, 시가총액 ${refreshed.withMarketCap}개). ` + listNote;
            } catch (error) {
              // A list-refresh failure must not block daily-bar
              // collection for the already-stored constituents.
              if (args.mode === "list" || existingCount === 0) throw error;
              listNote = "구성종목 목록 갱신 실패로 기존 목록 유지. ";
            }
          }
          if (args.mode === "list") {
            const afterAgg = await db
              .select({
                n: sql<number>`count(*)`,
                backfilled: sql<number>`sum(CASE WHEN ${schema.universeMembers.priceBackfilledAt} IS NOT NULL THEN 1 ELSE 0 END)`,
              })
              .from(schema.universeMembers)
              .where(eq(schema.universeMembers.active, true));
            const afterCount = Number(afterAgg[0]?.n ?? 0);
            const backfilled = Number(afterAgg[0]?.backfilled ?? 0);
            await recordProviderOutcome(ctx, "nasdaq", {
              endpoint: UNIVERSE_LIST_URL,
              httpStatus: 200,
              itemCount: afterCount,
              error: null,
              startedAt,
            });
            return {
              ok: true,
              message: `${listNote}목록만 갱신했습니다.`,
              members: afterCount,
              backfilled,
              remainingBackfill: afterCount - backfilled,
              processed: 0,
              succeeded: 0,
              savedRows: 0,
              failures: [],
            };
          }
          const result = await collectUniversePrices(ctx, args.mode, args.maxSymbols);
          await recordProviderOutcome(ctx, "nasdaq", {
            endpoint: "https://api.nasdaq.com/api/quote/{symbol}/historical",
            httpStatus: 200,
            itemCount: result.savedRows,
            error: result.processed > 0 && result.succeeded === 0
              ? `상위 500종목 ${args.mode} 수집 전부 실패`
              : null,
            startedAt,
          });
          return {
            ok: result.processed === 0 || result.succeeded > 0,
            message: `${listNote}${args.mode === "backfill" ? "10년 일봉 소급" : "최근 45일 일봉"} 수집: ${result.succeeded}/${result.processed}종목, ${result.savedRows.toLocaleString("ko-KR")}행 저장. 소급 완료 ${result.backfilled}/${result.members}종목, 남은 종목 ${result.remainingBackfill}개.`,
            members: result.members,
            backfilled: result.backfilled,
            remainingBackfill: result.remainingBackfill,
            processed: result.processed,
            succeeded: result.succeeded,
            savedRows: result.savedRows,
            failures: result.failures,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await recordProviderOutcome(ctx, "nasdaq", {
            endpoint: UNIVERSE_LIST_URL,
            httpStatus: null,
            itemCount: null,
            error: message,
            startedAt,
          }).catch(() => undefined);
          const db = ctx.db<typeof schema>();
          const afterAgg = await db
            .select({
              n: sql<number>`count(*)`,
              backfilled: sql<number>`sum(CASE WHEN ${schema.universeMembers.priceBackfilledAt} IS NOT NULL THEN 1 ELSE 0 END)`,
            })
            .from(schema.universeMembers)
            .where(eq(schema.universeMembers.active, true))
            .catch(() => []);
          const afterCount = Number(afterAgg[0]?.n ?? 0);
          const backfilled = Number(afterAgg[0]?.backfilled ?? 0);
          return {
            ok: false,
            message: `상위 500종목 수집 실패: ${message.slice(0, 200)} 기존 저장 데이터는 유지됩니다.`,
            members: afterCount,
            backfilled,
            remainingBackfill: afterCount - backfilled,
            processed: 0,
            succeeded: 0,
            savedRows: 0,
            failures: [message.slice(0, 240)],
          };
        }
      });
    },
    }),
    getFullUniverse: defineAction({
      description:
        "Full listed universe (every Nasdaq-screener security, ~7,400 incl. preferred/warrants/units/funds; common equity + ADR ~5,600 graded): inventory counts by security type, market-cap + liquidity classification v1 over ALL listed equity (confirmed grade from stored 60-trading-day median dollar volume where bars exist, provisional grade from the screener snapshot's single-day dollar volume elsewhere, always distinguished; market cap is the Nasdaq vendor figure or, where the screener publishes none — SPACs, closed-end funds, dual classes — a derived SEC shares-outstanding x price cap labeled shares_x_price with concept/class/period provenance, and securities whose share count cannot be confirmed stay unclassified with the reason counted), grade counts/cap share/price-backfill and SEC-financial coverage per grade, Nasdaq-sector and exchange breakdowns, and a filtered/sorted page of securities with cap and cap source, shares outstanding, last sale, day change/volume, grades, backfill and financial state. Reads stored rows only; empty until collectFullUniverse list runs. P1-3: summary aggregates, filtering, sorting and pagination run in SQL instead of loading every member row.",
      request: z.object({
        query: z.string().trim().max(80).default(""),
        grade: z.enum(["all", "core", "extended", "watch", "excluded", "unclassified"]).default("all"),
        securityType: z.enum(["equity", "all", "common", "adr", "preferred", "warrant", "unit", "right", "note", "fund"]).default("equity"),
        sector: z.string().trim().max(80).default("all"),
        sort: z.enum(["marketCap", "dollarVolume", "dayChangePct", "lastSale"]).default("marketCap"),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).max(10000).default(0),
      }),
      response: z.object({
        summary: z.object({
          listed: z.number(),
          equity: z.number(),
          sp500: z.number(),
          withMarketCap: z.number(),
          withDerivedMarketCap: z.number(),
          missingMarketCap: z.number(),
          withCik: z.number(),
          listUpdatedAt: z.string().nullable(),
          priceBackfilled: z.number(),
          priceRemaining: z.number(),
          priceRows: z.number(),
          withFinancials: z.number(),
          financialTarget: z.number(),
          confirmedGrades: z.number(),
          dayChangeOk: z.number(),
          dayChangeQuarantined: z.number(),
          dayChangeCaution: z.number(),
        }),
        byType: z.array(z.object({
          type: z.string(), labelKo: z.string(), count: z.number(),
        })),
        grades: z.array(z.object({
          grade: z.string(), labelKo: z.string(),
          minMarketCap: z.number(), minDollarVolume60: z.number(),
          managementKo: z.string(), analysisKo: z.string(),
          count: z.number(), confirmed: z.number(), provisional: z.number(),
          capSharePct: z.number().nullable(),
          backfilled: z.number(), withFinancials: z.number(),
        })),
        unclassified: z.object({
          count: z.number(), confirmed: z.number(), provisional: z.number(),
          backfilled: z.number(), withFinancials: z.number(),
          missingMarketCap: z.number(), missingVolume: z.number(),
          sharesUnconfirmed: z.number(), sharesNotTried: z.number(),
        }),
        sectors: z.array(z.object({
          sector: z.string(), count: z.number(), marketCap: z.number().nullable(),
        })),
        exchanges: z.array(z.object({ exchange: z.string(), count: z.number() })),
        members: z.array(z.object({
          symbol: z.string(), name: z.string(),
          securityType: z.string().nullable(), securityTypeLabelKo: z.string(),
          exchange: z.string().nullable(), nasdaqSector: z.string().nullable(),
          industry: z.string().nullable(), country: z.string().nullable(),
          marketCap: z.number().nullable(), lastSale: z.number().nullable(),
          marketCapSource: z.string().nullable(),
          marketCapSourceLabelKo: z.string().nullable(),
          sharesOutstanding: z.number().nullable(),
          sharesClass: z.string().nullable(),
          sharesConcept: z.string().nullable(),
          sharesPeriodEnd: z.string().nullable(),
          sharesError: z.string().nullable(),
          dayChangePct: z.number().nullable(), dayVolume: z.number().nullable(),
          dayChangeGate: gateSchema,
          priceBasisAt: z.string().nullable(),
          dayDollarVolume: z.number().nullable(),
          grade: z.string().nullable(), gradeLabelKo: z.string(),
          gradeConfirmed: z.boolean(), dollarVolume60: z.number().nullable(),
          inSp500: z.boolean(), backfilled: z.boolean(),
          priceRows: z.number(), priceLastDate: z.string().nullable(),
          priceError: z.string().nullable(),
          financialFactCount: z.number(), cik: z.string().nullable(),
        })),
        totalFiltered: z.number(),
        notes: z.array(z.string()),
        sources: z.array(z.object({ labelKo: z.string(), url: z.string() })),
      }),
      async handler(ctx, args) {
        // P1-3: summary aggregates, filtering, sorting and the page
        // itself run in SQL. The previous version loaded every member
        // row (~7,400) into memory on each call to compute the same
        // summary and slice one 50-row page out of it.
        const db = ctx.db<typeof schema>();
        const gateNow = new Date();
        const staleBefore = gateNow.getTime() - 5 * 86400000;
        const EQUITY = sql`listed = 1 AND (security_type IN ('common', 'adr') OR security_type IS NULL)`;
        const EFF_GRADE = sql`coalesce(grade, provisional_grade, 'unclassified')`;
        // Day-change gate (plausibility.ts dayChangeGate) in SQL:
        // stale basis (missing or >5d) + |change| >= 50 quarantined,
        // stale + >= 20 caution, fresh + > 200 caution.
        const STALE = sql`(screener_at IS NULL OR screener_at < ${staleBefore})`;
        const QUARANTINED = sql`(day_change_pct IS NOT NULL AND ${STALE} AND abs(day_change_pct) >= 50)`;
        const CAUTION = sql`(day_change_pct IS NOT NULL AND NOT ${QUARANTINED} AND ((${STALE} AND abs(day_change_pct) >= 20) OR (NOT ${STALE} AND abs(day_change_pct) > 200)))`;

        const q = args.query.trim().toLowerCase();
        const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
        const conditions = [sql`listed = 1`];
        if (args.securityType === "equity") {
          conditions.push(sql`(security_type IN ('common', 'adr') OR security_type IS NULL)`);
        } else if (args.securityType !== "all") {
          conditions.push(sql`security_type = ${args.securityType}`);
        }
        if (args.grade !== "all") conditions.push(sql`${EFF_GRADE} = ${args.grade}`);
        if (args.sector !== "all") {
          conditions.push(sql`coalesce(nasdaq_sector, '미분류') = ${args.sector}`);
        }
        if (q) {
          conditions.push(sql`(lower(symbol) LIKE ${like} ESCAPE '\\' OR lower(name) LIKE ${like} ESCAPE '\\')`);
        }
        const where = sql.join(conditions, sql` AND `);
        // Sort keys mirror the former in-memory comparator, including
        // nulls last and quarantined day-changes sinking out of the
        // day-change ranking.
        const sortExpr = args.sort === "dollarVolume"
          ? sql`coalesce(dollar_volume_60, last_sale * day_volume)`
          : args.sort === "dayChangePct"
            ? sql`day_change_pct`
            : args.sort === "lastSale"
              ? sql`last_sale`
              : sql`market_cap`;
        const orderBy = args.sort === "dayChangePct"
          ? sql`CASE WHEN ${QUARANTINED} THEN 1 ELSE 0 END, ${sortExpr} IS NULL, ${sortExpr} DESC, symbol`
          : sql`${sortExpr} IS NULL, ${sortExpr} DESC, symbol`;

        interface SummaryRow {
          listed: number; equity: number; sp500: number;
          withMarketCap: number; withDerivedMarketCap: number;
          missingMarketCap: number; withCik: number;
          listUpdatedAt: number | null; priceBackfilled: number;
          priceRows: number; withFinancials: number;
          confirmedGrades: number; totalCap: number;
          dayChangeOk: number; dayChangeQuarantined: number;
          dayChangeCaution: number;
        }
        interface GradeRow {
          grade: string; count: number; confirmed: number;
          backfilled: number; withFinancials: number; cap: number;
        }
        interface MemberRow {
          symbol: string; name: string; cik: string | null;
          marketCap: number | null; marketCapSource: string | null;
          inSp500: number; securityType: string | null;
          exchange: string | null; nasdaqSector: string | null;
          industry: string | null; country: string | null;
          lastSale: number | null; dayVolume: number | null;
          dayChangePct: number | null; screenerAt: number | null;
          provisionalGrade: string | null; grade: string | null;
          dollarVolume60: number | null; priceRows: number;
          priceLastDate: string | null; priceBackfilledAt: number | null;
          priceError: string | null; financialFactCount: number;
          sharesOutstanding: number | null; sharesClass: string | null;
          sharesConcept: string | null; sharesPeriodEnd: string | null;
          sharesError: string | null;
        }
        const [summaryRows, byTypeRows, gradeRows, unclassifiedRows, sectorRows, exchangeRows, countRows, pageRows] =
          await Promise.all([
            db.all<SummaryRow>(sql`
              SELECT
                (SELECT count(*) FROM universe_members WHERE listed = 1) AS listed,
                count(*) AS equity,
                (SELECT count(*) FROM universe_members WHERE listed = 1 AND in_sp500 = 1) AS sp500,
                sum(CASE WHEN market_cap IS NOT NULL THEN 1 ELSE 0 END) AS withMarketCap,
                sum(CASE WHEN market_cap_source = 'shares_x_price' THEN 1 ELSE 0 END) AS withDerivedMarketCap,
                sum(CASE WHEN market_cap IS NULL THEN 1 ELSE 0 END) AS missingMarketCap,
                sum(CASE WHEN cik IS NOT NULL THEN 1 ELSE 0 END) AS withCik,
                (SELECT max(screener_at) FROM universe_members WHERE listed = 1) AS listUpdatedAt,
                sum(CASE WHEN price_backfilled_at IS NOT NULL THEN 1 ELSE 0 END) AS priceBackfilled,
                coalesce(sum(price_rows), 0) AS priceRows,
                sum(CASE WHEN financial_fact_count > 0 THEN 1 ELSE 0 END) AS withFinancials,
                sum(CASE WHEN grade IS NOT NULL THEN 1 ELSE 0 END) AS confirmedGrades,
                coalesce(sum(coalesce(market_cap, 0)), 0) AS totalCap,
                sum(CASE WHEN day_change_pct IS NOT NULL AND NOT ${QUARANTINED} AND NOT ${CAUTION} THEN 1 ELSE 0 END) AS dayChangeOk,
                sum(CASE WHEN ${QUARANTINED} THEN 1 ELSE 0 END) AS dayChangeQuarantined,
                sum(CASE WHEN ${CAUTION} THEN 1 ELSE 0 END) AS dayChangeCaution
              FROM universe_members WHERE ${EQUITY}`),
            db.all<{ type: string; count: number }>(sql`
              SELECT coalesce(security_type, 'common') AS type, count(*) AS count
              FROM universe_members WHERE listed = 1
              GROUP BY coalesce(security_type, 'common') ORDER BY count DESC`),
            db.all<GradeRow>(sql`
              SELECT ${EFF_GRADE} AS grade, count(*) AS count,
                sum(CASE WHEN grade IS NOT NULL THEN 1 ELSE 0 END) AS confirmed,
                sum(CASE WHEN price_backfilled_at IS NOT NULL THEN 1 ELSE 0 END) AS backfilled,
                sum(CASE WHEN financial_fact_count > 0 THEN 1 ELSE 0 END) AS withFinancials,
                coalesce(sum(coalesce(market_cap, 0)), 0) AS cap
              FROM universe_members WHERE ${EQUITY}
              GROUP BY ${EFF_GRADE}`),
            db.all<{
              missingMarketCap: number; missingVolume: number;
              sharesUnconfirmed: number; sharesNotTried: number;
            }>(sql`
              SELECT
                sum(CASE WHEN market_cap IS NULL THEN 1 ELSE 0 END) AS missingMarketCap,
                sum(CASE WHEN market_cap IS NOT NULL THEN 1 ELSE 0 END) AS missingVolume,
                sum(CASE WHEN market_cap IS NULL AND shares_fetched_at IS NOT NULL THEN 1 ELSE 0 END) AS sharesUnconfirmed,
                sum(CASE WHEN market_cap IS NULL AND shares_fetched_at IS NULL THEN 1 ELSE 0 END) AS sharesNotTried
              FROM universe_members
              WHERE ${EQUITY} AND ${EFF_GRADE} = 'unclassified'`),
            db.all<{ sector: string; count: number; marketCap: number | null }>(sql`
              SELECT coalesce(nasdaq_sector, '미분류') AS sector, count(*) AS count,
                CASE WHEN sum(CASE WHEN market_cap IS NOT NULL THEN 1 ELSE 0 END) > 0
                  THEN sum(coalesce(market_cap, 0)) ELSE NULL END AS marketCap
              FROM universe_members WHERE ${EQUITY}
              GROUP BY coalesce(nasdaq_sector, '미분류')
              ORDER BY marketCap IS NULL, marketCap DESC`),
            db.all<{ exchange: string; count: number }>(sql`
              SELECT coalesce(exchange, '미확인') AS exchange, count(*) AS count
              FROM universe_members WHERE ${EQUITY}
              GROUP BY coalesce(exchange, '미확인') ORDER BY count DESC`),
            db.all<{ n: number }>(sql`
              SELECT count(*) AS n FROM universe_members WHERE ${where}`),
            db.all<MemberRow>(sql`
              SELECT symbol, name, cik, market_cap AS marketCap,
                market_cap_source AS marketCapSource, in_sp500 AS inSp500,
                security_type AS securityType, exchange,
                nasdaq_sector AS nasdaqSector, industry, country,
                last_sale AS lastSale, day_volume AS dayVolume,
                day_change_pct AS dayChangePct, screener_at AS screenerAt,
                provisional_grade AS provisionalGrade, grade,
                dollar_volume_60 AS dollarVolume60, price_rows AS priceRows,
                price_last_date AS priceLastDate,
                price_backfilled_at AS priceBackfilledAt,
                price_error AS priceError,
                financial_fact_count AS financialFactCount,
                shares_outstanding AS sharesOutstanding,
                shares_class AS sharesClass, shares_concept AS sharesConcept,
                shares_period_end AS sharesPeriodEnd,
                shares_error AS sharesError
              FROM universe_members WHERE ${where}
              ORDER BY ${orderBy}
              LIMIT ${args.limit} OFFSET ${args.offset}`),
          ]);
        const summary = summaryRows[0];
        const gradeByKey = new Map(gradeRows.map((r) => [r.grade, r]));
        const gradeRow = (grade: Grade) => {
          const r = gradeByKey.get(grade);
          const count = r?.count ?? 0;
          const confirmed = r?.confirmed ?? 0;
          return {
            count,
            confirmed,
            provisional: count - confirmed,
            backfilled: r?.backfilled ?? 0,
            withFinancials: r?.withFinancials ?? 0,
            capSharePct: summary && summary.totalCap > 0
              ? ((r?.cap ?? 0) / summary.totalCap) * 100
              : null,
          };
        };
        const unclassifiedAgg = unclassifiedRows[0];
        return {
          summary: {
            listed: summary?.listed ?? 0,
            equity: summary?.equity ?? 0,
            sp500: summary?.sp500 ?? 0,
            withMarketCap: summary?.withMarketCap ?? 0,
            withDerivedMarketCap: summary?.withDerivedMarketCap ?? 0,
            missingMarketCap: summary?.missingMarketCap ?? 0,
            withCik: summary?.withCik ?? 0,
            listUpdatedAt: summary?.listUpdatedAt
              ? new Date(summary.listUpdatedAt).toISOString() : null,
            priceBackfilled: summary?.priceBackfilled ?? 0,
            priceRemaining: (summary?.equity ?? 0) - (summary?.priceBackfilled ?? 0),
            priceRows: summary?.priceRows ?? 0,
            withFinancials: summary?.withFinancials ?? 0,
            financialTarget: summary?.withCik ?? 0,
            confirmedGrades: summary?.confirmedGrades ?? 0,
            // 정상 counts only names that actually have a day-change
            // value; a missing value is neither 정상 nor flagged.
            dayChangeOk: summary?.dayChangeOk ?? 0,
            dayChangeQuarantined: summary?.dayChangeQuarantined ?? 0,
            dayChangeCaution: summary?.dayChangeCaution ?? 0,
          },
          byType: byTypeRows.map((t) => ({
            type: t.type,
            labelKo: SECURITY_TYPE_LABEL_KO[t.type as SecurityType] ?? t.type,
            count: t.count,
          })),
          grades: GRADE_THRESHOLDS.map((tier) => ({
            grade: tier.grade,
            labelKo: tier.labelKo,
            minMarketCap: tier.minMarketCap,
            minDollarVolume60: tier.minDollarVolume60,
            managementKo: tier.managementKo,
            analysisKo: GRADE_ANALYSIS_POLICY[tier.grade].weightingKo,
            ...gradeRow(tier.grade),
          })),
          unclassified: (() => {
            const row = gradeRow("unclassified");
            return {
              count: row.count, confirmed: row.confirmed, provisional: row.provisional,
              backfilled: row.backfilled, withFinancials: row.withFinancials,
              // Why each unclassified security is still unclassified:
              // no cap at all, cap known but no usable volume, share
              // count tried and unconfirmed, or not tried yet.
              missingMarketCap: unclassifiedAgg?.missingMarketCap ?? 0,
              missingVolume: unclassifiedAgg?.missingVolume ?? 0,
              sharesUnconfirmed: unclassifiedAgg?.sharesUnconfirmed ?? 0,
              sharesNotTried: unclassifiedAgg?.sharesNotTried ?? 0,
            };
          })(),
          sectors: sectorRows,
          exchanges: exchangeRows,
          members: pageRows.map((m) => {
            const grade = ((m.grade ?? m.provisionalGrade ?? "unclassified") as Grade);
            return {
              symbol: m.symbol,
              name: m.name,
              securityType: m.securityType,
              securityTypeLabelKo:
                SECURITY_TYPE_LABEL_KO[(m.securityType ?? "common") as SecurityType] ?? "보통주",
              exchange: m.exchange,
              nasdaqSector: m.nasdaqSector,
              industry: m.industry,
              country: m.country,
              marketCap: m.marketCap,
              lastSale: m.lastSale,
              marketCapSource: m.marketCapSource,
              marketCapSourceLabelKo: marketCapSourceLabelKo(m.marketCapSource),
              sharesOutstanding: m.sharesOutstanding,
              sharesClass: m.sharesClass,
              sharesConcept: m.sharesConcept,
              sharesPeriodEnd: m.sharesPeriodEnd,
              sharesError: m.sharesError,
              dayChangePct: m.dayChangePct,
              dayChangeGate: dayChangeGate(
                m.dayChangePct,
                m.screenerAt !== null ? new Date(m.screenerAt) : null,
                gateNow,
              ),
              priceBasisAt: m.screenerAt !== null
                ? new Date(m.screenerAt).toISOString() : null,
              dayVolume: m.dayVolume,
              dayDollarVolume: m.lastSale !== null && m.dayVolume !== null
                ? m.lastSale * m.dayVolume : null,
              grade: isEquityType(m.securityType) ? grade : null,
              gradeLabelKo: isEquityType(m.securityType)
                ? `${GRADE_LABEL_KO[grade]}${m.grade === null ? " (임시)" : ""}`
                : "등급 대상 아님",
              gradeConfirmed: m.grade !== null,
              dollarVolume60: m.dollarVolume60,
              inSp500: m.inSp500 === 1,
              backfilled: m.priceBackfilledAt !== null,
              priceRows: m.priceRows,
              priceLastDate: m.priceLastDate,
              priceError: m.priceError,
              financialFactCount: m.financialFactCount,
              cik: m.cik,
            };
          }),
          totalFiltered: countRows[0]?.n ?? 0,
          notes: [
            "전체종목은 Nasdaq 스크리너에 상장된 모든 증권입니다. 등급 분류는 보통주·ADR에만 적용합니다. 우선주·워런트·유닛·권리증서·채권성 증권·펀드는 발행기업 시가총액이 증권마다 반복돼 등급을 매기면 기업을 중복 계산하므로 목록과 개수만 확보하고 등급 대상에서 제외합니다. 증권 종류는 Nasdaq가 공표한 증권명·티커 표기로 판정한 라벨입니다.",
            "확정 등급은 저장된 일봉의 최근 60거래일 거래대금(종가×거래량) 중앙값으로 판정합니다. 아직 일봉이 없는 종목은 스크리너 스냅샷의 당일 거래대금으로 임시 등급을 매겨 수집 우선순위와 초기 분류에 쓰고, 화면에 (임시)로 구분합니다. 일봉이 수집되면 확정 등급으로 교체됩니다.",
            "수집 우선순위는 핵심급→확장급→관찰급→제외급→미분류, 등급 안에서는 시가총액 큰 순입니다. 일봉은 Nasdaq 무료 범위인 최근 약 10년, 재무는 SEC Company Facts XBRL(최근 약 15년)이며 CIK가 확인된 기업만 대상입니다. 외국기업 ADR 등 XBRL 사실이 없는 기업은 재무가 비어 있을 수 있고, 추정으로 채우지 않습니다.",
            "시가총액은 Nasdaq 스크리너 제공값이 원칙이라 복수 주식종류는 기업 시가총액이 중복될 수 있습니다. 스크리너가 시가총액을 제공하지 않는 종목(SPAC Class A·폐쇄형펀드·복수 주식종류 등)은 SEC 공시 발행주식수×최신 가격으로 보완해 '발행주식수×가격 보완값'으로 구분 표시합니다. 주식수는 저장된 SEC 재무, SEC companyconcept(us-gaap·dei·cef 주식수 개념), 최신 정기공시 표지의 종류별 dei 주식수 순으로 확인하며, 상장 종류(Class A 등)에 맞는 주식수를 쓰고 종류를 맞출 수 없으면 전체 종류 합계로 표시합니다. 기준일이 약 18개월보다 오래된 주식수는 쓰지 않고, 끝내 확인하지 못한 종목은 사유와 함께 미분류로 남깁니다.",
            "현재 상장 기준 목록이라 상장폐지 기업이 빠져 과거 구간 분석에는 생존편향이 있습니다. 배당 조정가·총수익률·실적 추정치·옵션 변동성은 확보 가능한 무료 출처가 없어 수집하지 않습니다.",
            "당일 등락률 비현실성 게이트: 가격 기준 시각이 없거나 5일보다 오래됐는데 절대 등락률이 50% 이상이면 격리해 등락률 순위에서 제외하고(값과 사유는 표시), 20% 이상이면 주의로 표시합니다. 기준이 신선해도 200% 초과 등락은 주식분할 미조정 가능성을 주의로 표시합니다.",
          ],
          sources: [
            { labelKo: "Nasdaq 스크리너 전체종목 (시가총액·당일 거래대금·섹터)", url: UNIVERSE_SCREENER_URL },
            { labelKo: "SEC company_tickers_exchange (CIK·거래소)", url: SEC_TICKERS_EXCHANGE_URL },
            { labelKo: "SEC XBRL companyconcept (발행주식수 보완)", url: "https://data.sec.gov/api/xbrl/companyconcept/CIK0000320193/us-gaap/CommonStockSharesOutstanding.json" },
            { labelKo: "S&P 500 구성종목 목록 (Wikipedia 목록 미러 CSV)", url: UNIVERSE_LIST_URL },
          ],
        };
      },
    }),

    collectFullUniverse: defineAction({
      description:
        "Collects the full listed universe in resumable chunks: mode=list refreshes every Nasdaq-screener security with market cap, day dollar volume, sector/industry, SEC CIK/exchange, S&P 500 subset flag and provisional grade; mode=shares fills market caps the screener does not publish from SEC shares outstanding (stored Company Facts, companyconcept us-gaap/dei/cef share concepts, then the latest filing cover's per-class dei shares) times latest price, labeled shares_x_price, most-liquid missing-cap securities first, and re-verifies derived caps whose share count is over 45 days old; mode=prices backfills ~10y Nasdaq daily bars grade-first (core, extended, watch, excluded) and confirms grades from stored 60d median dollar volume; mode=financials collects SEC Company Facts XBRL grade-first for CIK-known equity; mode=all runs list, a shares chunk, then repeated price chunks within maxSeconds, then a financial batch if time remains. Safe to call repeatedly; failures recorded per symbol, stored data never deleted.",
      request: z.object({
        mode: z.enum(["list", "shares", "prices", "financials", "all"]).default("all"),
        maxSymbols: z.number().int().min(1).max(400).default(120),
        maxSeconds: z.number().int().min(30).max(540).default(420),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        ok: z.boolean(),
        message: z.string(),
        listed: z.number(),
        equity: z.number(),
        priceBackfilled: z.number(),
        priceRemaining: z.number(),
        processed: z.number(),
        succeeded: z.number(),
        savedRows: z.number(),
        financialAttempted: z.number(),
        financialFacts: z.number(),
        sharesAttempted: z.number(),
        sharesFilled: z.number(),
        missingMarketCap: z.number(),
        unclassified: z.number(),
        failures: z.array(z.string()),
        duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
      return withIdempotency(ctx, {
        action: "collectFullUniverse", key: args.idempotencyKey,
        payload: { ...args, idempotencyKey: undefined },
        isSuccess: (r) => (r as { ok?: boolean }).ok !== false,
      }, async () => {
        // Normalization window: full-universe collection (list, shares,
        // prices, financials) pauses cleanly until the chunk migration
        // completes; ok=true so no failure counter moves.
        if (await isNormalizationActive(ctx)) {
          const counts = await fullUniverseCounts(ctx).catch(() => null);
          return {
            ok: true,
            message: NORMALIZATION_PAUSE_MESSAGE,
            listed: counts?.listed ?? 0,
            equity: counts?.equity ?? 0,
            priceBackfilled: counts?.backfilled ?? 0,
            priceRemaining: Math.max(
              0,
              (counts?.equity ?? 0) - (counts?.backfilled ?? 0),
            ),
            processed: 0,
            succeeded: 0,
            savedRows: 0,
            financialAttempted: 0,
            financialFacts: 0,
            sharesAttempted: 0,
            sharesFilled: 0,
            missingMarketCap: counts?.missingMarketCap ?? 0,
            unclassified: counts?.unclassified ?? 0,
            failures: [],
          };
        }
        const startedAt = new Date();
        const startedMs = Date.now();
        const notes: string[] = [];
        const failures: string[] = [];
        let processed = 0;
        let succeeded = 0;
        let savedRows = 0;
        let financialAttempted = 0;
        let financialFacts = 0;
        let sharesAttempted = 0;
        let sharesFilled = 0;
        let completionRows = 0;
        let listError: string | null = null;
        // Nasdaq tarpit backoff (operations verification bundle):
        // when Nasdaq just timed out and stored bars are still fresh
        // (success within 48h, incl. Yahoo gap-fill), the 30-minute
        // full-universe run must not re-hammer the screener/bars and
        // re-record the failure every cycle (261 failures/7d kept
        // the banner lit while data was fresh). Skip Nasdaq phases
        // for 6h (half-open probe after that); SEC shares/financials
        // still run. Explicit list/prices modes always attempt.
        const nasdaqStatus = args.mode === "all"
          ? (await ctx.db<typeof schema>().select()
              .from(schema.providerStatus)
              .where(eq(schema.providerStatus.provider, "nasdaq"))
              .limit(1).catch(() => []))[0]
          : undefined;
        const nasdaqBackoff = Boolean(nasdaqStatus?.lastError?.includes("시간 초과")
          && nasdaqStatus.lastAttemptAt
          && Date.now() - nasdaqStatus.lastAttemptAt.getTime() < 6 * 3600_000
          && nasdaqStatus.lastSuccessAt
          && Date.now() - nasdaqStatus.lastSuccessAt.getTime() < 48 * 3600_000);
        if (nasdaqBackoff) {
          notes.push("Nasdaq 무응답 백오프 중이라 목록·일봉 단계는 건너뜀 (6시간 후 half-open 재시도, 저장본·대체 출처로 신선도 유지)");
        }
        try {
          if ((args.mode === "list" || args.mode === "all") && !nasdaqBackoff) {
            // Combined hourly runs refresh the screener inventory only
            // when it is stale (>20h, same gate as the post-close
            // Nasdaq run): re-downloading all ~7,400 rows every hour
            // added load for no benefit, and when Nasdaq tarpitted
            // (2026-12-17/18) the list timeout aborted the whole run
            // before any daily bars were collected. A list failure in
            // a combined run now keeps the stored inventory and the
            // shares/prices/financials phases still run; an explicit
            // mode=list call still reports the failure as its result.
            let listDue = args.mode === "list";
            if (!listDue) {
              const db0 = ctx.db<typeof schema>();
              const agg = await db0
                .select({
                  n: sql<number>`count(*)`,
                  fresh: sql<number>`sum(CASE WHEN ${schema.universeMembers.screenerAt} IS NOT NULL
                    AND ${schema.universeMembers.screenerAt} > ${Date.now() - 20 * 3600 * 1000} THEN 1 ELSE 0 END)`,
                })
                .from(schema.universeMembers)
                .where(sql`${schema.universeMembers.listed} = 1
                  AND ${schema.universeMembers.securityType} IN ('common', 'adr')`)
                .catch(() => []);
              listDue = Number(agg[0]?.n ?? 0) === 0
                || Number(agg[0]?.fresh ?? 0) === 0;
            }
            if (listDue) {
              try {
                const email = await deps.readContactEmail(ctx).catch(() => undefined);
                const refreshed = await refreshFullUniverse(ctx, email);
                notes.push(
                  `전체종목 ${refreshed.listed.toLocaleString("ko-KR")}개 증권 확보 (보통주·ADR ${refreshed.equity.toLocaleString("ko-KR")}개, S&P 500 ${refreshed.sp500}개, 신규 ${refreshed.added}개, 상장폐지 표시 ${refreshed.delisted}개, 시가총액 ${refreshed.withMarketCap.toLocaleString("ko-KR")}개, CIK ${refreshed.withCik.toLocaleString("ko-KR")}개)`,
                );
                // P2-2b: issue security_ids for new symbols and refresh
                // status/ticker intervals right after the list lands.
                const master = await syncSecurityMaster(ctx).catch((error: unknown) => {
                  failures.push(`보안 마스터 동기화 실패 (목록은 저장됨): ${error instanceof Error ? error.message : String(error)}`.slice(0, 240));
                  return null;
                });
                if (master && master.issued > 0) {
                  notes.push(`보안 ID 신규 발급 ${master.issued.toLocaleString("ko-KR")}개 (전체 ${master.securitiesTotal.toLocaleString("ko-KR")}개)`);
                }
                // P2-2c: provisional-grade and composition history
                // (confirmed grades are recorded by recomputeGrades).
                const history = await recordGradeUniverseHistory(ctx, { source: "list_refresh" })
                  .catch(() => null);
                if (history && (history.gradeChanges > 0 || history.addedEvents > 0 || history.removedEvents > 0)) {
                  notes.push(`등급·구성 이력 기록: 등급 변경 ${history.gradeChanges}건, 편입 ${history.addedEvents}건, 제외 ${history.removedEvents}건`);
                }
                // Stage 4: shares intervals, market-cap observations,
                // S&P 500 membership and classification intervals.
                const attributes = await recordAttributeHistory(ctx, { source: "list_refresh" })
                  .catch(() => null);
                if (attributes && (attributes.baseline
                  || attributes.indexIntervalsOpened > 0
                  || attributes.indexIntervalsClosed > 0
                  || attributes.classificationIntervalsOpened > 0)) {
                  notes.push(`속성 이력 기록${attributes.baseline ? " (기준선)" : ""}: 시가총액 관측 ${attributes.marketCapObservationsWritten.toLocaleString("ko-KR")}건, 지수 편입 ${attributes.indexIntervalsOpened}건·제외 ${attributes.indexIntervalsClosed}건, 분류 구간 ${attributes.classificationIntervalsOpened}건`);
                }
                // Confirm grades for equity that already has bars (the S&P
                // subset on first run) so confirmed counts are real at once.
                const recomputed = await recomputeGrades(ctx).catch(() => null);
                if (recomputed && recomputed.updated > 0) {
                  notes.push(`저장 일봉으로 확정 등급 ${recomputed.updated.toLocaleString("ko-KR")}종목 판정`);
                }
              } catch (error) {
                if (args.mode === "list") throw error;
                listError = error instanceof Error ? error.message : String(error);
                failures.push(`전체종목 목록 갱신 실패 (기존 목록 유지, 일봉 수집 계속): ${listError}`.slice(0, 240));
                notes.push("전체종목 목록 갱신은 실패해 기존 목록을 유지하고 일봉·재무 수집을 계속함");
              }
            }
          }
          if (args.mode === "shares" || args.mode === "all") {
            const email = await deps.readContactEmail(ctx);
            if (email === deps.defaultContactEmail) {
              notes.push("SEC 연락 이메일이 없어 발행주식수 보완은 건너뜀");
            } else {
              // Standalone shares runs use the full chunk/budget; a
              // combined run caps the shares slice so prices and
              // financials still advance in the same call.
              const shares = await collectSharesOutstanding(
                ctx,
                email,
                args.mode === "shares" ? args.maxSymbols : Math.min(args.maxSymbols, 80),
                args.mode === "shares"
                  ? args.maxSeconds
                  : Math.max(60, Math.min(240, args.maxSeconds - (Date.now() - startedMs) / 1000)),
                args.mode === "shares",
              );
              sharesAttempted = shares.attempted;
              sharesFilled = shares.filled;
              failures.push(...shares.failures);
              if (shares.attempted > 0) {
                notes.push(
                  `발행주식수 확인 ${shares.sharesRecorded}/${shares.attempted}종목, 발행주식수×가격 시가총액 보완 ${shares.filled}종목 (시가총액 결측 남은 ${shares.remainingMissing.toLocaleString("ko-KR")}종목)`,
                );
                // Stage 4: shares intervals follow the collect chunk.
                await recordAttributeHistory(ctx, { source: "shares_collect" })
                  .catch(() => undefined);
              }
            }
          }
          if (args.mode === "all" && nasdaqBackoff) {
            const yahoo = await collectYahooRecentUniverse(ctx, 40)
              .catch(() => null);
            if (yahoo && yahoo.processed > 0) {
              processed += yahoo.processed;
              succeeded += yahoo.succeeded;
              savedRows += yahoo.savedRows;
              failures.push(...yahoo.failures);
              notes.push(
                `Yahoo 최근 일봉 보완 ${yahoo.succeeded}/${yahoo.processed}종목, ${yahoo.savedRows.toLocaleString("ko-KR")}행 (Nasdaq 백오프 중 핵심·확장급 순환)`,
              );
            }
          }
          if ((args.mode === "prices" || args.mode === "all") && !nasdaqBackoff) {
            let rounds = 0;
            while (rounds < 20) {
              const result = await collectUniversePrices(ctx, "backfill", args.maxSymbols, "full");
              rounds += 1;
              processed += result.processed;
              succeeded += result.succeeded;
              savedRows += result.savedRows;
              failures.push(...result.failures);
              if (result.processed === 0 || result.remainingBackfill === 0) break;
              if (args.mode === "prices") break;
              // Reserve the rest of the budget for SEC financials so a
              // combined run advances both price and financial coverage.
              if (Date.now() - startedMs >= args.maxSeconds * 550) break;
              // A chunk with zero successes would repeat the same failures.
              if (result.succeeded === 0) break;
            }
            if (processed > 0) {
              notes.push(
                `등급 순 10년 일봉 수집 ${succeeded}/${processed}종목, ${savedRows.toLocaleString("ko-KR")}행 저장 (${rounds}회 반복)`,
              );
            }
          }
          // Stage 2 price completion: core/extended adjusted closes,
          // corporate actions and bar gap-fill rotate in every
          // combined run (also during Nasdaq backoff — Yahoo is the
          // source), bounded so financials still advance.
          if (args.mode === "all"
            && Date.now() - startedMs < args.maxSeconds * 700) {
            const completion = await collectPriceCompletionChunk(ctx, 60)
              .catch((error: unknown) => {
                failures.push(`가격 완결 수집 실패 (기존 데이터 유지): ${error instanceof Error ? error.message : String(error)}`.slice(0, 240));
                return null;
              });
            if (completion && completion.processed > 0) {
              completionRows = completion.adjustedRows
                + completion.barRowsInserted;
              failures.push(...completion.failures.slice(0, 5));
              notes.push(
                `핵심·확장급 가격 완결 ${completion.succeeded}/${completion.processed}종목, 조정 행 ${completion.adjustedRows.toLocaleString("ko-KR")}행·기업행동 ${completion.corporateActions.toLocaleString("ko-KR")}건 (남은 미완결 약 ${completion.remainingIncomplete.toLocaleString("ko-KR")}종목)`,
              );
            }
          }
          if (args.mode === "financials"
            || (args.mode === "all" && Date.now() - startedMs < args.maxSeconds * 1000)) {
            const email = await deps.readContactEmail(ctx);
            if (email === deps.defaultContactEmail) {
              notes.push("SEC 연락 이메일이 없어 재무 수집은 건너뜀");
            } else {
              // Combined runs repeat financial batches until the time
              // budget ends; a standalone financials call stays one batch
              // so the UI round-trip remains responsive.
              let finRounds = 0;
              let lastWith = -1;
              let coverage = { withFinancials: 0, memberCount: 0 };
              while (finRounds < 40) {
                const fin = await collectFinancialsBatch(ctx, email, 25, {
                  onlyMissing: true,
                  concurrency: 3,
                });
                finRounds += 1;
                financialAttempted += fin.attempted;
                financialFacts += fin.total;
                failures.push(...fin.failures);
                coverage = fin;
                if (args.mode === "financials" || fin.attempted === 0) break;
                if (Date.now() - startedMs >= args.maxSeconds * 1000) break;
                // Persistent no-fact/failure companies: stop when a full
                // batch gains no coverage twice in a row.
                if (fin.withFinancials <= lastWith && finRounds >= 2) break;
                lastWith = fin.withFinancials;
              }
              notes.push(
                `등급 순 SEC 재무 수집 ${financialAttempted}개 기업 ${financialFacts.toLocaleString("ko-KR")}건 (${finRounds}회 반복, 보유 ${coverage.withFinancials.toLocaleString("ko-KR")}/${coverage.memberCount.toLocaleString("ko-KR")}개 기업)`,
              );
            }
          }
          const counts = await fullUniverseCounts(ctx);
          const equityCount = counts.equity;
          const backfilled = counts.backfilled;
          const missingMarketCap = counts.missingMarketCap;
          const unclassified = counts.unclassified;
          // Provider health reflects whether data actually flowed: a
          // screener-list failure alone does not mark Nasdaq failed
          // when bars/financials were saved, and a run where the list
          // failed and nothing was saved stays an error.
          const flowed = savedRows + financialFacts + sharesFilled
            + completionRows;
          const failed = flowed === 0
            && (listError !== null || (processed > 0 && succeeded === 0));
          // A backoff-skipped run records no Nasdaq outcome: SEC
          // flow must not clear the Nasdaq error, and the skip must
          // not refresh the failure timestamp either.
          if (!nasdaqBackoff) await recordProviderOutcome(ctx, "nasdaq", {
            endpoint: UNIVERSE_SCREENER_URL,
            httpStatus: failed ? null : 200,
            itemCount: flowed,
            error: failed
              ? (listError ?? `일봉 수집 전부 실패 (${processed}종목 시도, 저장 0행)`)
              : null,
            startedAt,
          }).catch(() => undefined);
          invalidate(ctx, "universe", "quotes", "operations", "dashboard");
          return {
            ok: !failed,
            message: `${notes.length > 0 ? `${notes.join(". ")}. ` : ""}미분류 ${unclassified.toLocaleString("ko-KR")}종목 (시가총액 결측 ${missingMarketCap.toLocaleString("ko-KR")}종목). 일봉 소급 완료 ${backfilled.toLocaleString("ko-KR")}/${equityCount.toLocaleString("ko-KR")}종목, 남은 ${(
              equityCount - backfilled
            ).toLocaleString("ko-KR")}종목은 다시 실행하거나 마감 정기 수집이 등급 순으로 이어서 수집합니다.`,
            listed: counts.listed,
            equity: equityCount,
            priceBackfilled: backfilled,
            priceRemaining: equityCount - backfilled,
            processed,
            succeeded,
            savedRows,
            financialAttempted,
            financialFacts,
            sharesAttempted,
            sharesFilled,
            missingMarketCap,
            unclassified,
            failures: failures.slice(0, 20),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await recordProviderOutcome(ctx, "nasdaq", {
            endpoint: UNIVERSE_SCREENER_URL,
            httpStatus: null,
            itemCount: null,
            error: message,
            startedAt,
          }).catch(() => undefined);
          const counts = await fullUniverseCounts(ctx);
          return {
            ok: false,
            message: `전체종목 수집 실패: ${message.slice(0, 200)} 이미 저장된 데이터는 유지되며, 다시 실행하면 이어서 수집합니다.`,
            listed: counts.listed,
            equity: counts.equity,
            priceBackfilled: counts.backfilled,
            priceRemaining: counts.equity - counts.backfilled,
            processed,
            succeeded,
            savedRows,
            financialAttempted,
            financialFacts,
            sharesAttempted,
            sharesFilled,
            missingMarketCap: counts.missingMarketCap,
            unclassified: counts.unclassified,
            failures: [message.slice(0, 240), ...failures].slice(0, 20),
          };
        }
      });
    },
    }),
  };
}
