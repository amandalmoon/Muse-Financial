// Stage 3 of the personal-terminal goal: analysis tools over stored
// data only — screener (top-500 members with price/volatility/financial
// ratios), chart overlay (indexed tickers + moving averages + drawdown
// + optional indicator on the right axis), portfolio analysis (fixed
// weights, daily rebalanced, dividend-excluded price returns), and
// yield-curve / credit-spread comparison with history percentiles.
// No external calls; missing data stays null and is counted, never
// filled. Saved screener presets and portfolio holdings live in
// settings (terminal_state_v1) so they survive reloads.
//
// Classification (market-cap + liquidity grades, universe.ts) is
// applied here: screener rows carry their grade and 60-day dollar
// volume, per-grade ratio medians are aggregated only for core/
// extended grades with ≥80% financial coverage and ≥10 samples,
// overlay stats state the grade-appropriate interpretation, and the
// portfolio reports grade weights plus per-holding liquidity so
// low-liquidity concentration is visible. Yield/credit is macro data
// and intentionally grade-free.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
classifyGradeWithFallback,
gradePolicy,
loadGradeMap,
marketCapSourceLabelKo,
medianDollarVolume60,
type Grade,
} from "./universe";
import { loadFacts } from "./financials-store";
import { linkContributions } from "./contribution";
import {
covariance, maxSharpe, minimizeVariance, portfolioStats, riskParity,
turnoverOf, validateConstraints, type Constraints,
} from "./optimizer";
import {
gateSchema,
screenerGates,
isQuarantined,
type GateResult,
} from "./plausibility";
import { screenerRatios } from "./finance-math";
import { getOrComputeSnapshot, screenerFingerprint } from "./snapshot-cache";

const num = () => z.number().nullable();
const STATE_KEY = "terminal_state_v1";

const presetSchema = z.object({
  name: z.string().trim().min(1).max(60),
  sector: z.string().max(60),
  // Grade filter (core/extended/watch/excluded/unclassified, "" = all).
  // Default keeps presets saved before classification applicable.
  grade: z.string().max(20).default(""),
  minCapB: num(),
  ret1yMin: num(),
  ret1yMax: num(),
  volMax: num(),
  opMarginMin: num(),
  roeMin: num(),
  debtRatioMax: num(),
  above200Only: z.boolean(),
});
const holdingSchema = z.object({
  symbol: z.string().trim().min(1).max(12),
  weight: z.number().min(0).max(1000),
  // Manual position entry (no brokerage link): shares + average cost.
  // Null/absent keeps the old weight-only behavior; P&L stays null
  // rather than being estimated.
  shares: z.number().min(0).max(1e9).nullable().default(null),
  avgCost: z.number().min(0).max(1e7).nullable().default(null),
});
const stateSchema = z.object({
  presets: z.array(presetSchema).max(30),
  holdings: z.array(holdingSchema).max(40),
});
// P1-4: the whole-replace save (screener presets saved from one tab,
// holdings from another, each carrying the other half from its query
// cache) can silently clobber a newer save. A version field makes
// that detectable: get returns it, save must present the version it
// based its edit on (baseVersion) and is rejected when stale.
// States saved before P1-4 have no version and read as version 0.
const storedStateSchema = stateSchema.extend({
  version: z.number().int().min(0).default(0),
});
type TerminalState = z.infer<typeof storedStateSchema>;

async function loadState(ctx: Ctx): Promise<TerminalState> {
  const rows = await ctx.db<typeof schema>().select().from(schema.settings)
    .where(eq(schema.settings.key, STATE_KEY)).limit(1);
  const raw = rows[0]?.value;
  if (!raw) return { presets: [], holdings: [], version: 0 };
  try {
    const parsed = storedStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { presets: [], holdings: [], version: 0 };
  } catch {
    return { presets: [], holdings: [], version: 0 };
  }
}

interface Bar { date: string; close: number; volume: number | null }

async function loadBars(ctx: Ctx, symbols: string[], sinceDate: string | null): Promise<Map<string, Bar[]>> {
  const map = new Map<string, Bar[]>();
  if (symbols.length === 0) return map;
  const db = ctx.db<typeof schema>();
  const rows = await db.select({
    symbol: schema.priceHistoryCanonical.symbol,
    date: schema.priceHistoryCanonical.date,
    close: schema.priceHistoryCanonical.close,
    volume: schema.priceHistoryCanonical.volume,
  }).from(schema.priceHistoryCanonical)
    .where(sinceDate
      ? sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join(symbols.map((s) => sql`${s}`), sql`, `)}) AND ${schema.priceHistoryCanonical.date} >= ${sinceDate}`
      : inArray(schema.priceHistoryCanonical.symbol, symbols))
    .orderBy(schema.priceHistoryCanonical.symbol, schema.priceHistoryCanonical.date);
  for (const r of rows) {
    const list = map.get(r.symbol) ?? [];
    list.push({ date: r.date, close: r.close, volume: r.volume });
    map.set(r.symbol, list);
  }
  return map;
}

function medianOf(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  const lo = sorted[mid - 1] ?? hi;
  return sorted.length % 2 === 1 ? hi : (lo + hi) / 2;
}

function pctReturn(bars: Bar[], back: number): number | null {
  const last = bars[bars.length - 1];
  const base = bars[bars.length - 1 - back];
  return last && base && base.close > 0 ? ((last.close - base.close) / base.close) * 100 : null;
}
function annVol(bars: Bar[]): number | null {
  const rets: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]; const b = bars[i];
    if (a && b && a.close > 0 && b.close > 0) rets.push(Math.log(b.close / a.close));
  }
  if (rets.length < 20) return null;
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const varr = rets.reduce((s, v) => s + (v - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(varr) * Math.sqrt(252) * 100;
}
function maxDrawdown(bars: Bar[]): number | null {
  if (bars.length < 2) return null;
  let peak = -Infinity; let worst = 0;
  for (const b of bars) {
    peak = Math.max(peak, b.close);
    if (peak > 0) worst = Math.min(worst, (b.close / peak - 1) * 100);
  }
  return worst;
}
function sma(bars: Bar[], window: number): number | null {
  if (bars.length < window) return null;
  return bars.slice(-window).reduce((s, b) => s + b.close, 0) / window;
}
function percentile(values: number[], current: number): number | null {
  if (values.length === 0) return null;
  return (values.filter((v) => v <= current).length / values.length) * 100;
}
function corr(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 20) return null;
  const ma = a.slice(0, n).reduce((s, v) => s + v, 0) / n;
  const mb = b.slice(0, n).reduce((s, v) => s + v, 0) / n;
  let cov = 0; let va = 0; let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] ?? 0) - ma; const dbv = (b[i] ?? 0) - mb;
    cov += da * dbv; va += da * da; vb += dbv * dbv;
  }
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : null;
}

// Financial ratios from stored SEC facts. Annual flow = duration
// 300–400 days; instant = no period start. Latest period wins; when
// several filings report the same period the latest filed wins. Only
// exact-meaning concepts are used (same rule as the financials screen).
export const RATIO_CONCEPTS: Record<string, string[]> = {
  revenue: ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues"],
  operating: ["OperatingIncomeLoss"],
  net: ["NetIncomeLoss"],
  assets: ["Assets"],
  liabilities: ["Liabilities"],
  equity: ["StockholdersEquity"],
};
export interface FactRow {
  ticker: string; concept: string; periodEnd: string;
  periodStart: string | null; filed: string; value: number;
}
export function latestAnnual(rows: FactRow[], concepts: string[]): { value: number; periodEnd: string } | null {
  let best: FactRow | null = null;
  for (const r of rows) {
    if (!concepts.includes(r.concept) || !r.periodStart) continue;
    const days = (Date.parse(r.periodEnd) - Date.parse(r.periodStart)) / 86400000;
    if (days < 300 || days > 400) continue;
    if (!best || r.periodEnd > best.periodEnd || (r.periodEnd === best.periodEnd && r.filed > best.filed)) best = r;
  }
  return best ? { value: best.value, periodEnd: best.periodEnd } : null;
}
export function latestInstant(rows: FactRow[], concepts: string[]): { value: number; periodEnd: string } | null {
  let best: FactRow | null = null;
  for (const r of rows) {
    if (!concepts.includes(r.concept) || r.periodStart) continue;
    if (!best || r.periodEnd > best.periodEnd || (r.periodEnd === best.periodEnd && r.filed > best.filed)) best = r;
  }
  return best ? { value: best.value, periodEnd: best.periodEnd } : null;
}
/** Annual history for one concept family, one value per period end
 * (latest filed wins), oldest first — feeds the revenue-continuity
 * plausibility check. */
export function annualHistory(rows: FactRow[], concepts: string[]): { value: number; periodEnd: string }[] {
  const byEnd = new Map<string, FactRow>();
  for (const r of rows) {
    if (!concepts.includes(r.concept) || !r.periodStart) continue;
    const days = (Date.parse(r.periodEnd) - Date.parse(r.periodStart)) / 86400000;
    if (days < 300 || days > 400) continue;
    const prev = byEnd.get(r.periodEnd);
    if (!prev || r.filed > prev.filed) byEnd.set(r.periodEnd, r);
  }
  return [...byEnd.values()]
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd))
    .map((r) => ({ value: r.value, periodEnd: r.periodEnd }));
}

export function createTerminalActions() {
  return {
    getTerminalState: defineAction({
      description: "Saved stage-3 terminal state: screener condition presets and portfolio holdings (symbol + weight) stored server-side, with the version a save must present as baseVersion (P1-4).",
      request: z.object({}),
      response: storedStateSchema,
      async handler(ctx): Promise<TerminalState> {
        return loadState(ctx);
      },
    }),

    saveTerminalState: defineAction({
      description: "Saves screener condition presets and portfolio holdings (symbol + weight) server-side, replacing the previous set. Pass baseVersion from getTerminalState: a stale baseVersion is rejected instead of clobbering a newer save (P1-4); omitting it (null) keeps the legacy unconditional replace.",
      request: stateSchema.extend({
        baseVersion: z.number().int().min(0).nullable().default(null),
      }),
      response: z.object({
        ok: z.boolean(), presets: z.number(), holdings: z.number(),
        version: z.number(),
      }),
      async handler(ctx, args) {
        const current = await loadState(ctx);
        if (args.baseVersion !== null && args.baseVersion !== current.version) {
          throw new Error(
            `다른 화면에서 먼저 저장됐습니다 (현재 버전 ${current.version}). 최신 상태를 다시 불러온 뒤 저장하세요.`,
          );
        }
        const version = current.version + 1;
        const value = JSON.stringify({
          presets: args.presets, holdings: args.holdings, version,
        });
        await ctx.db<typeof schema>().insert(schema.settings)
          .values({ key: STATE_KEY, value })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
        return {
          ok: true, presets: args.presets.length,
          holdings: args.holdings.length, version,
        };
      },
    }),

    getScreener: defineAction({
      description:
        "Screener rows for every active top-500 member: sector, market cap with source (Nasdaq vendor figure or SEC shares-outstanding x price derived cap labeled shares_x_price), market-cap + liquidity grade with 60-day median dollar volume and turnover, latest close/date, 1m/3m/1y dividend-excluded price returns, 1y annualized volatility and max drawdown, distance from 52-week high, above-200-day flag, and SEC-based ratios (operating/net margin from latest annual filing, ROE, liabilities/assets) with the filing period end; ratios are null until that company's financials are collected. Each ratio carries a plausibility gate (정상/주의/격리 with Korean reasons); quarantined values stay visible but are excluded from aggregates, coverage/sample counts (recomputed after exclusion), rankings and filters. Per-grade summary aggregates ratio medians only for core/extended grades with ≥80% post-exclusion financial coverage and ≥10 samples; other grades show counts/coverage only. P1-3: sector/grade/ratio filters, sorting and limit/offset pagination run server-side over the computed rows (totalFiltered reports the full match count), and the full computation is snapshot-cached by input fingerprint — snapshot.computedAt is the calculation basis time, fromCache says whether this response reused it, and persisted=false means the cache write failed and the value was freshly computed.",
      // P1-3 server filter/sort/pagination. Every field defaults so a
      // bare {} call keeps working and returns the first page.
      request: z.object({
        sector: z.string().max(80).default(""),
        grade: z.enum(["", "core", "extended", "watch", "excluded", "unclassified"]).default(""),
        minCapB: num().default(null),
        ret1yMin: num().default(null),
        ret1yMax: num().default(null),
        volMax: num().default(null),
        opMarginMin: num().default(null),
        roeMin: num().default(null),
        debtRatioMax: num().default(null),
        above200Only: z.boolean().default(false),
        dtcMin: num().default(null),
        sortKey: z.enum(["marketCap", "dollarVolume60", "ret1m", "ret3m", "ret1y", "vol1y", "mdd1y", "opMargin", "roe", "debtRatio", "daysToCover", "shortRatioPct", "insiderNet90dUsd"]).default("marketCap"),
        sortAsc: z.boolean().default(false),
        limit: z.number().int().min(1).max(200).default(100),
        offset: z.number().int().min(0).max(10000).default(0),
      }),
      response: z.object({
        rows: z.array(z.object({
          symbol: z.string(), name: z.string(), sector: z.string().nullable(),
          marketCap: num(), marketCapSourceLabelKo: z.string().nullable(),
          close: num(), lastDate: z.string().nullable(),
          ret1m: num(), ret3m: num(), ret1y: num(), vol1y: num(), mdd1y: num(),
          distHigh52w: num(), above200: z.boolean().nullable(),
          opMargin: num(), netMargin: num(), roe: num(), debtRatio: num(),
          gates: z.object({
            opMargin: gateSchema, netMargin: gateSchema,
            roe: gateSchema, debtRatio: gateSchema,
          }),
          quarantinedCount: z.number(), cautionCount: z.number(),
          finPeriodEnd: z.string().nullable(),
          grade: z.enum(["core", "extended", "watch", "excluded", "unclassified"]),
          gradeLabelKo: z.string(),
          dollarVolume60: num(),
          turnover60Pct: num(),
          daysToCover: num(),
          shortChangePct: num(),
          shortRatioPct: num(),
          insiderNet90dUsd: num(),
        })),
        gradeSummary: z.array(z.object({
          grade: z.string(), labelKo: z.string(), count: z.number(),
          withRatios: z.number(), ratioCoveragePct: num(),
          medianRet1y: num(), medianVol1y: num(),
          medianOpMargin: num(), medianRoe: num(),
          quarantinedValues: z.number(), cautionValues: z.number(),
          methodKo: z.string(), aggregateNoteKo: z.string(),
        })),
        sectors: z.array(z.string()),
        coverage: z.object({
          members: z.number(), withPrices: z.number(), withRatios: z.number(),
          okValues: z.number(),
          quarantinedValues: z.number(), cautionValues: z.number(),
          rowsWithQuarantine: z.number(),
          latestDate: z.string().nullable(),
        }),
        notes: z.array(z.string()),
        totalFiltered: z.number(),
        // Aggregates over the whole filtered set (not just the page),
        // so the result-set impact panel keeps its former values.
        filteredStats: z.object({
          medianRet1y: num(), medianVol1y: num(), medianMdd1y: num(),
          above200: z.number(), above200Known: z.number(),
          topSector: z.string().nullable(), topSectorCount: z.number(),
          coreSharePct: num(),
          medianOpMargin: num(), medianRoe: num(),
        }),
        limit: z.number(),
        offset: z.number(),
        snapshot: z.object({
          computedAt: z.string(),
          fromCache: z.boolean(),
          persisted: z.boolean(),
          stale: z.boolean(),
        }),
      }),
      async handler(ctx, args) {
        // P1-3: the full per-stock computation is snapshot-cached by
        // input fingerprint; filter/sort/page below run over the
        // (possibly cached) rows, so paging never rescans bars/facts.
        const snap = await getOrComputeSnapshot(
          ctx,
          "screener:v1",
          await screenerFingerprint(ctx),
          async () => {
        const db = ctx.db<typeof schema>();
        const members = await db.select({
          symbol: schema.universeMembers.symbol,
          name: schema.universeMembers.name,
          sector: schema.universeMembers.sector,
          marketCap: schema.universeMembers.marketCap,
          marketCapSource: schema.universeMembers.marketCapSource,
          lastSale: schema.universeMembers.lastSale,
          dayVolume: schema.universeMembers.dayVolume,
          priceLastDate: schema.universeMembers.priceLastDate,
        }).from(schema.universeMembers)
          .where(eq(schema.universeMembers.active, true));
        const symbols = members.map((m) => m.symbol);
        const maxRow = symbols.length > 0
          ? await db.select({ last: sql<string | null>`max(${schema.priceHistoryCanonical.date})` })
              .from(schema.priceHistoryCanonical).where(inArray(schema.priceHistoryCanonical.symbol, symbols))
          : [];
        const latestDate = maxRow[0]?.last ?? null;
        let barsBy = new Map<string, Bar[]>();
        if (latestDate) {
          const cutoff = new Date(`${latestDate}T00:00:00Z`);
          cutoff.setUTCDate(cutoff.getUTCDate() - 400);
          barsBy = await loadBars(ctx, symbols, cutoff.toISOString().slice(0, 10));
        }
        const conceptList = [...new Set(Object.values(RATIO_CONCEPTS).flat())];
        const factRows: FactRow[] = symbols.length > 0
          ? await loadFacts(ctx, {
              tickers: symbols,
              concepts: conceptList,
              unit: "USD",
            })
          : [];
        const factsBy = new Map<string, FactRow[]>();
        for (const f of factRows) {
          const list = factsBy.get(f.ticker) ?? [];
          list.push(f);
          factsBy.set(f.ticker, list);
        }
        // Free official data joined by symbol: FINRA short interest
        // (latest settlement), latest daily short-volume ratio, and
        // SEC Form 4 open-market net (P buys minus S sells, 90 days).
        // Symbols without collected rows stay null.
        const siRows = await db.all<{
          symbol: string; daysToCover: number | null; changePct: number | null;
        }>(sql`
          SELECT symbol, days_to_cover AS daysToCover, change_pct AS changePct
          FROM short_interest
          WHERE settlement_date = (SELECT max(settlement_date) FROM short_interest)`);
        const siBy = new Map(siRows.map((r) => [r.symbol, r]));
        const svRows = await db.all<{ symbol: string; ratio: number | null }>(sql`
          SELECT symbol, short_ratio_pct AS ratio FROM short_volume_daily
          WHERE date = (SELECT max(date) FROM short_volume_daily)`);
        const svBy = new Map(svRows.map((r) => [r.symbol, r.ratio]));
        const insiderCutoff = new Date(Date.now() - 90 * 86400_000)
          .toISOString().slice(0, 10);
        const insiderRows = await db.all<{ symbol: string; net: number | null }>(sql`
          SELECT symbol,
            sum(CASE WHEN code = 'P' THEN coalesce(value_usd, 0)
                     WHEN code = 'S' THEN -coalesce(value_usd, 0)
                     ELSE 0 END) AS net
          FROM insider_transactions
          WHERE code IN ('P', 'S') AND transaction_date >= ${insiderCutoff}
          GROUP BY symbol`);
        const insiderBy = new Map(insiderRows.map((r) => [r.symbol, r.net]));
        let withPrices = 0; let withRatios = 0;
        const rows = members.map((m) => {
          const bars = barsBy.get(m.symbol) ?? [];
          const last = bars[bars.length - 1] ?? null;
          if (last) withPrices++;
          const year = bars.slice(-252);
          const high = year.length >= 200 ? Math.max(...year.map((b) => b.close)) : null;
          const ma200 = sma(bars, 200);
          const facts = factsBy.get(m.symbol) ?? [];
          const rev = latestAnnual(facts, RATIO_CONCEPTS.revenue ?? []);
          const op = latestAnnual(facts, RATIO_CONCEPTS.operating ?? []);
          const net = latestAnnual(facts, RATIO_CONCEPTS.net ?? []);
          const assets = latestInstant(facts, RATIO_CONCEPTS.assets ?? []);
          const liab = latestInstant(facts, RATIO_CONCEPTS.liabilities ?? []);
          const equity = latestInstant(facts, RATIO_CONCEPTS.equity ?? []);
          const { opMargin, netMargin, roe, debtRatio } = screenerRatios({
            revenue: rev, operating: op, net, assets, liabilities: liab, equity,
          });
          // Plausibility gate (P0-1): same bands as PRAC. Raw values
          // stay; quarantined ones leave aggregates/rankings/filters.
          const asOf = latestDate ?? new Date().toISOString().slice(0, 10);
          const gates = screenerGates({
            opMargin, netMargin, roe, debtRatio,
            revenue: rev,
            revenueHistory: annualHistory(facts, RATIO_CONCEPTS.revenue ?? []),
            net, assets, liabilities: liab, equity,
            marketCap: m.marketCap,
            asOf,
          });
          const gateList = [gates.opMargin, gates.netMargin, gates.roe, gates.debtRatio];
          const quarantinedCount = gateList.filter((g) => g.status === "quarantined").length;
          const cautionCount = gateList.filter((g) => g.status === "caution").length;
          // Coverage counts only usable (non-quarantined) ratios:
          // sample/coverage conditions are recomputed after exclusion.
          const usable = (value: number | null, gate: GateResult) =>
            value !== null && !isQuarantined(gate);
          if (usable(opMargin, gates.opMargin) || usable(roe, gates.roe)
            || usable(debtRatio, gates.debtRatio)) withRatios++;
          const dollarVolume60 = medianDollarVolume60(bars);
          const classified = classifyGradeWithFallback(
            m.marketCap, dollarVolume60,
            m.lastSale !== null && m.dayVolume !== null && m.lastSale > 0 && m.dayVolume > 0
              ? m.lastSale * m.dayVolume : null,
            m.marketCapSource,
          );
          return {
            symbol: m.symbol, name: m.name, sector: m.sector,
            marketCap: m.marketCap,
            marketCapSourceLabelKo: marketCapSourceLabelKo(m.marketCapSource),
            close: last?.close ?? null,
            lastDate: last?.date ?? m.priceLastDate,
            ret1m: pctReturn(bars, 21), ret3m: pctReturn(bars, 63), ret1y: pctReturn(bars, 252),
            vol1y: annVol(year), mdd1y: maxDrawdown(year),
            distHigh52w: last && high ? (last.close / high - 1) * 100 : null,
            above200: last && ma200 !== null ? last.close > ma200 : null,
            opMargin, netMargin, roe, debtRatio,
            gates, quarantinedCount, cautionCount,
            finPeriodEnd: rev?.periodEnd ?? assets?.periodEnd ?? null,
            grade: classified.grade,
            gradeLabelKo: classified.labelKo,
            dollarVolume60,
            turnover60Pct: dollarVolume60 !== null && m.marketCap !== null && m.marketCap > 0
              ? (dollarVolume60 / m.marketCap) * 100
              : null,
            daysToCover: (siBy.get(m.symbol) ?? siBy.get(m.symbol.replace(".", "/")))?.daysToCover ?? null,
            shortChangePct: (siBy.get(m.symbol) ?? siBy.get(m.symbol.replace(".", "/")))?.changePct ?? null,
            shortRatioPct: svBy.get(m.symbol) ?? svBy.get(m.symbol.replace(".", "/")) ?? null,
            insiderNet90dUsd: insiderBy.get(m.symbol) ?? null,
          };
        }).sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
        // Per-grade summary with grade-appropriate aggregation: ratio
        // medians only for core/extended with ≥80% coverage and ≥10
        // samples; return/volatility medians need ≥5 samples. Other
        // grades show counts and coverage, never a fabricated average.
        const gradeSummary = (["core", "extended", "watch", "excluded", "unclassified"] as Grade[])
          .map((grade) => {
            const list = rows.filter((r) => r.grade === grade);
            // Coverage/sample conditions recomputed after quarantine
            // exclusion: a row whose ratios are all quarantined does
            // not count as covered, and medians use usable values.
            const usableValue = (
              r: (typeof list)[number],
              key: "opMargin" | "roe" | "debtRatio",
            ): number | null =>
              r[key] !== null && !isQuarantined(r.gates[key]) ? r[key] : null;
            const ratioRows = list.filter(
              (r) => usableValue(r, "opMargin") !== null
                || usableValue(r, "roe") !== null
                || usableValue(r, "debtRatio") !== null,
            );
            const coveragePct = list.length > 0
              ? (ratioRows.length / list.length) * 100
              : null;
            const ratioAggregate = (grade === "core" || grade === "extended")
              && coveragePct !== null && coveragePct >= 80 && ratioRows.length >= 10;
            const med = (values: (number | null)[], minSample: number): number | null => {
              const xs = values.filter((v): v is number => v !== null);
              return xs.length >= minSample ? medianOf(xs) : null;
            };
            const medianOpMargin = ratioAggregate
              ? med(list.map((r) => usableValue(r, "opMargin")), 10) : null;
            const medianRoe = ratioAggregate
              ? med(list.map((r) => usableValue(r, "roe")), 10) : null;
            const opSample = list.filter((r) => usableValue(r, "opMargin") !== null).length;
            const roeSample = list.filter((r) => usableValue(r, "roe") !== null).length;
            const quarantinedValues = list.reduce((s, r) => s + r.quarantinedCount, 0);
            const cautionValues = list.reduce((s, r) => s + r.cautionCount, 0);
            return {
              grade,
              labelKo: list[0]?.gradeLabelKo ?? grade,
              count: list.length,
              withRatios: ratioRows.length,
              ratioCoveragePct: coveragePct,
              medianRet1y: med(list.map((r) => r.ret1y), 5),
              medianVol1y: med(list.map((r) => r.vol1y), 5),
              medianOpMargin,
              medianRoe,
              quarantinedValues,
              cautionValues,
              methodKo: gradePolicy(grade).ratioAggregateKo,
              aggregateNoteKo: (list.length === 0
                ? "현재 해당 종목 없음"
                : ratioAggregate && medianOpMargin !== null && medianRoe !== null
                  ? "격리 제외 후 재무 보유율 80% 이상이라 등급 중앙값 집계"
                  : ratioAggregate
                    ? `재무 보유율은 충족하나 ${[
                        medianOpMargin === null ? `영업이익률 표본 ${opSample}개` : null,
                        medianRoe === null ? `ROE 표본 ${roeSample}개` : null,
                      ].filter(Boolean).join("·")}로 해당 중앙값만 보류 (격리 제외 후 표본 10개 미만)`
                    : grade === "core" || grade === "extended"
                    ? `격리 제외 후 재무 보유율 ${coveragePct !== null ? coveragePct.toFixed(0) : "—"}%·표본 ${ratioRows.length}개로 재무 집계 보류`
                    : "재무 비율은 종목별 표시만, 등급 집계 안 함")
                + (quarantinedValues > 0
                  ? ` · 격리 ${quarantinedValues}개 값 제외${cautionValues > 0 ? `·주의 ${cautionValues}개` : ""}`
                  : cautionValues > 0 ? ` · 주의 ${cautionValues}개 값` : ""),
            };
          })
          .filter((g) => g.count > 0);
        return {
          rows,
          gradeSummary,
          sectors: [...new Set(members.map((m) => m.sector).filter((s): s is string => s !== null))].sort(),
          coverage: {
            members: members.length, withPrices, withRatios,
            // 정상 count covers only ratios that actually have a value;
            // a missing ratio is neither 정상 nor flagged.
            okValues: rows.reduce((s, r) => s + ([
              [r.opMargin, r.gates.opMargin],
              [r.netMargin, r.gates.netMargin],
              [r.roe, r.gates.roe],
              [r.debtRatio, r.gates.debtRatio],
            ] as const).filter(([v, g]) => v !== null && g.status === "ok").length, 0),
            quarantinedValues: rows.reduce((s, r) => s + r.quarantinedCount, 0),
            cautionValues: rows.reduce((s, r) => s + r.cautionCount, 0),
            rowsWithQuarantine: rows.filter((r) => r.quarantinedCount > 0).length,
            latestDate,
          },
          notes: [
            "수익률·변동성·낙폭은 Nasdaq 일봉 종가 기준 배당 제외 가격수익률입니다. 변동성은 최근 252거래일 로그수익률 표준편차×√252, 낙폭은 같은 구간의 고점 대비 최대 하락입니다.",
            "재무 비율은 수집된 SEC Company Facts의 최신 연간(300~400일 기간) 손익과 최신 잔액으로 계산합니다. 영업이익률·순이익률은 매출과 같은 기간말일 때만, ROE는 최신 연간 순이익÷최신 자본(기간이 다를 수 있음), 부채비율은 총부채÷총자산입니다. 미수집 기업은 빈 값이며 0으로 채우지 않습니다.",
            "비현실성 게이트: 각 비율에 정상·주의·격리 상태와 사유가 붙습니다. 영업·순이익률 100% 초과 주의·300% 초과 격리, ROE 절대값 100% 초과 주의·300% 초과 격리(자본 음수·극소 포함), 연간 매출이 전년의 20% 미만·5배 초과 주의·5% 미만·20배 초과 격리(매출 개념 연속성), 재무 기간말이 가격 기준일보다 450일 초과 오래되면 주의·730일 초과 격리, 총부채 0으로 인한 부채비율 0%는 개념 결측으로 격리합니다. 격리값은 원계산값과 사유를 표시하되 등급 중앙값·보유율·표본 계산과 순위·조건 필터에서 제외합니다. 보유율 80%·표본 10개 조건은 격리 제외 후 다시 계산합니다.",
            "시가총액은 Nasdaq 스크리너 제공값으로 복수 주식종류는 기업 시가총액이 중복될 수 있습니다. 현재 구성종목 기준이라 생존편향이 있습니다.",
            "공매도 잔고(days to cover·변화율)는 FINRA 월 2회 결제일, 일별 공매도 비율은 Reg SHO 보고 거래량, 내부자 순매수는 SEC Form 4 시장 매수(P)-매도(S) 90일 합계입니다. 수집되지 않은 종목은 빈 값입니다.",
            "등급은 시가총액·60일 거래대금 중앙값으로 판정합니다(핵심급 $10B·$25M 이상, 확장급 $2B·$5M, 관찰급 $0.3B·$1M). 등급별 재무 중앙값은 핵심급·확장급에서 격리 제외 후 보유율 80% 이상·표본 10개 이상일 때만 집계하고, 관찰급 이하는 종목별 값만 표시합니다.",
          ],
        };
          },
        );
        const all = snap.payload;
        // Server filter/sort identical to the former client logic:
        // quarantined ratios never pass a ratio filter and sink to the
        // bottom of a ratio ranking (the value stays visible).
        const usable = (
          r: (typeof all.rows)[number],
          key: "opMargin" | "roe" | "debtRatio",
        ): number | null =>
          r[key] !== null && r.gates[key].status !== "quarantined" ? r[key] : null;
        const filtered = all.rows.filter((r) => {
          const om = usable(r, "opMargin");
          const roe = usable(r, "roe");
          const dr = usable(r, "debtRatio");
          return (args.sector === "" || r.sector === args.sector)
            && (args.grade === "" || r.grade === args.grade)
            && (args.minCapB === null || (r.marketCap !== null && r.marketCap >= args.minCapB * 1e9))
            && (args.ret1yMin === null || (r.ret1y !== null && r.ret1y >= args.ret1yMin))
            && (args.ret1yMax === null || (r.ret1y !== null && r.ret1y <= args.ret1yMax))
            && (args.volMax === null || (r.vol1y !== null && r.vol1y <= args.volMax))
            && (args.opMarginMin === null || (om !== null && om >= args.opMarginMin))
            && (args.roeMin === null || (roe !== null && roe >= args.roeMin))
            && (args.debtRatioMax === null || (dr !== null && dr <= args.debtRatioMax))
            && (!args.above200Only || r.above200 === true)
            && (args.dtcMin === null || (r.daysToCover !== null && r.daysToCover >= args.dtcMin));
        }).sort((a, b) => {
          if (args.sortKey === "opMargin" || args.sortKey === "roe" || args.sortKey === "debtRatio") {
            const qa = a.gates[args.sortKey].status === "quarantined";
            const qb = b.gates[args.sortKey].status === "quarantined";
            if (qa !== qb) return qa ? 1 : -1;
          }
          const av = a[args.sortKey];
          const bv = b[args.sortKey];
          if (av === null && bv === null) return 0;
          if (av === null) return 1;
          if (bv === null) return -1;
          return args.sortAsc ? av - bv : bv - av;
        });
        // Upper-median, matching the former client computation exactly.
        const upperMedian = (xs: (number | null)[]): number | null => {
          const vs = xs.filter((v): v is number => v !== null).sort((a, b) => a - b);
          return vs.length === 0 ? null : vs[Math.floor(vs.length / 2)] ?? null;
        };
        const sectorCounts = new Map<string, number>();
        for (const r of filtered) {
          if (r.sector) sectorCounts.set(r.sector, (sectorCounts.get(r.sector) ?? 0) + 1);
        }
        const topSector = [...sectorCounts.entries()].sort((a, b) => b[1] - a[1])[0];
        return {
          ...all,
          rows: filtered.slice(args.offset, args.offset + args.limit),
          totalFiltered: filtered.length,
          filteredStats: {
            medianRet1y: upperMedian(filtered.map((r) => r.ret1y)),
            medianVol1y: upperMedian(filtered.map((r) => r.vol1y)),
            medianMdd1y: upperMedian(filtered.map((r) => r.mdd1y)),
            above200: filtered.filter((r) => r.above200 === true).length,
            above200Known: filtered.filter((r) => r.above200 !== null).length,
            topSector: topSector?.[0] ?? null,
            topSectorCount: topSector?.[1] ?? 0,
            coreSharePct: filtered.length > 0
              ? filtered.filter((r) => r.grade === "core").length / filtered.length * 100
              : null,
            medianOpMargin: upperMedian(filtered.map((r) =>
              r.gates.opMargin.status === "quarantined" ? null : r.opMargin)),
            medianRoe: upperMedian(filtered.map((r) =>
              r.gates.roe.status === "quarantined" ? null : r.roe)),
          },
          limit: args.limit,
          offset: args.offset,
          snapshot: { computedAt: snap.computedAt, fromCache: snap.fromCache, persisted: snap.persisted, stale: snap.stale },
        };
      },
    }),

    getOverlay: defineAction({
      description:
        "Chart overlay: up to 6 tickers/ETFs indexed to 100 at the first common stored close in the requested window, the first symbol's 50/200-day moving averages (same index scale) and drawdown-from-peak series, an optional indicator series on its own scale, and per-symbol period return / annualized volatility / max drawdown with sample range, market-cap + liquidity grade, 60-day dollar volume, and grade-appropriate interpretation (low-liquidity grades flag noisy moving-average signals). Dividend-excluded price returns; chart points are downsampled for transport while stats use every bar.",
      request: z.object({
        symbols: z.array(z.string().trim().min(1).max(12)).min(1).max(6),
        years: z.number().int().min(1).max(10).default(3),
        indicatorId: z.string().max(80).nullable().default(null),
      }),
      response: z.object({
        baseDate: z.string().nullable(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
        series: z.array(z.object({
          key: z.string(), labelKo: z.string(), axis: z.enum(["left", "right"]),
        })),
        stats: z.array(z.object({
          symbol: z.string(), found: z.boolean(), from: z.string().nullable(),
          to: z.string().nullable(), bars: z.number(), retPct: num(), volPct: num(), mddPct: num(),
          gradeLabelKo: z.string().nullable(), dollarVolume60: num(),
          interpretationKo: z.string(),
        })),
        indicatorLabel: z.string().nullable(),
        notes: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const symbols = [...new Set(args.symbols.map((s) => s.toUpperCase()))];
        const all = await loadBars(ctx, symbols, null);
        const maxDate = symbols.flatMap((s) => (all.get(s) ?? []).slice(-1).map((b) => b.date)).sort().at(-1) ?? null;
        const cutoff = maxDate
          ? new Date(new Date(`${maxDate}T00:00:00Z`).getTime() - args.years * 365.25 * 86400000)
              .toISOString().slice(0, 10)
          : null;
        const windowed = new Map<string, Bar[]>();
        for (const s of symbols) {
          windowed.set(s, (all.get(s) ?? []).filter((b) => !cutoff || b.date >= cutoff));
        }
        // Base = first date on which every found symbol has a close.
        const found = symbols.filter((s) => (windowed.get(s) ?? []).length > 0);
        const dateSets = found.map((s) => new Set((windowed.get(s) ?? []).map((b) => b.date)));
        const firstSymbolBars = found[0] ? windowed.get(found[0]) ?? [] : [];
        const baseDate = firstSymbolBars.find((b) => dateSets.every((set) => set.has(b.date)))?.date ?? null;
        const baseClose = new Map<string, number>();
        for (const s of found) {
          const bar = (windowed.get(s) ?? []).find((b) => b.date === baseDate);
          if (bar && bar.close > 0) baseClose.set(s, bar.close);
        }
        // Moving averages for the first symbol use full history, then index.
        const first = found[0] ?? null;
        const firstAll = first ? all.get(first) ?? [] : [];
        const maAt = (window: number) => {
          const out = new Map<string, number>();
          let sum = 0;
          for (let i = 0; i < firstAll.length; i++) {
            sum += firstAll[i]?.close ?? 0;
            if (i >= window) sum -= firstAll[i - window]?.close ?? 0;
            const bar = firstAll[i];
            if (bar && i >= window - 1) out.set(bar.date, sum / window);
          }
          return out;
        };
        const ma50 = maAt(50); const ma200 = maAt(200);
        let peak = -Infinity;
        const ddBy = new Map<string, number>();
        for (const b of firstAll) {
          if (!baseDate || b.date < baseDate) { peak = Math.max(peak, b.close); continue; }
          peak = Math.max(peak, b.close);
          if (peak > 0) ddBy.set(b.date, (b.close / peak - 1) * 100);
        }
        // Optional indicator (raw values, right axis; gaps stay null).
        let indicatorLabel: string | null = null;
        const indBy = new Map<string, number>();
        if (args.indicatorId) {
          const db = ctx.db<typeof schema>();
          const meta = await db.select().from(schema.indicatorSeries)
            .where(eq(schema.indicatorSeries.id, args.indicatorId)).limit(1);
          if (meta[0]) {
            indicatorLabel = `${meta[0].titleKo} (${meta[0].unit})`;
            const obs = await db.select({
              periodDate: schema.indicatorObservations.periodDate,
              value: schema.indicatorObservations.value,
            }).from(schema.indicatorObservations)
              .where(sql`${schema.indicatorObservations.seriesPk} = ${args.indicatorId}${cutoff ? sql` AND ${schema.indicatorObservations.periodDate} >= ${cutoff}` : sql``}`)
              .orderBy(schema.indicatorObservations.periodDate);
            for (const o of obs) indBy.set(o.periodDate, o.value);
          }
        }
        const closeBy = new Map<string, Map<string, number>>();
        for (const s of found) {
          closeBy.set(s, new Map((windowed.get(s) ?? []).map((b) => [b.date, b.close])));
        }
        const allDates = [...new Set(found.flatMap((s) => (windowed.get(s) ?? []).map((b) => b.date)))]
          .filter((d) => !baseDate || d >= baseDate).sort();
        const step = Math.max(1, Math.floor(allDates.length / 500));
        const rows = allDates.filter((_, i) => i % step === 0 || i === allDates.length - 1).map((date) => {
          const row: Record<string, string | number | null> = { date };
          for (const s of found) {
            const close = closeBy.get(s)?.get(date);
            const base = baseClose.get(s);
            row[s] = close !== undefined && base ? (close / base) * 100 : null;
          }
          if (first) {
            const base = baseClose.get(first);
            const m50 = ma50.get(date); const m200 = ma200.get(date);
            row[`${first}_MA50`] = m50 !== undefined && base ? (m50 / base) * 100 : null;
            row[`${first}_MA200`] = m200 !== undefined && base ? (m200 / base) * 100 : null;
            row[`${first}_DD`] = ddBy.get(date) ?? null;
          }
          if (indicatorLabel) row.IND = indBy.get(date) ?? null;
          return row;
        });
        const gradeMap = await loadGradeMap(ctx, symbols);
        const stats = symbols.map((s) => {
          const bars = (windowed.get(s) ?? []).filter((b) => !baseDate || b.date >= baseDate);
          const firstBar = bars[0] ?? null; const lastBar = bars[bars.length - 1] ?? null;
          const gradeInfo = gradeMap.get(s);
          const interpretationKo = !gradeInfo
            ? "유니버스 외 종목(ETF 등)이라 등급이 없습니다. 가격 자체로만 해석하세요."
            : gradeInfo.grade === "core"
              ? "핵심급: 유동성이 높아 이동평균·낙폭 신호를 그대로 읽을 수 있습니다."
              : gradeInfo.grade === "extended"
                ? "확장급: 거래대금이 상대적으로 낮아 이동평균 돌파 같은 신호는 거래량과 함께 확인하세요."
                : gradeInfo.grade === "watch"
                  ? "관찰급: 저유동성이라 가격 신호의 잡음이 큽니다. 추세보다 변동성·낙폭을 먼저 보세요."
                  : gradeInfo.grade === "excluded"
                    ? "제외급: 유동성 하한 미달입니다. 차트 신호보다 거래 가능성을 먼저 확인하세요."
                    : "미분류: 시가총액·거래량을 확인할 수 없어 등급 기반 해석을 보류합니다.";
          return {
            symbol: s, found: bars.length > 0,
            from: firstBar?.date ?? null, to: lastBar?.date ?? null, bars: bars.length,
            retPct: firstBar && lastBar && firstBar.close > 0
              ? ((lastBar.close - firstBar.close) / firstBar.close) * 100 : null,
            volPct: annVol(bars), mddPct: maxDrawdown(bars),
            gradeLabelKo: gradeInfo?.gradeLabelKo ?? null,
            dollarVolume60: gradeInfo?.dollarVolume60 ?? medianDollarVolume60(all.get(s) ?? []),
            interpretationKo,
          };
        });
        return {
          baseDate,
          rows,
          series: [
            ...found.map((s) => ({ key: s, labelKo: s, axis: "left" as const })),
            ...(first ? [
              { key: `${first}_MA50`, labelKo: `${first} 50일 이동평균`, axis: "left" as const },
              { key: `${first}_MA200`, labelKo: `${first} 200일 이동평균`, axis: "left" as const },
            ] : []),
            ...(indicatorLabel ? [{ key: "IND", labelKo: indicatorLabel, axis: "right" as const }] : []),
          ],
          stats,
          indicatorLabel,
          notes: [
            `기준일 ${baseDate ?? "—"}의 종가를 100으로 지수화했습니다. 배당 제외 가격수익률이며 총수익률이 아닙니다.`,
            "이동평균은 기준일 이전 이력까지 포함해 계산한 뒤 같은 지수 척도로 표시합니다. 낙폭은 기준일 이후 고점 대비 하락률입니다.",
            indicatorLabel
              ? "지표는 원 단위 그대로 우측 축에 표시합니다. 관측 빈도가 다르면 빈 구간은 연결하지 않고 비워 둡니다(보간 없음)."
              : "지표를 선택하면 우측 축에 원 단위로 겹쳐 볼 수 있습니다.",
          ],
        };
      },
    }),

    getPortfolio: defineAction({
      description:
        "Portfolio analysis for manually entered holdings (symbol + weight, optional shares + average cost; no brokerage link): fixed-weight daily-rebalanced cumulative price return vs SPY, volatility, max drawdown, Sharpe (risk-free = latest stored FRED DGS3MO), beta/alpha/tracking-error/information-ratio vs SPY, per-holding contribution and excess contribution vs benchmark, current position valuation (latest stored close × shares, unrealized P&L vs average cost, market-value weights; null when shares/cost not entered), pairwise correlations, sector and grade weights. Dividend-excluded; symbols without stored bars are reported, not dropped silently.",
      request: z.object({
        holdings: z.array(holdingSchema).min(1).max(40),
        years: z.number().int().min(1).max(10).default(3),
      }),
      response: z.object({
        from: z.string().nullable(), to: z.string().nullable(), tradingDays: z.number(),
        retPct: num(), volPct: num(), mddPct: num(),
        benchmarkRetPct: num(), benchmarkVolPct: num(), benchmarkMddPct: num(),
        sharpe: num(), benchmarkSharpe: num(), riskFreePct: num(),
        riskFreeDate: z.string().nullable(),
        beta: num(), alphaAnnPct: num(), trackingErrorPct: num(),
        informationRatio: num(), excessRetPct: num(),
        totalMarketValue: num(), totalCostBasis: num(),
        totalUnrealizedPnl: num(), totalUnrealizedPnlPct: num(),
        rows: z.array(z.object({
          date: z.string(), portfolio: z.number(), benchmark: num(),
        })),
        contributions: z.array(z.object({
          symbol: z.string(), weightPct: z.number(), retPct: num(),
          contributionPct: num(), excessContributionPct: num(),
          sector: z.string().nullable(), found: z.boolean(),
          gradeLabelKo: z.string().nullable(), dollarVolume60: num(),
          shares: num(), avgCost: num(), lastClose: num(),
          lastDate: z.string().nullable(), marketValue: num(),
          costBasis: num(), unrealizedPnl: num(), unrealizedPnlPct: num(),
          marketWeightPct: num(),
        })),
        gradeWeights: z.array(z.object({
          gradeLabelKo: z.string(), weightPct: z.number(), symbols: z.array(z.string()),
        })),
        correlations: z.array(z.object({
          a: z.string(), b: z.string(), value: num(), sample: z.number(),
        })),
        sectorWeights: z.array(z.object({ sector: z.string(), weightPct: z.number() })),
        missing: z.array(z.string()),
        notes: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const merged = new Map<string, number>();
        const positionOf = new Map<string, { shares: number | null; avgCost: number | null }>();
        for (const h of args.holdings) {
          const s = h.symbol.toUpperCase();
          merged.set(s, (merged.get(s) ?? 0) + h.weight);
          const prev = positionOf.get(s);
          if (h.shares !== null && h.shares > 0) {
            const shares = (prev?.shares ?? 0) + h.shares;
            const avgCost = h.avgCost !== null && prev?.avgCost != null && prev.shares
              ? (prev.avgCost * prev.shares + h.avgCost * h.shares) / shares
              : h.avgCost ?? prev?.avgCost ?? null;
            positionOf.set(s, { shares, avgCost });
          } else if (!prev) {
            positionOf.set(s, { shares: null, avgCost: h.avgCost });
          }
        }
        const totalWeight = [...merged.values()].reduce((s, v) => s + v, 0);
        const symbols = [...merged.keys()];
        const all = await loadBars(ctx, [...symbols, "SPY"], null);
        const maxDate = symbols.flatMap((s) => (all.get(s) ?? []).slice(-1).map((b) => b.date)).sort().at(-1) ?? null;
        const cutoff = maxDate
          ? new Date(new Date(`${maxDate}T00:00:00Z`).getTime() - args.years * 365.25 * 86400000)
              .toISOString().slice(0, 10)
          : null;
        const closeBy = new Map<string, Map<string, number>>();
        for (const s of [...symbols, "SPY"]) {
          closeBy.set(s, new Map((all.get(s) ?? [])
            .filter((b) => !cutoff || b.date >= cutoff)
            .map((b) => [b.date, b.close])));
        }
        const found = symbols.filter((s) => (closeBy.get(s)?.size ?? 0) > 1 && totalWeight > 0);
        const missing = symbols.filter((s) => !found.includes(s));
        const foundWeight = found.reduce((s, sym) => s + (merged.get(sym) ?? 0), 0);
        const weights = new Map(found.map((s) => [s, foundWeight > 0 ? (merged.get(s) ?? 0) / foundWeight : 0]));
        // Common dates across found holdings AND SPY drive the
        // portfolio series, so portfolio and benchmark returns are
        // aligned on identical trading days.
        const common = found.length > 0
          ? [...(closeBy.get(found[0] ?? "")?.keys() ?? [])]
              .filter((d) => found.every((s) => closeBy.get(s)?.has(d))
                && (closeBy.get("SPY")?.has(d) ?? false)).sort()
          : [];
        const dailyRet = new Map<string, Map<string, number>>();
        for (const s of found) {
          const m = new Map<string, number>();
          for (let i = 1; i < common.length; i++) {
            const prev = closeBy.get(s)?.get(common[i - 1] ?? "");
            const cur = closeBy.get(s)?.get(common[i] ?? "");
            const date = common[i];
            if (prev && cur && prev > 0 && date) m.set(date, cur / prev - 1);
          }
          dailyRet.set(s, m);
        }
        let level = 100; let peak = 100; let worst = 0;
        const linked = linkContributions(
          found.map((s) => weights.get(s) ?? 0),
          common.slice(1).map((date) =>
            found.map((s) => dailyRet.get(s)?.get(date) ?? 0)),
        );
        const portRets = linked.dailyPortfolio;
        const contrib = new Map<string, number>(
          found.map((s, i) => [s, (linked.contributions[i] ?? 0) * 100]),
        );
        const spyBase = common[0] ? closeBy.get("SPY")?.get(common[0]) : undefined;
        const fullRows = common.map((date, i) => {
          if (i > 0) {
            const r = portRets[i - 1] ?? 0;
            level *= 1 + r;
            peak = Math.max(peak, level);
            worst = Math.min(worst, (level / peak - 1) * 100);
          }
          const spyClose = closeBy.get("SPY")?.get(date);
          return {
            date, portfolio: level,
            benchmark: spyClose !== undefined && spyBase ? (spyClose / spyBase) * 100 : null,
          };
        });
        const step = Math.max(1, Math.floor(fullRows.length / 500));
        const rows = fullRows.filter((_, i) => i % step === 0 || i === fullRows.length - 1);
        const volOf = (rets: number[]): number | null => {
          if (rets.length < 20) return null;
          const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
          const varr = rets.reduce((s, v) => s + (v - mean) ** 2, 0) / (rets.length - 1);
          return Math.sqrt(varr) * Math.sqrt(252) * 100;
        };
        const spyBars = common
          .map((d) => ({ date: d, close: closeBy.get("SPY")?.get(d) ?? NaN, volume: null }))
          .filter((b) => Number.isFinite(b.close));
        const members = symbols.length > 0
          ? await ctx.db<typeof schema>().select({
              symbol: schema.universeMembers.symbol, sector: schema.universeMembers.sector,
            }).from(schema.universeMembers).where(inArray(schema.universeMembers.symbol, symbols))
          : [];
        const sectorOf = new Map(members.map((m) => [m.symbol, m.sector]));
        const gradeMap = await loadGradeMap(ctx, symbols);
        const gradeWeightsMap = new Map<string, { weightPct: number; symbols: string[] }>();
        for (const s of found) {
          const label = gradeMap.get(s)?.gradeLabelKo ?? "유니버스 외 (ETF 등)";
          const entry = gradeWeightsMap.get(label) ?? { weightPct: 0, symbols: [] };
          entry.weightPct += (weights.get(s) ?? 0) * 100;
          entry.symbols.push(s);
          gradeWeightsMap.set(label, entry);
        }
        const nonCoreWeightPct = found
          .filter((s) => {
            const g = gradeMap.get(s)?.grade;
            return g === "extended" || g === "watch" || g === "excluded" || g === "unclassified";
          })
          .reduce((sum, s) => sum + (weights.get(s) ?? 0) * 100, 0);
        const sectorWeightsMap = new Map<string, number>();
        for (const s of found) {
          const sector = sectorOf.get(s) ?? "미분류 (ETF·유니버스 외)";
          sectorWeightsMap.set(sector, (sectorWeightsMap.get(sector) ?? 0) + (weights.get(s) ?? 0) * 100);
        }
        const correlations: { a: string; b: string; value: number | null; sample: number }[] = [];
        for (let i = 0; i < found.length; i++) {
          for (let j = i + 1; j < found.length; j++) {
            const a = found[i] ?? ""; const b = found[j] ?? "";
            const dates = common.slice(1);
            correlations.push({
              a, b,
              value: corr(
                dates.map((d) => dailyRet.get(a)?.get(d) ?? 0),
                dates.map((d) => dailyRet.get(b)?.get(d) ?? 0),
              ),
              sample: dates.length,
            });
          }
        }
        // Risk-adjusted stats vs SPY on common dates. Risk-free rate is
        // the latest stored FRED DGS3MO (3-month T-bill); absent series
        // leaves Sharpe null instead of assuming a rate.
        const spyRets: number[] = [];
        for (let i = 1; i < common.length; i++) {
          const prev = closeBy.get("SPY")?.get(common[i - 1] ?? "");
          const cur = closeBy.get("SPY")?.get(common[i] ?? "");
          if (prev && cur && prev > 0) spyRets.push(cur / prev - 1);
        }
        // Date-aligned risk-free: DGS3MO on/before each return date,
        // divided daily — same definition as PRAC riskStats.
        const rfRows = await ctx.db<typeof schema>().select({
          periodDate: schema.indicatorObservations.periodDate,
          value: schema.indicatorObservations.value,
        }).from(schema.indicatorObservations)
          .where(eq(schema.indicatorObservations.seriesPk, "fred:DGS3MO"))
          .orderBy(sql`${schema.indicatorObservations.periodDate} DESC`).limit(1);
        const riskFreePct = rfRows[0]?.value ?? null;
        const rfSeries = common.length > 0
          ? await ctx.db<typeof schema>().select({
              periodDate: schema.indicatorObservations.periodDate,
              value: schema.indicatorObservations.value,
            }).from(schema.indicatorObservations)
              .where(sql`${schema.indicatorObservations.seriesPk} = 'fred:DGS3MO'
                AND ${schema.indicatorObservations.periodDate} <= ${common[common.length - 1] ?? ""}`)
              .orderBy(sql`${schema.indicatorObservations.periodDate} ASC`)
          : [];
        const rfDaily: number[] = [];
        {
          let idx = 0; let lastVal: number | null = null;
          for (const date of common.slice(1)) {
            while (idx < rfSeries.length
              && (rfSeries[idx]?.periodDate ?? "") <= date) {
              lastVal = rfSeries[idx]?.value ?? lastVal;
              idx += 1;
            }
            rfDaily.push(lastVal !== null ? lastVal / 100 / 252 : 0);
          }
        }
        const meanOf = (xs: number[]) =>
          xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
        const sharpeOf = (rets: number[]): number | null => {
          if (riskFreePct === null || rets.length < 20) return null;
          const excess = rets.map((r, i) => r - (rfDaily[i] ?? 0));
          const vol = volOf(excess);
          const mean = meanOf(excess);
          if (vol === null || vol <= 0 || mean === null) return null;
          return (mean * 252 * 100) / vol;
        };
        let beta: number | null = null;
        let alphaAnnPct: number | null = null;
        let trackingErrorPct: number | null = null;
        let informationRatio: number | null = null;
        const nPairs = Math.min(portRets.length, spyRets.length);
        if (nPairs >= 20) {
          // Market model on excess returns (rf subtracted from both
          // sides): alpha is the intercept, arithmetic-annualized —
          // same definition as PRAC.
          const portEx = portRets.slice(0, nPairs)
            .map((r, i) => r - (rfDaily[i] ?? 0));
          const spyEx = spyRets.slice(0, nPairs)
            .map((r, i) => r - (rfDaily[i] ?? 0));
          const mp = meanOf(portEx) ?? 0;
          const ms = meanOf(spyEx) ?? 0;
          let cov = 0; let varS = 0;
          const excess: number[] = [];
          for (let i = 0; i < nPairs; i++) {
            const dp = (portEx[i] ?? 0) - mp;
            const ds = (spyEx[i] ?? 0) - ms;
            cov += dp * ds; varS += ds * ds;
            excess.push((portRets[i] ?? 0) - (spyRets[i] ?? 0));
          }
          if (varS > 0) {
            beta = cov / varS;
            alphaAnnPct = riskFreePct !== null
              ? (mp - beta * ms) * 252 * 100 : null;
          }
          trackingErrorPct = volOf(excess);
          const meanExcess = meanOf(excess);
          if (trackingErrorPct !== null && trackingErrorPct > 0 && meanExcess !== null) {
            informationRatio = (meanExcess * 252 * 100) / trackingErrorPct;
          }
        }
        const benchmarkRetPct = spyBars.length > 1
          ? (((spyBars[spyBars.length - 1]?.close ?? 0) / (spyBars[0]?.close ?? 1)) - 1) * 100 : null;
        // Current valuation from latest stored close per symbol.
        const valuation = new Map<string, {
          lastClose: number | null; lastDate: string | null;
          marketValue: number | null; costBasis: number | null;
          unrealizedPnl: number | null; unrealizedPnlPct: number | null;
        }>();
        let totalMarketValue: number | null = null;
        let totalCostBasis: number | null = null;
        for (const s of symbols) {
          const bars = all.get(s) ?? [];
          const last = bars[bars.length - 1] ?? null;
          const pos = positionOf.get(s);
          const marketValue = last && pos?.shares ? last.close * pos.shares : null;
          const costBasis = pos?.shares && pos.avgCost !== null && pos.avgCost !== undefined
            ? pos.avgCost * pos.shares : null;
          if (marketValue !== null) totalMarketValue = (totalMarketValue ?? 0) + marketValue;
          if (costBasis !== null) totalCostBasis = (totalCostBasis ?? 0) + costBasis;
          valuation.set(s, {
            lastClose: last?.close ?? null, lastDate: last?.date ?? null,
            marketValue, costBasis,
            unrealizedPnl: marketValue !== null && costBasis !== null
              ? marketValue - costBasis : null,
            unrealizedPnlPct: marketValue !== null && costBasis !== null && costBasis > 0
              ? (marketValue / costBasis - 1) * 100 : null,
          });
        }
        return {
          from: common[0] ?? null, to: common[common.length - 1] ?? null,
          tradingDays: common.length,
          retPct: common.length > 1 ? level - 100 : null,
          volPct: volOf(portRets),
          mddPct: common.length > 1 ? worst : null,
          benchmarkRetPct,
          sharpe: sharpeOf(portRets),
          benchmarkSharpe: sharpeOf(spyRets),
          riskFreePct, riskFreeDate: rfRows[0]?.periodDate ?? null,
          beta, alphaAnnPct, trackingErrorPct, informationRatio,
          excessRetPct: common.length > 1 && benchmarkRetPct !== null
            ? (level - 100) - benchmarkRetPct : null,
          totalMarketValue, totalCostBasis,
          totalUnrealizedPnl: totalMarketValue !== null && totalCostBasis !== null
            ? totalMarketValue - totalCostBasis : null,
          totalUnrealizedPnlPct: totalMarketValue !== null && totalCostBasis !== null && totalCostBasis > 0
            ? (totalMarketValue / totalCostBasis - 1) * 100 : null,
          benchmarkVolPct: annVol(spyBars),
          benchmarkMddPct: maxDrawdown(spyBars),
          rows,
          contributions: symbols.map((s) => {
            const bars = common.map((d) => closeBy.get(s)?.get(d)).filter((v): v is number => v !== undefined);
            return {
              symbol: s,
              // Displayed weight = calculation weight (renormalized
              // over found holdings; missing holdings show 0).
              weightPct: (weights.get(s) ?? 0) * 100,
              retPct: bars.length > 1 ? (((bars[bars.length - 1] ?? 0) / (bars[0] ?? 1)) - 1) * 100 : null,
              contributionPct: found.includes(s) ? contrib.get(s) ?? null : null,
              excessContributionPct: found.includes(s) && benchmarkRetPct !== null
                ? (contrib.get(s) ?? 0) - (weights.get(s) ?? 0) * benchmarkRetPct : null,
              shares: positionOf.get(s)?.shares ?? null,
              avgCost: positionOf.get(s)?.avgCost ?? null,
              lastClose: valuation.get(s)?.lastClose ?? null,
              lastDate: valuation.get(s)?.lastDate ?? null,
              marketValue: valuation.get(s)?.marketValue ?? null,
              costBasis: valuation.get(s)?.costBasis ?? null,
              unrealizedPnl: valuation.get(s)?.unrealizedPnl ?? null,
              unrealizedPnlPct: valuation.get(s)?.unrealizedPnlPct ?? null,
              marketWeightPct: valuation.get(s)?.marketValue != null && totalMarketValue
                ? ((valuation.get(s)?.marketValue ?? 0) / totalMarketValue) * 100 : null,
              sector: sectorOf.get(s) ?? null,
              found: found.includes(s),
              gradeLabelKo: gradeMap.get(s)?.gradeLabelKo ?? null,
              dollarVolume60: gradeMap.get(s)?.dollarVolume60
                ?? medianDollarVolume60(all.get(s) ?? []),
            };
          }).sort((a, b) => b.weightPct - a.weightPct),
          gradeWeights: [...gradeWeightsMap.entries()]
            .map(([gradeLabelKo, v]) => ({ gradeLabelKo, weightPct: v.weightPct, symbols: v.symbols }))
            .sort((a, b) => b.weightPct - a.weightPct),
          correlations: correlations.sort((x, y) => Math.abs(y.value ?? 0) - Math.abs(x.value ?? 0)).slice(0, 30),
          sectorWeights: [...sectorWeightsMap.entries()]
            .map(([sector, weightPct]) => ({ sector, weightPct }))
            .sort((a, b) => b.weightPct - a.weightPct),
          missing,
          notes: [
            "고정 비중을 매일 리밸런싱하는 가정입니다. 실제 매수 후 보유(비중 변동) 수익률과 다릅니다. 배당 제외 가격수익률이며 수수료·세금은 반영하지 않습니다.",
            "기여도는 기하 연결(각 날짜 기여도에 그날 이전까지의 성장계수를 곱함)이라 기여도 합이 포트폴리오 총수익률과, 초과 기여도 합이 초과수익률과 정확히 일치합니다. 표시 비중은 계산에 쓴 비중(일봉 있는 종목으로 재배분한 값)입니다.",
            missing.length > 0
              ? `저장된 일봉이 없어 제외된 종목: ${missing.join(", ")}. 제외 종목 비중은 나머지 종목으로 재배분해 계산했습니다.`
              : "모든 보유 종목의 저장 일봉으로 계산했습니다. 보유 종목과 SPY의 공통 거래일만 사용합니다.",
            "벤치마크는 S&P 500 추종 ETF인 SPY의 가격수익률입니다(지수 자체가 아님).",
            "보유 수량·평균단가는 수동 입력입니다. 실제 증권계좌와 연동되지 않으며, 평가액은 종목별 마지막 저장 종가 기준이라 실시간 시세가 아닙니다. 수량·평단을 입력하지 않은 종목의 평가손익은 빈 값으로 둡니다.",
            riskFreePct !== null
              ? `샤프·알파의 무위험수익률은 날짜별 FRED DGS3MO(3개월 국채)를 일별로 나눠 차감한 초과수익률 기준입니다(최근값 ${riskFreePct.toFixed(2)}%, ${rfRows[0]?.periodDate ?? "날짜 없음"}). 알파는 초과수익률 시장모형 절편의 산술 연율 환산입니다. 초과 기여도는 기여도에서 비중×벤치마크 수익률을 뺀 값으로, 섹터 배분 효과와 종목 선택 효과를 분리한 Brinson 귀속은 아닙니다.`
              : "저장된 DGS3MO가 없어 샤프지수는 빈 값입니다. 무위험수익률을 가정으로 채우지 않습니다.",
            nonCoreWeightPct > 0
              ? `핵심급이 아닌 종목(확장급 이하·미분류) 비중이 ${nonCoreWeightPct.toFixed(1)}%입니다. 이 구간은 60일 거래대금 대비 비중과 청산 가능성을 함께 보세요. 저유동성 종목의 상관은 가격 갱신이 뜸해 실제보다 낮게 나올 수 있습니다.`
              : "보유 종목이 모두 핵심급 또는 유니버스 외(ETF 등)입니다. 등급 기준 유동성 제약은 낮습니다.",
          ],
        };
      },
    }),

    getPortfolioOptimization: defineAction({
      description:
        "Mean-variance portfolio optimization over manually entered holdings from stored daily bars: sample covariance and Ledoit-Wolf shrinkage (intensity reported) on common trading days, minimum-variance, maximum-Sharpe (tangency), risk-parity (equal risk contributions) and efficient-frontier weights under optional no-short and per-name cap constraints, current vs optimal weights with expected return/volatility/Sharpe and marginal/component risk contributions. Expected returns default to historical mean (noisy estimate, stated) and can be overridden per symbol. Dividend-excluded price returns.",
      request: z.object({
        holdings: z.array(holdingSchema).min(2).max(30),
        years: z.number().int().min(1).max(10).default(3),
        covariance: z.enum(["sample", "ledoitWolf"]).default("ledoitWolf"),
        allowShort: z.boolean().default(false),
        capPct: z.number().min(1).max(100).default(100),
        maxTurnoverPct: z.number().min(0).max(100).nullable().default(null),
        sectorCapPct: z.number().min(1).max(100).nullable().default(null),
        expectedReturns: z.array(z.object({
          symbol: z.string().trim().min(1).max(12),
          pct: z.number().min(-90).max(500).nullable(),
        })).max(30).default([]),
      }),
      response: z.object({
        from: z.string().nullable(), to: z.string().nullable(),
        observations: z.number(), shrinkageIntensity: num(),
        covarianceUsed: z.string(), riskFreePct: num(),
        symbols: z.array(z.object({
          symbol: z.string(),
          currentWeightPct: z.number(),
          histReturnPct: num(), expectedReturnPct: num(),
          expectedSourceKo: z.string(), volPct: num(),
          minVarWeightPct: num(), maxSharpeWeightPct: num(),
          riskParityWeightPct: num(),
          currentMctrPct: num(), currentRcSharePct: num(),
          riskParityRcSharePct: num(),
        })),
        portfolios: z.array(z.object({
          key: z.string(), labelKo: z.string(),
          retPct: num(), volPct: num(), sharpe: num(),
          turnoverPct: num(),
        })),
        constraintErrorKo: z.string().nullable(),
        frontier: z.array(z.object({ retPct: z.number(), volPct: z.number() })),
        correlations: z.array(z.object({
          a: z.string(), b: z.string(), value: num(),
        })),
        missing: z.array(z.string()),
        notes: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const merged = new Map<string, number>();
        for (const h of args.holdings) {
          const s = h.symbol.toUpperCase();
          merged.set(s, (merged.get(s) ?? 0) + h.weight);
        }
        const symbolsAll = [...merged.keys()];
        const all = await loadBars(ctx, symbolsAll, null);
        const maxDate = symbolsAll
          .flatMap((s) => (all.get(s) ?? []).slice(-1).map((b) => b.date))
          .sort().at(-1) ?? null;
        const cutoff = maxDate
          ? new Date(new Date(`${maxDate}T00:00:00Z`).getTime()
              - args.years * 365.25 * 86400000).toISOString().slice(0, 10)
          : null;
        const closeBy = new Map<string, Map<string, number>>();
        for (const s of symbolsAll) {
          closeBy.set(s, new Map((all.get(s) ?? [])
            .filter((b) => !cutoff || b.date >= cutoff)
            .map((b) => [b.date, b.close])));
        }
        const found = symbolsAll.filter((s) => (closeBy.get(s)?.size ?? 0) > 30);
        const missing = symbolsAll.filter((s) => !found.includes(s));
        const emptyNotes = [
          "최적화에는 저장 일봉이 있는 종목이 2개 이상 필요합니다.",
        ];
        if (found.length < 2) {
          return {
            from: null, to: null, observations: 0, shrinkageIntensity: null,
            covarianceUsed: args.covariance, riskFreePct: null,
            symbols: [], portfolios: [], frontier: [], correlations: [],
            constraintErrorKo: null,
            missing, notes: emptyNotes,
          };
        }
        const common = [...(closeBy.get(found[0] ?? "")?.keys() ?? [])]
          .filter((d) => found.every((s) => closeBy.get(s)?.has(d))).sort();
        const dailyReturns: number[][] = [];
        for (let i = 1; i < common.length; i++) {
          dailyReturns.push(found.map((s) => {
            const prev = closeBy.get(s)?.get(common[i - 1] ?? "") ?? 0;
            const cur = closeBy.get(s)?.get(common[i] ?? "") ?? 0;
            return prev > 0 ? cur / prev - 1 : 0;
          }));
        }
        const cov = covariance(dailyReturns);
        const sigma = args.covariance === "ledoitWolf" ? cov.shrunk : cov.sample;
        const override = new Map(
          args.expectedReturns
            .filter((e) => e.pct !== null)
            .map((e) => [e.symbol.toUpperCase(), e.pct as number]),
        );
        const muDaily = found.map((s, i) => {
          const o = override.get(s);
          return o !== undefined ? o / 100 / 252 : (cov.means[i] ?? 0);
        });
        const rfRows = await ctx.db<typeof schema>().select({
          value: schema.indicatorObservations.value,
        }).from(schema.indicatorObservations)
          .where(eq(schema.indicatorObservations.seriesPk, "fred:DGS3MO"))
          .orderBy(sql`${schema.indicatorObservations.periodDate} DESC`).limit(1);
        const riskFreePct = rfRows[0]?.value ?? null;
        const rfDaily = riskFreePct !== null ? riskFreePct / 100 / 252 : 0;
        const cap = Math.max(args.capPct / 100, 1 / found.length);
        const foundWeight = found.reduce((s, sym) => s + (merged.get(sym) ?? 0), 0);
        const currentW = found.map((s) =>
          foundWeight > 0 ? (merged.get(s) ?? 0) / foundWeight : 1 / found.length);
        // Sector labels from the stored universe list; symbols the
        // list does not cover stay uncapped (null), never guessed.
        let sectorOf: (string | null)[] = found.map(() => null);
        if (args.sectorCapPct !== null) {
          const memberRows = await ctx.db<typeof schema>()
            .select({
              symbol: schema.universeMembers.symbol,
              sector: schema.universeMembers.sector,
            })
            .from(schema.universeMembers)
            .where(inArray(schema.universeMembers.symbol, found));
          const sectorBy = new Map(memberRows.map((r) => [r.symbol, r.sector]));
          sectorOf = found.map((s) => sectorBy.get(s) ?? null);
        }
        const constraints: Constraints = {
          lo: args.allowShort ? -cap : 0, cap,
          currentWeights: currentW,
          maxTurnover: args.maxTurnoverPct !== null ? args.maxTurnoverPct / 100 : null,
          sectorOf,
          sectorCap: args.sectorCapPct !== null ? args.sectorCapPct / 100 : null,
        };
        const constraintErrorKo = validateConstraints(found.length, constraints);
        if (constraintErrorKo) {
          return {
            from: common[0] ?? null, to: common[common.length - 1] ?? null,
            observations: cov.observations, shrinkageIntensity: cov.intensity,
            covarianceUsed: args.covariance, riskFreePct,
            symbols: [], portfolios: [], frontier: [], correlations: [],
            constraintErrorKo,
            missing,
            notes: [constraintErrorKo, "제약을 임의로 완화하지 않았습니다. 상한을 조정해 다시 계산하세요."],
          };
        }
        const minVarW = minimizeVariance(sigma, muDaily, 0, constraints);
        const tangencyW = maxSharpe(sigma, muDaily, rfDaily, constraints);
        const rpW = riskParity(sigma, constraints);
        const statsOf = (w: number[]) => portfolioStats(
          w, muDaily, sigma,
          riskFreePct !== null ? riskFreePct / 100 : null,
        );
        const current = statsOf(currentW);
        const minVar = statsOf(minVarW);
        const tangency = tangencyW ? statsOf(tangencyW) : null;
        const rp = statsOf(rpW);
        // Efficient frontier: sweep risk aversion lambda.
        const frontier: { retPct: number; volPct: number }[] = [];
        const muSpread = Math.max(...muDaily) - Math.min(...muDaily);
        const sigmaScale = Math.max(
          ...sigma.map((row, i) => row[i] ?? 0), 1e-12);
        for (let k = 0; k <= 24; k++) {
          const lambda = k === 0 ? 0
            : (sigmaScale / Math.max(muSpread, 1e-9)) * 10 ** (-2 + (k / 24) * 4);
          const w = minimizeVariance(sigma, muDaily, lambda, constraints);
          const st = statsOf(w);
          const point = { retPct: st.ret * 100, volPct: st.vol * 100 };
          const last = frontier[frontier.length - 1];
          if (!last || Math.abs(point.volPct - last.volPct) > 1e-6
            || Math.abs(point.retPct - last.retPct) > 1e-6) {
            frontier.push(point);
          }
        }
        const correlations: { a: string; b: string; value: number | null }[] = [];
        for (let i = 0; i < found.length; i++) {
          for (let j = i + 1; j < found.length; j++) {
            const vi = Math.sqrt(Math.max(0, cov.sample[i]?.[i] ?? 0));
            const vj = Math.sqrt(Math.max(0, cov.sample[j]?.[j] ?? 0));
            correlations.push({
              a: found[i] ?? "", b: found[j] ?? "",
              value: vi > 0 && vj > 0
                ? (cov.sample[i]?.[j] ?? 0) / (vi * vj) : null,
            });
          }
        }
        return {
          from: common[0] ?? null,
          to: common[common.length - 1] ?? null,
          observations: cov.observations,
          shrinkageIntensity: cov.intensity,
          covarianceUsed: args.covariance,
          riskFreePct,
          symbols: found.map((s, i) => ({
            symbol: s,
            currentWeightPct: (currentW[i] ?? 0) * 100,
            histReturnPct: (cov.means[i] ?? 0) * 252 * 100,
            expectedReturnPct: (muDaily[i] ?? 0) * 252 * 100,
            expectedSourceKo: override.has(s) ? "직접 입력" : "과거 평균",
            volPct: Math.sqrt(Math.max(0, cov.sample[i]?.[i] ?? 0))
              * Math.sqrt(252) * 100,
            minVarWeightPct: (minVarW[i] ?? 0) * 100,
            maxSharpeWeightPct: tangencyW ? (tangencyW[i] ?? 0) * 100 : null,
            riskParityWeightPct: (rpW[i] ?? 0) * 100,
            currentMctrPct: (current.mctr[i] ?? 0) * 100,
            currentRcSharePct: (current.rcShare[i] ?? 0) * 100,
            riskParityRcSharePct: (rp.rcShare[i] ?? 0) * 100,
          })),
          portfolios: [
            { key: "current", labelKo: "현재 비중", retPct: current.ret * 100, volPct: current.vol * 100, sharpe: current.sharpe, turnoverPct: 0 },
            { key: "minVar", labelKo: "최소분산", retPct: minVar.ret * 100, volPct: minVar.vol * 100, sharpe: minVar.sharpe, turnoverPct: turnoverOf(minVarW, currentW) * 100 },
            { key: "maxSharpe", labelKo: "최대 샤프 (접점)", retPct: tangency ? tangency.ret * 100 : null, volPct: tangency ? tangency.vol * 100 : null, sharpe: tangency?.sharpe ?? null, turnoverPct: tangencyW ? turnoverOf(tangencyW, currentW) * 100 : null },
            { key: "riskParity", labelKo: "리스크 패리티", retPct: rp.ret * 100, volPct: rp.vol * 100, sharpe: rp.sharpe, turnoverPct: turnoverOf(rpW, currentW) * 100 },
          ],
          frontier,
          correlations: correlations
            .sort((x, y) => Math.abs(y.value ?? 0) - Math.abs(x.value ?? 0))
            .slice(0, 30),
          constraintErrorKo: null,
          missing,
          notes: [
            `공분산은 공통 거래일 ${cov.observations}개 관측의 일별 수익률로 추정했습니다. ${args.covariance === "ledoitWolf" ? `Ledoit-Wolf 수축(강도 ${cov.intensity.toFixed(3)})을 적용한 행렬을 썼습니다.` : `표본 공분산을 썼습니다. Ledoit-Wolf 수축 강도는 ${cov.intensity.toFixed(3)}입니다.`}`,
            "기대수익률 기본값은 과거 평균 수익률입니다. 평균 수익률의 추정 오차는 변동성보다 훨씬 커서, 최대 샤프·프론티어 비중은 입력 가정에 극도로 민감합니다. 실무에서는 기대수익률을 직접 입력하거나 최소분산·리스크 패리티처럼 기대수익률을 쓰지 않는 해를 함께 봅니다.",
            `제약: ${args.allowShort ? "공매도 허용" : "공매도 금지(비중 0 이상)"}, 종목별 상한 ${(cap * 100).toFixed(0)}%${args.maxTurnoverPct !== null ? `, 현재 비중 대비 편도 회전율 상한 ${args.maxTurnoverPct}%` : ""}${args.sectorCapPct !== null ? `, 섹터별 상한 ${args.sectorCapPct}% (섹터 미확인 종목은 상한 제외)` : ""}. 회전율은 ½Σ|Δ비중| 편도 기준입니다.`,
            "배당 제외 가격수익률 기준입니다. 거래비용·세금·유동성·최소 거래 단위는 반영하지 않으므로, 최적 비중으로의 이동은 실제 매매 가능성과 함께 봐야 합니다.",
            tangencyW === null
              ? "모든 종목의 기대 초과수익률이 0 이하라 최대 샤프(접점) 포트폴리오가 정의되지 않아 빈 값으로 둡니다."
              : "최대 샤프 비중은 기대수익률 가정이 조금만 바뀌어도 크게 달라지는 불안정한 해입니다. 프론티어 곡선에서 현재 위치와 비교해 읽으세요.",
            ...(missing.length > 0
              ? [`저장 일봉이 부족해 제외된 종목: ${missing.join(", ")}.`]
              : []),
          ],
        };
      },
    }),

    getYieldCredit: defineAction({
      description:
        "Yield curve and credit panel: Treasury curve (3M-30Y) on the latest common observation date vs about 1 month and 1 year earlier common dates, 10Y-2Y / 10Y-3M spreads, and credit/stress series (high-yield and investment-grade OAS, Moody Baa-10Y, NFCI credit subindex) with current value, 1-month change in %p, full-history percentile with sample range/count, and downsampled history points. Different spreads are never spliced.",
      request: z.object({}),
      response: z.object({
        curveDate: z.string().nullable(), curveAgo1mDate: z.string().nullable(),
        curveAgo1yDate: z.string().nullable(),
        curve: z.array(z.object({
          labelKo: z.string(), years: z.number(),
          current: num(), ago1m: num(), ago1y: num(),
        })),
        spreads: z.array(z.object({
          labelKo: z.string(), value: num(), date: z.string().nullable(),
          change1mPp: num(), percentile: num(), sampleFrom: z.string().nullable(),
          sampleTo: z.string().nullable(), sampleCount: z.number(),
        })),
        credit: z.array(z.object({
          id: z.string(), labelKo: z.string(), unit: z.string(),
          value: num(), date: z.string().nullable(), change1mPp: num(),
          ago1y: num(), percentile: num(), sampleFrom: z.string().nullable(),
          sampleTo: z.string().nullable(), sampleCount: z.number(),
          points: z.array(z.object({ date: z.string(), value: z.number() })),
        })),
        notes: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const curveDefs = [
          ["fred:DGS3MO", "3개월", 0.25], ["fred:DGS1", "1년", 1], ["fred:DGS2", "2년", 2],
          ["fred:DGS5", "5년", 5], ["fred:DGS7", "7년", 7], ["fred:DGS10", "10년", 10],
          ["fred:DGS20", "20년", 20], ["fred:DGS30", "30년", 30],
        ] as const;
        const creditDefs = [
          ["fred:BAMLH0A0HYM2", "하이일드 OAS", "%p"],
          ["fred:BAMLC0A0CM", "투자등급 OAS", "%p"],
          ["fred:BAA10Y", "무디스 Baa−국채 10년", "%p"],
          ["fred:NFCICREDIT", "NFCI 신용 하위지수", "지수"],
        ] as const;
        const spreadDefs = [
          ["fred:T10Y2Y", "10년−2년 금리차"],
          ["fred:T10Y3M", "10년−3개월 금리차"],
        ] as const;
        const ids = [...curveDefs.map((d) => d[0]), ...creditDefs.map((d) => d[0]), ...spreadDefs.map((d) => d[0])];
        const obs = await db.select({
          seriesPk: schema.indicatorObservations.seriesPk,
          periodDate: schema.indicatorObservations.periodDate,
          value: schema.indicatorObservations.value,
        }).from(schema.indicatorObservations)
          .where(inArray(schema.indicatorObservations.seriesPk, ids))
          .orderBy(schema.indicatorObservations.seriesPk, schema.indicatorObservations.periodDate);
        const byId = new Map<string, { date: string; value: number }[]>();
        for (const o of obs) {
          const list = byId.get(o.seriesPk) ?? [];
          list.push({ date: o.periodDate, value: o.value });
          byId.set(o.seriesPk, list);
        }
        const valueOn = (id: string, date: string | null): number | null =>
          date ? byId.get(id)?.find((p) => p.date === date)?.value ?? null : null;
        const commonDates = curveDefs
          .map((d) => new Set((byId.get(d[0]) ?? []).map((p) => p.date)))
          .reduce<string[]>((acc, set, i) =>
            i === 0 ? [...set] : acc.filter((d) => set.has(d)), [])
          .sort();
        const curveDate = commonDates[commonDates.length - 1] ?? null;
        const nearDate = (target: string | null): string | null => {
          if (!target) return null;
          let best: string | null = null;
          for (const d of commonDates) if (d <= target) best = d;
          return best;
        };
        const shift = (date: string | null, days: number): string | null =>
          date ? new Date(new Date(`${date}T00:00:00Z`).getTime() - days * 86400000)
            .toISOString().slice(0, 10) : null;
        const curveAgo1mDate = nearDate(shift(curveDate, 30));
        const curveAgo1yDate = nearDate(shift(curveDate, 365));
        const summarize = (id: string) => {
          const pts = byId.get(id) ?? [];
          const last = pts[pts.length - 1] ?? null;
          const ago = (days: number) => {
            if (!last) return null;
            const target = shift(last.date, days);
            let best: { date: string; value: number } | null = null;
            for (const p of pts) if (target && p.date <= target) best = p;
            return best;
          };
          const ago1m = ago(30); const ago1y = ago(365);
          return {
            value: last?.value ?? null, date: last?.date ?? null,
            change1mPp: last && ago1m ? last.value - ago1m.value : null,
            ago1y: ago1y?.value ?? null,
            percentile: last ? percentile(pts.map((p) => p.value), last.value) : null,
            sampleFrom: pts[0]?.date ?? null, sampleTo: last?.date ?? null,
            sampleCount: pts.length, pts,
          };
        };
        return {
          curveDate, curveAgo1mDate, curveAgo1yDate,
          curve: curveDefs.map(([id, labelKo, years]) => ({
            labelKo, years,
            current: valueOn(id, curveDate),
            ago1m: valueOn(id, curveAgo1mDate),
            ago1y: valueOn(id, curveAgo1yDate),
          })),
          spreads: spreadDefs.map(([id, labelKo]) => {
            const s = summarize(id);
            return {
              labelKo, value: s.value, date: s.date, change1mPp: s.change1mPp,
              percentile: s.percentile, sampleFrom: s.sampleFrom,
              sampleTo: s.sampleTo, sampleCount: s.sampleCount,
            };
          }),
          credit: creditDefs.map(([id, labelKo, unit]) => {
            const s = summarize(id);
            const recentFrom = shift(s.date, 3 * 365);
            const recent = recentFrom ? s.pts.filter((p) => p.date >= recentFrom) : s.pts.slice(-756);
            const step = Math.max(1, Math.floor(recent.length / 220));
            return {
              id, labelKo, unit, value: s.value, date: s.date,
              change1mPp: s.change1mPp, ago1y: s.ago1y, percentile: s.percentile,
              sampleFrom: s.sampleFrom, sampleTo: s.sampleTo, sampleCount: s.sampleCount,
              points: recent.filter((_, i) => i % step === 0 || i === recent.length - 1),
            };
          }),
          notes: [
            "곡선은 전 만기가 공통으로 관측된 날짜만 사용합니다. 1개월·1년 전도 그 이전의 가장 가까운 공통 관측일이며 실제 날짜를 함께 표시합니다.",
            "백분위는 저장된 전체 표본에서 현재값 이하 관측 비율입니다. ICE OAS는 FRED 공개 범위가 약 3년이라 장기 스프레드(Baa, 1986년 이후 일별)와 백분위를 같은 위험 수준으로 읽으면 안 됩니다.",
            "NFCI 신용 하위지수는 주간 지수(양수=긴축)로 스프레드(%p)와 단위가 다릅니다. 서로 다른 지표를 연결해 하나의 시리즈로 만들지 않습니다.",
          ],
        };
      },
    }),
  };
}
