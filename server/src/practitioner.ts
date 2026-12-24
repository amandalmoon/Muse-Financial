// Practitioner analysis layer (2026-12-17): the calculations a working
// analyst runs on the data this terminal can actually obtain —
// stored Nasdaq daily OHLCV for ~503 constituents + ETFs, SEC XBRL
// Company Facts (normalized in history.ts, incl. the practitioner
// concept expansion: D&A, interest, current assets/liabilities,
// working capital, debt components, leases, dividends, buybacks),
// and FRED/BEA/BLS indicator observations.
//
// Two actions:
// - getPractitionerStock: risk-adjusted performance vs a benchmark
//   (beta/alpha/tracking error/information ratio/up-down capture,
//   Sharpe/Sortino/Calmar with the 3-month T-bill as risk-free,
//   historical VaR/CVaR, skew/kurtosis), technicals (SMA/EMA/MACD/
//   RSI/ATR/Bollinger/stochastic/OBV/VWAP/relative strength),
//   TTM valuation & quality (P/S, P/E, EV/Sales, EV/EBITDA approx,
//   FCF/shareholder yield, DuPont ROE, ROIC, interest coverage,
//   liquidity, cash-conversion cycle, accruals), sector peer
//   medians/percentiles, comps regressions, characteristic profile,
//   beta-implied stress scenarios and DCF/position-sizing inputs.
// - getPractitionerMarket: breadth history (advance/decline,
//   % above 50/200-day, McClellan oscillator/summation, TRIN,
//   52-week highs/lows), monthly-rebalanced characteristic factor
//   quintiles (12-1 momentum, 1-month reversal, low volatility,
//   low beta, liquidity) with turnover, cross-asset correlations,
//   yield-curve forwards/curvature, credit gaps and equity betas,
//   inflation momentum, Sahm rule, labor momentum and financial-
//   conditions z-scores.
//
// Honesty rules match the rest of the terminal: dividend-excluded
// price returns (labeled), current-constituent survivorship bias
// (labeled), financials only from filings filed on/before the price
// as-of date, missing inputs stay null and are listed — never
// estimated. Forward P/E, dividend-adjusted total return, options
// IV and short interest have no obtainable source here and are
// named as unavailable instead of being synthesized.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
FINANCIAL_METRICS,
normalizeMetric,
type NormalizedMetric,
type NormalizedValue,
} from "./history";
import { classifyGradeWithFallback, marketCapSourceLabelKo, medianDollarVolume60 } from "./universe";
import { getOrComputeSnapshot, practitionerMarketFingerprint } from "./snapshot-cache";
import { loadFacts } from "./financials-store";
import {
FUNDAMENTAL_BANDS,
bandCheck,
combineGates,
denominatorChecks,
gateCounts,
gateFrom,
gateSchema,
isFlagged,
isQuarantined,
periodSpreadCheck,
revenueContinuityChecks,
stalenessCheck,
type GateCheck,
type GateResult,
} from "./plausibility";
import { factorLongShortStats, quintileFormation } from "./finance-math";

const num = () => z.number().nullable();

// ---------------------------------------------------------------- math

export function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}
export /** Geometric annualized return (%) from monthly returns. */
function geoAnnMonthly(rets: number[]): number | null {
  if (rets.length === 0) return null;
  const growth = rets.reduce((g, r) => g * (1 + r), 1);
  return growth > 0 ? (growth ** (12 / rets.length) - 1) * 100 : null;
}

function stdev(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs) ?? 0;
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1));
}
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  const lo = sorted[mid - 1] ?? hi;
  return sorted.length % 2 === 1 ? hi : (lo + hi) / 2;
}
export function quantile(xs: number[], q: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return a + (b - a) * (pos - lo);
}
export function percentileRank(xs: number[], value: number): number | null {
  if (xs.length === 0) return null;
  return (xs.filter((v) => v <= value).length / xs.length) * 100;
}
export function correlation(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 10) return null;
  const ma = mean(a.slice(0, n)) ?? 0;
  const mb = mean(b.slice(0, n)) ?? 0;
  let cov = 0; let va = 0; let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] ?? 0) - ma;
    const db = (b[i] ?? 0) - mb;
    cov += da * db; va += da * da; vb += db * db;
  }
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : null;
}
/** OLS y = alpha + beta*x with R². */
export function regression(y: number[], x: number[]):
  { alpha: number; beta: number; r2: number | null; n: number } | null {
  const n = Math.min(y.length, x.length);
  if (n < 10) return null;
  const mx = mean(x.slice(0, n)) ?? 0;
  const my = mean(y.slice(0, n)) ?? 0;
  let cov = 0; let vx = 0; let vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (x[i] ?? 0) - mx;
    const dy = (y[i] ?? 0) - my;
    cov += dx * dy; vx += dx * dx; vy += dy * dy;
  }
  if (vx <= 0) return null;
  const beta = cov / vx;
  return {
    alpha: my - beta * mx,
    beta,
    r2: vy > 0 ? (cov * cov) / (vx * vy) : null,
    n,
  };
}

export interface RiskStats {
  sample: number;
  annReturnPct: number | null;
  annVolPct: number | null;
  sharpe: number | null;
  sortino: number | null;
  beta: number | null;
  alphaAnnPct: number | null;
  r2: number | null;
  correlation: number | null;
  trackingErrorPct: number | null;
  informationRatio: number | null;
  upCapturePct: number | null;
  downCapturePct: number | null;
  maxDrawdownPct: number | null;
  calmar: number | null;
  var95Pct: number | null;
  cvar95Pct: number | null;
  var99Pct: number | null;
  skewness: number | null;
  excessKurtosis: number | null;
  bestDayPct: number | null;
  worstDayPct: number | null;
  hitRatePct: number | null;
}

/** Daily simple returns (fractions). rfDaily is the daily risk-free
 * fraction aligned per return; benchmark may be empty (then market-
 * relative fields stay null). */
export function riskStats(
  asset: number[],
  benchmark: number[],
  rfDaily: number[],
  opts?: { calmarWindow?: boolean },
): RiskStats {
  const n = asset.length;
  const empty: RiskStats = {
    sample: n, annReturnPct: null, annVolPct: null, sharpe: null,
    sortino: null, beta: null, alphaAnnPct: null, r2: null,
    correlation: null, trackingErrorPct: null, informationRatio: null,
    upCapturePct: null, downCapturePct: null, maxDrawdownPct: null,
    calmar: null, var95Pct: null, cvar95Pct: null, var99Pct: null,
    skewness: null, excessKurtosis: null, bestDayPct: null,
    worstDayPct: null, hitRatePct: null,
  };
  if (n < 20) return empty;
  const excess = asset.map((r, i) => r - (rfDaily[i] ?? 0));
  const growth = asset.reduce((g, r) => g * (1 + r), 1);
  const annReturnPct = growth > 0 ? (growth ** (252 / n) - 1) * 100 : null;
  const sd = stdev(asset);
  const annVolPct = sd !== null ? sd * Math.sqrt(252) * 100 : null;
  const exMean = mean(excess) ?? 0;
  const exSd = stdev(excess);
  const sharpe = exSd !== null && exSd > 0
    ? (exMean / exSd) * Math.sqrt(252) : null;
  const downside = Math.sqrt(
    excess.reduce((s, r) => s + Math.min(r, 0) ** 2, 0) / n,
  );
  const sortino = downside > 0
    ? (exMean * 252) / (downside * Math.sqrt(252)) : null;
  let level = 1; let peak = 1; let worst = 0;
  for (const r of asset) {
    level *= 1 + r;
    peak = Math.max(peak, level);
    worst = Math.min(worst, level / peak - 1);
  }
  const maxDrawdownPct = worst * 100;
  const losses = asset.map((r) => -r * 100);
  const var95 = quantile(losses, 0.95);
  const tail = var95 !== null ? losses.filter((l) => l >= var95) : [];
  const m = mean(asset) ?? 0;
  const m2 = asset.reduce((s, r) => s + (r - m) ** 2, 0) / n;
  const m3 = asset.reduce((s, r) => s + (r - m) ** 3, 0) / n;
  const m4 = asset.reduce((s, r) => s + (r - m) ** 4, 0) / n;
  const out: RiskStats = {
    ...empty,
    annReturnPct,
    annVolPct,
    sharpe,
    sortino,
    maxDrawdownPct,
    // Calmar is defined on a 3-year window only; shorter windows
    // (and a 3-year window without 756 trading days) stay null.
    calmar: opts?.calmarWindow === true && n >= 756
      && annReturnPct !== null && maxDrawdownPct < 0
      ? annReturnPct / Math.abs(maxDrawdownPct) : null,
    var95Pct: var95,
    cvar95Pct: tail.length > 0 ? mean(tail) : null,
    var99Pct: quantile(losses, 0.99),
    skewness: m2 > 0 ? m3 / m2 ** 1.5 : null,
    excessKurtosis: m2 > 0 ? m4 / m2 ** 2 - 3 : null,
    bestDayPct: Math.max(...asset) * 100,
    worstDayPct: Math.min(...asset) * 100,
    hitRatePct: (asset.filter((r) => r > 0).length / n) * 100,
  };
  if (benchmark.length === n) {
    const benchExcess = benchmark.map((r, i) => r - (rfDaily[i] ?? 0));
    const reg = regression(excess, benchExcess);
    if (reg) {
      out.beta = reg.beta;
      // Arithmetic annualization (daily intercept x 252), unified
      // with the portfolio alpha definition.
      out.alphaAnnPct = reg.alpha * 252 * 100;
      out.r2 = reg.r2;
    }
    out.correlation = correlation(asset, benchmark);
    const active = asset.map((r, i) => r - (benchmark[i] ?? 0));
    const teSd = stdev(active);
    out.trackingErrorPct = teSd !== null ? teSd * Math.sqrt(252) * 100 : null;
    out.informationRatio = teSd !== null && teSd > 0
      ? ((mean(active) ?? 0) / teSd) * Math.sqrt(252) : null;
    const upA: number[] = []; const upB: number[] = [];
    const dnA: number[] = []; const dnB: number[] = [];
    for (let i = 0; i < n; i++) {
      const b = benchmark[i] ?? 0;
      if (b > 0) { upA.push(asset[i] ?? 0); upB.push(b); }
      if (b < 0) { dnA.push(asset[i] ?? 0); dnB.push(b); }
    }
    // Geometric capture (Morningstar-style): annualized compounded
    // return on benchmark up/down days, asset over benchmark.
    const geoAnn = (rets: number[]): number | null => {
      if (rets.length === 0) return null;
      const growth = rets.reduce((g, r) => g * (1 + r), 1);
      return growth > 0 ? growth ** (252 / rets.length) - 1 : null;
    };
    const upGeoA = geoAnn(upA); const upGeoB = geoAnn(upB);
    const dnGeoA = geoAnn(dnA); const dnGeoB = geoAnn(dnB);
    out.upCapturePct = upGeoA !== null && upGeoB !== null && upGeoB !== 0
      ? (upGeoA / upGeoB) * 100 : null;
    out.downCapturePct = dnGeoA !== null && dnGeoB !== null && dnGeoB !== 0
      ? (dnGeoA / dnGeoB) * 100 : null;
  }
  return out;
}

// ---------------------------------------------------------------- data

export interface Bar {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  volume: number | null;
}

export async function loadBars(
  ctx: Ctx,
  symbols: string[],
  sinceDate: string | null,
): Promise<Map<string, Bar[]>> {
  const map = new Map<string, Bar[]>();
  if (symbols.length === 0) return map;
  const db = ctx.db<typeof schema>();
  const rows = await db.select({
    symbol: schema.priceHistoryCanonical.symbol,
    date: schema.priceHistoryCanonical.date,
    open: schema.priceHistoryCanonical.open,
    high: schema.priceHistoryCanonical.high,
    low: schema.priceHistoryCanonical.low,
    close: schema.priceHistoryCanonical.close,
    volume: schema.priceHistoryCanonical.volume,
  }).from(schema.priceHistoryCanonical)
    .where(sinceDate
      ? sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join(symbols.map((s) => sql`${s}`), sql`, `)}) AND ${schema.priceHistoryCanonical.date} >= ${sinceDate}`
      : inArray(schema.priceHistoryCanonical.symbol, symbols))
    .orderBy(schema.priceHistoryCanonical.symbol, schema.priceHistoryCanonical.date);
  for (const r of rows) {
    const list = map.get(r.symbol) ?? [];
    list.push({
      date: r.date, open: r.open, high: r.high, low: r.low,
      close: r.close, volume: r.volume,
    });
    map.set(r.symbol, list);
  }
  return map;
}

interface Obs { date: string; value: number }

async function loadIndicators(
  ctx: Ctx,
  ids: string[],
  sinceDate: string,
): Promise<Map<string, Obs[]>> {
  const map = new Map<string, Obs[]>();
  if (ids.length === 0) return map;
  const rows = await ctx.db<typeof schema>().select({
    seriesPk: schema.indicatorObservations.seriesPk,
    periodDate: schema.indicatorObservations.periodDate,
    value: schema.indicatorObservations.value,
  }).from(schema.indicatorObservations)
    .where(sql`${schema.indicatorObservations.seriesPk} IN (${sql.join(ids.map((s) => sql`${s}`), sql`, `)}) AND ${schema.indicatorObservations.periodDate} >= ${sinceDate}`)
    .orderBy(schema.indicatorObservations.seriesPk, schema.indicatorObservations.periodDate);
  for (const r of rows) {
    const list = map.get(r.seriesPk) ?? [];
    list.push({ date: r.periodDate, value: r.value });
    map.set(r.seriesPk, list);
  }
  return map;
}

function shiftDate(date: string, days: number): string {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + days * 86400000)
    .toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}
/** Last observation on/before date (points sorted ascending). */
function valueOnOrBefore(points: Obs[], date: string): Obs | null {
  let best: Obs | null = null;
  for (const p of points) {
    if (p.date <= date) best = p;
    else break;
  }
  return best;
}

/** Aligned daily simple returns on common trading dates. Pairs whose
 * calendar gap exceeds 10 days are skipped (suspension / missing
 * history would otherwise masquerade as a one-day move). */
function alignedReturns(
  asset: Bar[],
  benchmark: Bar[],
): { dates: string[]; asset: number[]; benchmark: number[] } {
  const benchBy = new Map(benchmark.map((b) => [b.date, b.close]));
  const common = asset.filter((b) => benchBy.has(b.date));
  const dates: string[] = [];
  const aRet: number[] = [];
  const bRet: number[] = [];
  for (let i = 1; i < common.length; i++) {
    const prev = common[i - 1];
    const cur = common[i];
    if (!prev || !cur) continue;
    if (daysBetween(prev.date, cur.date) > 10) continue;
    const prevB = benchBy.get(prev.date) ?? 0;
    const curB = benchBy.get(cur.date) ?? 0;
    if (prev.close <= 0 || prevB <= 0) continue;
    dates.push(cur.date);
    aRet.push(cur.close / prev.close - 1);
    bRet.push(curB / prevB - 1);
  }
  return { dates, asset: aRet, benchmark: bRet };
}

function dailyReturns(bars: Bar[]): { dates: string[]; rets: number[] } {
  const dates: string[] = [];
  const rets: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1];
    const cur = bars[i];
    if (!prev || !cur || prev.close <= 0) continue;
    if (daysBetween(prev.date, cur.date) > 10) continue;
    dates.push(cur.date);
    rets.push(cur.close / prev.close - 1);
  }
  return { dates, rets };
}

// ---------------------------------------------------------------- technicals

function smaSeries(closes: number[], window: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i] ?? 0;
    if (i >= window) sum -= closes[i - window] ?? 0;
    out.push(i >= window - 1 ? sum / window : null);
  }
  return out;
}
function emaSeries(values: number[], window: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < window) return out;
  const k = 2 / (window + 1);
  let ema = mean(values.slice(0, window)) ?? 0;
  out[window - 1] = ema;
  for (let i = window; i < values.length; i++) {
    ema = (values[i] ?? 0) * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}
/** Wilder RSI. */
function rsiSeries(closes: number[], window = 14): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= window) return out;
  let gain = 0; let loss = 0;
  for (let i = 1; i <= window; i++) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= window; loss /= window;
  const rsi = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[window] = rsi();
  for (let i = window + 1; i < closes.length; i++) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    gain = (gain * (window - 1) + Math.max(d, 0)) / window;
    loss = (loss * (window - 1) + Math.max(-d, 0)) / window;
    out[i] = rsi();
  }
  return out;
}
/** Wilder ATR; null where OHLC is incomplete. */
function atrSeries(bars: Bar[], window = 14): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  const trs: (number | null)[] = bars.map((b, i) => {
    if (b.high === null || b.low === null) return null;
    const prevClose = i > 0 ? bars[i - 1]?.close : undefined;
    if (prevClose === undefined) return b.high - b.low;
    return Math.max(
      b.high - b.low,
      Math.abs(b.high - prevClose),
      Math.abs(b.low - prevClose),
    );
  });
  let atr: number | null = null;
  for (let i = 0; i < bars.length; i++) {
    const tr = trs[i];
    if (tr === null || tr === undefined) { atr = null; continue; }
    if (atr === null) {
      const seed = trs.slice(Math.max(0, i - window + 1), i + 1);
      if (seed.length === window && seed.every((v) => v !== null)) {
        atr = mean(seed.filter((v): v is number => v !== null));
      }
    } else {
      atr = (atr * (window - 1) + tr) / window;
    }
    out[i] = atr;
  }
  return out;
}

interface Technicals {
  sma20: number | null; sma50: number | null; sma200: number | null;
  distSma50Pct: number | null; distSma200Pct: number | null;
  goldenCross: boolean | null;
  ema12: number | null; ema26: number | null;
  macd: number | null; macdSignal: number | null; macdHist: number | null;
  rsi14: number | null;
  atr14: number | null; atrPct: number | null;
  bollUpper: number | null; bollMid: number | null; bollLower: number | null;
  bollPctB: number | null; bollBandwidthPct: number | null;
  stochK: number | null; stochD: number | null;
  obvSlope20: number | null;
  vwap20: number | null; vwap60: number | null;
  volumeRatio20v60: number | null;
  high52w: number | null; low52w: number | null;
  distHigh52wPct: number | null; distLow52wPct: number | null;
  returns: { labelKo: string; valuePct: number | null }[];
  relativeStrength: { labelKo: string; valuePct: number | null }[];
  momentum12_1Pct: number | null;
}

function computeTechnicals(bars: Bar[], benchmark: Bar[]): Technicals {
  const closes = bars.map((b) => b.close);
  const last = closes[closes.length - 1] ?? null;
  const sma20 = smaSeries(closes, 20);
  const sma50 = smaSeries(closes, 50);
  const sma200 = smaSeries(closes, 200);
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const macdLine: (number | null)[] = closes.map((_, i) => {
    const a = ema12[i]; const b = ema26[i];
    return a !== null && a !== undefined && b !== null && b !== undefined ? a - b : null;
  });
  const macdValues = macdLine.filter((v): v is number => v !== null);
  const signalValues = emaSeries(macdValues, 9);
  const macd = macdLine[macdLine.length - 1] ?? null;
  const macdSignal = signalValues[signalValues.length - 1] ?? null;
  const rsi = rsiSeries(closes, 14);
  const atr = atrSeries(bars, 14);
  const lastAtr = atr[atr.length - 1] ?? null;
  // Bollinger (20, 2σ population).
  let bollUpper: number | null = null;
  let bollMid: number | null = null;
  let bollLower: number | null = null;
  let bollPctB: number | null = null;
  let bollBandwidthPct: number | null = null;
  if (closes.length >= 20 && last !== null) {
    const slice = closes.slice(-20);
    bollMid = mean(slice);
    if (bollMid !== null) {
      const sd = Math.sqrt(
        slice.reduce((s, v) => s + (v - (bollMid ?? 0)) ** 2, 0) / slice.length,
      );
      bollUpper = bollMid + 2 * sd;
      bollLower = bollMid - 2 * sd;
      bollPctB = bollUpper > bollLower
        ? ((last - bollLower) / (bollUpper - bollLower)) * 100 : null;
      bollBandwidthPct = bollMid !== 0
        ? ((bollUpper - bollLower) / bollMid) * 100 : null;
    }
  }
  // Stochastic %K(14) / %D(3).
  const stochKs: (number | null)[] = bars.map((b, i) => {
    if (i < 13) return null;
    const slice = bars.slice(i - 13, i + 1);
    if (slice.some((x) => x.high === null || x.low === null)) return null;
    const hi = Math.max(...slice.map((x) => x.high ?? -Infinity));
    const lo = Math.min(...slice.map((x) => x.low ?? Infinity));
    return hi > lo ? ((b.close - lo) / (hi - lo)) * 100 : null;
  });
  const stochK = stochKs[stochKs.length - 1] ?? null;
  const lastKs = stochKs.slice(-3).filter((v): v is number => v !== null);
  const stochD = lastKs.length === 3 ? mean(lastKs) : null;
  // OBV slope over 20 days, normalized by average daily volume.
  let obvSlope20: number | null = null;
  {
    const obv: number[] = [];
    let acc = 0;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const prev = bars[i - 1];
      if (b && prev && b.volume !== null) {
        acc += Math.sign(b.close - prev.close) * b.volume;
      }
      obv.push(acc);
    }
    const vols = bars.slice(-20)
      .map((b) => b.volume).filter((v): v is number => v !== null && v > 0);
    const avgVol = mean(vols);
    const obvNow = obv[obv.length - 1];
    const obvThen = obv[obv.length - 21];
    if (avgVol !== null && avgVol > 0 && obvNow !== undefined && obvThen !== undefined) {
      obvSlope20 = (obvNow - obvThen) / (20 * avgVol);
    }
  }
  const vwap = (window: number): number | null => {
    const slice = bars.slice(-window);
    let pv = 0; let vol = 0; let days = 0;
    for (const b of slice) {
      if (b.high === null || b.low === null || b.volume === null || b.volume <= 0) continue;
      pv += ((b.high + b.low + b.close) / 3) * b.volume;
      vol += b.volume;
      days++;
    }
    return days >= Math.min(window, 15) && vol > 0 ? pv / vol : null;
  };
  const volAvg = (window: number): number | null => {
    const vols = bars.slice(-window)
      .map((b) => b.volume).filter((v): v is number => v !== null && v > 0);
    return vols.length >= Math.min(window, 15) ? mean(vols) : null;
  };
  const v20 = volAvg(20);
  const v60 = volAvg(60);
  const year = bars.slice(-252);
  const high52w = year.length >= 200 ? Math.max(...year.map((b) => b.high ?? b.close)) : null;
  const low52w = year.length >= 200 ? Math.min(...year.map((b) => b.low ?? b.close)) : null;
  const retBack = (back: number): number | null => {
    const base = closes[closes.length - 1 - back];
    return last !== null && base !== undefined && base > 0
      ? (last / base - 1) * 100 : null;
  };
  const benchCloses = benchmark.map((b) => b.close);
  const benchByDate = new Map(benchmark.map((b) => [b.date, b.close]));
  const relStrength = (back: number): number | null => {
    const idx = bars.length - 1 - back;
    const then = bars[idx];
    const now = bars[bars.length - 1];
    if (!then || !now) return null;
    const benchThen = benchByDate.get(then.date);
    const benchNow = benchByDate.get(now.date);
    if (!benchThen || !benchNow || then.close <= 0 || benchThen <= 0) return null;
    return ((now.close / then.close) / (benchNow / benchThen) - 1) * 100;
  };
  void benchCloses;
  const momBase = closes[closes.length - 1 - 252];
  const momSkip = closes[closes.length - 1 - 21];
  return {
    sma20: sma20[sma20.length - 1] ?? null,
    sma50: sma50[sma50.length - 1] ?? null,
    sma200: sma200[sma200.length - 1] ?? null,
    distSma50Pct: last !== null && sma50[sma50.length - 1]
      ? (last / (sma50[sma50.length - 1] as number) - 1) * 100 : null,
    distSma200Pct: last !== null && sma200[sma200.length - 1]
      ? (last / (sma200[sma200.length - 1] as number) - 1) * 100 : null,
    goldenCross: sma50[sma50.length - 1] !== null && sma50[sma50.length - 1] !== undefined
      && sma200[sma200.length - 1] !== null && sma200[sma200.length - 1] !== undefined
      ? (sma50[sma50.length - 1] as number) > (sma200[sma200.length - 1] as number)
      : null,
    ema12: ema12[ema12.length - 1] ?? null,
    ema26: ema26[ema26.length - 1] ?? null,
    macd,
    macdSignal,
    macdHist: macd !== null && macdSignal !== null ? macd - macdSignal : null,
    rsi14: rsi[rsi.length - 1] ?? null,
    atr14: lastAtr,
    atrPct: lastAtr !== null && last !== null && last > 0
      ? (lastAtr / last) * 100 : null,
    bollUpper, bollMid, bollLower, bollPctB, bollBandwidthPct,
    stochK, stochD,
    obvSlope20,
    vwap20: vwap(20),
    vwap60: vwap(60),
    volumeRatio20v60: v20 !== null && v60 !== null && v60 > 0 ? v20 / v60 : null,
    high52w, low52w,
    distHigh52wPct: last !== null && high52w ? (last / high52w - 1) * 100 : null,
    distLow52wPct: last !== null && low52w ? (last / low52w - 1) * 100 : null,
    returns: [
      { labelKo: "1일", valuePct: retBack(1) },
      { labelKo: "1주", valuePct: retBack(5) },
      { labelKo: "1개월", valuePct: retBack(21) },
      { labelKo: "3개월", valuePct: retBack(63) },
      { labelKo: "6개월", valuePct: retBack(126) },
      { labelKo: "1년", valuePct: retBack(252) },
      { labelKo: "3년", valuePct: retBack(756) },
      { labelKo: "5년", valuePct: retBack(1260) },
    ],
    relativeStrength: [
      { labelKo: "3개월", valuePct: relStrength(63) },
      { labelKo: "6개월", valuePct: relStrength(126) },
      { labelKo: "1년", valuePct: relStrength(252) },
    ],
    momentum12_1Pct: momBase !== undefined && momSkip !== undefined && momBase > 0
      ? (momSkip / momBase - 1) * 100 : null,
  };
}

// ---------------------------------------------------------------- financials

interface Ttm {
  value: number;
  periodEnd: string;
  filed: string;
  basisKo: string;
  conflict: boolean;
}

function durationDays(v: NormalizedValue): number | null {
  return v.periodStart ? daysBetween(v.periodStart, v.periodEnd) + 1 : null;
}

/** Trailing-twelve-month flow: latest annual + current YTD − prior-year
 * YTD when a post-annual interim filing exists; four individual
 * quarters as fallback; latest annual otherwise. Basis is always
 * stated so a stale annual is never dressed up as TTM. */
function ttmOf(metric: NormalizedMetric | undefined): Ttm | null {
  if (!metric) return null;
  const flows = metric.values.filter((v) => v.durationKind !== "instant");
  const annuals = flows.filter((v) => v.durationKind === "annual");
  const annual = annuals[annuals.length - 1] ?? null;
  if (annual) {
    const interim = flows
      .filter((v) => (v.durationKind === "ytd" || v.durationKind === "quarter")
        && v.periodEnd > annual.periodEnd)
      .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
    const current = interim[interim.length - 1] ?? null;
    if (current) {
      const curDur = durationDays(current);
      const priorTarget = shiftDate(current.periodEnd, -365);
      const prior = flows
        .filter((v) => (v.durationKind === "ytd" || v.durationKind === "quarter")
          && Math.abs(daysBetween(priorTarget, v.periodEnd)) <= 50
          && curDur !== null
          && Math.abs((durationDays(v) ?? -999) - curDur) <= 25)
        .sort((a, b) =>
          Math.abs(daysBetween(priorTarget, a.periodEnd))
          - Math.abs(daysBetween(priorTarget, b.periodEnd)))[0] ?? null;
      if (prior) {
        return {
          value: annual.value + current.value - prior.value,
          periodEnd: current.periodEnd,
          filed: [annual.filed, current.filed, prior.filed].sort().at(-1) ?? current.filed,
          basisKo: `TTM (연간 ${annual.periodEnd} + 누적 ${current.periodEnd} − 전년 누적 ${prior.periodEnd})`,
          conflict: annual.conflict || current.conflict || prior.conflict,
        };
      }
    }
    return {
      value: annual.value,
      periodEnd: annual.periodEnd,
      filed: annual.filed,
      basisKo: `최신 연간 ${annual.periodEnd} (TTM 구성 불가 — 연간값)`,
      conflict: annual.conflict,
    };
  }
  const quarters = flows.filter((v) => v.durationKind === "quarter");
  if (quarters.length >= 4) {
    const last4 = quarters.slice(-4);
    const gapsOk = last4.every((v, i) =>
      i === 0 || (daysBetween(last4[i - 1]?.periodEnd ?? v.periodEnd, v.periodEnd) >= 60
        && daysBetween(last4[i - 1]?.periodEnd ?? v.periodEnd, v.periodEnd) <= 130));
    if (gapsOk) {
      const lastQ = last4[last4.length - 1];
      if (lastQ) {
        return {
          value: last4.reduce((s, v) => s + v.value, 0),
          periodEnd: lastQ.periodEnd,
          filed: last4.map((v) => v.filed).sort().at(-1) ?? lastQ.filed,
          basisKo: `TTM (개별 분기 4개 합산, ${lastQ.periodEnd}까지)`,
          conflict: last4.some((v) => v.conflict),
        };
      }
    }
  }
  return null;
}

function instantOf(metric: NormalizedMetric | undefined): NormalizedValue | null {
  return metric?.latestInstant ?? null;
}
function instantNear(
  metric: NormalizedMetric | undefined,
  targetDate: string,
  toleranceDays = 75,
): NormalizedValue | null {
  if (!metric) return null;
  const candidates = metric.values
    .filter((v) => v.durationKind === "instant"
      && Math.abs(daysBetween(targetDate, v.periodEnd)) <= toleranceDays)
    .sort((a, b) =>
      Math.abs(daysBetween(targetDate, a.periodEnd))
      - Math.abs(daysBetween(targetDate, b.periodEnd)));
  return candidates[0] ?? null;
}
/** Average of latest instant and the instant ~1 year earlier. */
function avgInstant(metric: NormalizedMetric | undefined):
  { value: number; basisKo: string } | null {
  const latest = instantOf(metric);
  if (!latest) return null;
  const prior = instantNear(metric, shiftDate(latest.periodEnd, -365));
  if (prior && prior.periodEnd !== latest.periodEnd) {
    return {
      value: (latest.value + prior.value) / 2,
      basisKo: `평균 잔액 (${prior.periodEnd}·${latest.periodEnd})`,
    };
  }
  return { value: latest.value, basisKo: `기말 잔액 ${latest.periodEnd} (전년 잔액 없음)` };
}

function annualGrowth(
  metric: NormalizedMetric | undefined,
  years: number,
): number | null {
  if (!metric) return null;
  const annuals = metric.annualHistory;
  const last = annuals[annuals.length - 1] ?? null;
  if (!last || last.value <= 0) return null;
  const target = shiftDate(last.periodEnd, -365 * years);
  const prior = annuals
    .filter((v) => Math.abs(daysBetween(target, v.periodEnd)) <= 75 && v.value > 0)
    .sort((a, b) =>
      Math.abs(daysBetween(target, a.periodEnd))
      - Math.abs(daysBetween(target, b.periodEnd)))[0] ?? null;
  if (!prior) return null;
  const spanYears = daysBetween(prior.periodEnd, last.periodEnd) / 365.25;
  if (spanYears <= 0) return null;
  return ((last.value / prior.value) ** (1 / spanYears) - 1) * 100;
}

export interface FundamentalSet {
  values: Record<string, number | null>;
  /** Plausibility gate per metric key (정상/주의/격리 + 사유). */
  gates: Record<string, GateResult>;
  basis: Record<string, string>;
  finPeriodEnd: string | null;
  finFiled: string | null;
  conflictCount: number;
  fcfTtm: number | null;
  /** FCFF = FCF + after-tax interest; null when interest/tax unknown. */
  fcffTtm: number | null;
  minorityInterest: number | null;
  dilutedShares: number | null;
  netDebt: number | null;
  enterpriseValue: number | null;
  revenueTtm: number | null;
}

const div = (a: number | null, b: number | null): number | null =>
  a !== null && b !== null && b !== 0 ? a / b : null;
const pct = (a: number | null, b: number | null): number | null => {
  const r = div(a, b);
  return r === null ? null : r * 100;
};

/** Valuation + quality ratios from normalized metrics. cap/price may
 * be null (peer without vendor cap) — dependent ratios stay null. */
function computeFundamentals(
  metrics: Map<string, NormalizedMetric>,
  marketCap: number | null,
  price: number | null,
  asOf: string,
): FundamentalSet {
  const ttm = (id: string) => ttmOf(metrics.get(id));
  const inst = (id: string) => instantOf(metrics.get(id))?.value ?? null;
  const instEnd = (id: string) => instantOf(metrics.get(id))?.periodEnd ?? null;
  const revenue = ttm("revenue");
  const gross = ttm("gross_profit");
  const operating = ttm("operating_income");
  const net = ttm("net_income");
  const eps = ttm("eps_diluted");
  const dna = ttm("depreciation_amortization");
  const interest = ttm("interest_expense");
  const pretax = ttm("pretax_income");
  const tax = ttm("income_tax");
  const ocf = ttm("operating_cash_flow");
  const capexProd = ttm("capex_productive");
  const capexPpe = ttm("capex_ppe");
  // Capex definition must match the OCF period end; productive-assets
  // capex wins when both cover the same TTM end.
  const capex = ocf && capexProd && capexProd.periodEnd === ocf.periodEnd
    ? capexProd
    : ocf && capexPpe && capexPpe.periodEnd === ocf.periodEnd
      ? capexPpe
      : capexProd ?? capexPpe;
  const sbc = ttm("share_based_comp");
  const rd = ttm("rd_expense");
  const dividendsCommon = ttm("dividends_paid");
  const dividendsTotal = ttm("total_dividends_paid");
  const dividends = dividendsCommon ?? dividendsTotal;
  const buybacks = ttm("share_repurchases");
  const fcf = ocf && capex && ocf.periodEnd === capex.periodEnd
    ? ocf.value - capex.value : null;
  const ebitda = operating && dna && operating.periodEnd === dna.periodEnd
    ? operating.value + dna.value : null;

  const equity = inst("equity");
  const assets = inst("assets");
  const liabilities = inst("liabilities");
  const cash = inst("cash");
  const stInvest = inst("short_term_investments");
  const cashLike = cash !== null ? cash + (stInvest ?? 0) : null;
  const ltTotal = inst("long_term_debt_total");
  const ltNoncurrent = inst("long_term_debt_noncurrent");
  const ltCurrent = inst("long_term_debt_current");
  const debtCurrent = inst("debt_current");
  const stBorrow = inst("short_term_borrowings");
  // Debt without double-counting the current portion: LT total already
  // includes it; DebtCurrent includes it too.
  let debt: number | null = null;
  let debtComplete = true;
  let debtBasis = "차입금 구성요소 없음";
  if (ltTotal !== null) {
    debt = ltTotal + (stBorrow ?? 0);
    debtBasis = stBorrow !== null
      ? "장기차입금 총계(유동성 포함)+단기차입금" : "장기차입금 총계(유동성 포함)";
  } else if (ltNoncurrent !== null) {
    const currentPart = debtCurrent ?? ((ltCurrent ?? 0) + (stBorrow ?? 0));
    debt = ltNoncurrent + currentPart;
    debtBasis = debtCurrent !== null
      ? "장기차입금 비유동+유동성 차입금 총계" : "장기차입금 비유동+유동성 대체분·단기차입금";
  } else if (debtCurrent !== null || stBorrow !== null) {
    // Only the current portion is tagged (e.g. a successor entity with
    // short filing history). Using it as total debt would fabricate a
    // low-leverage picture, so debt-dependent ratios stay null.
    debt = debtCurrent ?? stBorrow;
    debtComplete = false;
    debtBasis = "유동성 차입금만 확인됨 (장기차입금 없음) — 순차입금·EV·차입금 비율 계산 보류";
  }
  const opLease = inst("operating_lease_liability");
  const finLease = inst("finance_lease_liability");
  const leases = opLease !== null || finLease !== null
    ? (opLease ?? 0) + (finLease ?? 0) : null;
  const minority = inst("minority_interest");
  const netDebt = debt !== null && debtComplete && cashLike !== null
    ? debt + (leases ?? 0) - cashLike : null;
  const enterpriseValue = marketCap !== null && netDebt !== null
    ? marketCap + netDebt + (minority ?? 0) : null;

  const avgEquity = avgInstant(metrics.get("equity"));
  const avgAssets = avgInstant(metrics.get("assets"));
  const currentAssets = inst("current_assets");
  const currentLiabilities = inst("current_liabilities");
  const inventory = inst("inventory");
  const receivables = inst("receivables");
  const payables = inst("payables");
  const cost = ttm("cost_of_revenue");
  const goodwill = inst("goodwill");
  const intangibles = inst("intangible_assets");
  const tangibleBook = equity !== null
    ? equity - (goodwill ?? 0) - (intangibles ?? 0) : null;
  const taxRate = pretax && tax && pretax.value > 0
    ? tax.value / pretax.value : null;
  const nopat = operating && taxRate !== null && taxRate >= -0.5 && taxRate <= 0.6
    ? operating.value * (1 - taxRate) : null;
  // ROIC denominator is average invested capital (latest + ~1y prior
  // balance averaged per component), matching the TTM NOPAT flow.
  const avgInst = (id: string) => avgInstant(metrics.get(id))?.value ?? null;
  const avgCash = avgInst("cash");
  const avgCashLike = avgCash !== null
    ? avgCash + (avgInst("short_term_investments") ?? 0) : null;
  const avgLtTotal = avgInst("long_term_debt_total");
  const avgLtNoncurrent = avgInst("long_term_debt_noncurrent");
  const avgDebtCurrent = avgInst("debt_current");
  const avgStBorrow = avgInst("short_term_borrowings");
  let avgDebt: number | null = null;
  if (avgLtTotal !== null) avgDebt = avgLtTotal + (avgStBorrow ?? 0);
  else if (avgLtNoncurrent !== null) {
    avgDebt = avgLtNoncurrent
      + (avgDebtCurrent ?? ((avgInst("long_term_debt_current") ?? 0) + (avgStBorrow ?? 0)));
  }
  const avgOpLease = avgInst("operating_lease_liability");
  const avgFinLease = avgInst("finance_lease_liability");
  const avgLeases = avgOpLease !== null || avgFinLease !== null
    ? (avgOpLease ?? 0) + (avgFinLease ?? 0) : null;
  const avgNetDebt = avgDebt !== null && avgCashLike !== null
    ? avgDebt + (avgLeases ?? 0) - avgCashLike : null;
  const avgMinority = avgInst("minority_interest");
  const investedCapital = avgEquity !== null && avgNetDebt !== null
    ? avgEquity.value + avgNetDebt + (avgMinority ?? 0) : null;
  const shareholderReturn = dividends !== null || buybacks !== null
    ? (dividends?.value ?? 0) + (buybacks?.value ?? 0) : null;

  const values: Record<string, number | null> = {
    psTtm: div(marketCap, revenue?.value ?? null),
    peTtm: price !== null && eps && eps.value > 0 ? price / eps.value : null,
    earningsYieldPct: price !== null && eps && price > 0
      ? (eps.value / price) * 100 : null,
    pb: div(marketCap, equity),
    ptbv: tangibleBook !== null && tangibleBook > 0
      ? div(marketCap, tangibleBook) : null,
    evSales: div(enterpriseValue, revenue?.value ?? null),
    evEbitda: ebitda !== null && ebitda > 0
      ? div(enterpriseValue, ebitda) : null,
    evOperatingIncome: operating && operating.value > 0
      ? div(enterpriseValue, operating.value) : null,
    fcfYieldPct: pct(fcf, marketCap),
    dividendYieldPct: dividends ? pct(dividends.value, marketCap) : null,
    buybackYieldPct: buybacks ? pct(buybacks.value, marketCap) : null,
    shareholderYieldPct: pct(shareholderReturn, marketCap),
    grossMarginPct: revenue && gross && gross.periodEnd === revenue.periodEnd
      ? pct(gross.value, revenue.value) : null,
    operatingMarginPct: revenue && operating && operating.periodEnd === revenue.periodEnd
      ? pct(operating.value, revenue.value) : null,
    netMarginPct: revenue && net && net.periodEnd === revenue.periodEnd
      ? pct(net.value, revenue.value) : null,
    ebitdaMarginPct: revenue && ebitda !== null && operating?.periodEnd === revenue.periodEnd
      ? pct(ebitda, revenue.value) : null,
    fcfMarginPct: revenue && fcf !== null && ocf?.periodEnd === revenue.periodEnd
      ? pct(fcf, revenue.value) : null,
    ocfMarginPct: revenue && ocf && ocf.periodEnd === revenue.periodEnd
      ? pct(ocf.value, revenue.value) : null,
    capexIntensityPct: revenue && capex && capex.periodEnd === revenue.periodEnd
      ? pct(capex.value, revenue.value) : null,
    sbcRevenuePct: revenue && sbc && sbc.periodEnd === revenue.periodEnd
      ? pct(sbc.value, revenue.value) : null,
    rdRevenuePct: revenue && rd && rd.periodEnd === revenue.periodEnd
      ? pct(rd.value, revenue.value) : null,
    roePct: pct(net?.value ?? null, avgEquity?.value ?? null),
    roaPct: pct(net?.value ?? null, avgAssets?.value ?? null),
    roicPct: pct(nopat, investedCapital),
    assetTurnover: div(revenue?.value ?? null, avgAssets?.value ?? null),
    equityMultiplier: div(avgAssets?.value ?? null, avgEquity?.value ?? null),
    interestCoverage: interest && interest.value > 0 && operating
      ? operating.value / interest.value : null,
    ebitdaInterestCoverage: interest && interest.value > 0 && ebitda !== null
      ? ebitda / interest.value : null,
    netDebtEbitda: ebitda !== null && ebitda > 0
      ? div(netDebt, ebitda) : null,
    debtAssetsPct: debtComplete ? pct(debt, assets) : null,
    liabilitiesAssetsPct: pct(liabilities, assets),
    currentRatio: div(currentAssets, currentLiabilities),
    quickRatio: currentAssets !== null && currentLiabilities
      ? (currentAssets - (inventory ?? 0)) / currentLiabilities : null,
    cashAssetsPct: pct(cashLike, assets),
    dsoDays: revenue && receivables !== null && revenue.value > 0
      ? (receivables / revenue.value) * 365 : null,
    dioDays: cost && inventory !== null && cost.value > 0
      ? (inventory / cost.value) * 365 : null,
    dpoDays: cost && payables !== null && cost.value > 0
      ? (payables / cost.value) * 365 : null,
    cashConversionPct: net && ocf && net.periodEnd === ocf.periodEnd && net.value !== 0
      ? pct(ocf.value, net.value) : null,
    accrualRatioPct: net && ocf && net.periodEnd === ocf.periodEnd
      ? pct(net.value - ocf.value, avgAssets?.value ?? null) : null,
    revenueGrowth1yPct: annualGrowth(metrics.get("revenue"), 1),
    revenueCagr3yPct: annualGrowth(metrics.get("revenue"), 3),
    revenueCagr5yPct: annualGrowth(metrics.get("revenue"), 5),
    epsGrowth1yPct: annualGrowth(metrics.get("eps_diluted"), 1),
    effectiveTaxRatePct: taxRate !== null ? taxRate * 100 : null,
  };
  values.cccDays = values.dsoDays !== null && values.dsoDays !== undefined
    && values.dioDays !== null && values.dioDays !== undefined
    && values.dpoDays !== null && values.dpoDays !== undefined
    ? values.dsoDays + values.dioDays - values.dpoDays : null;

  // --- Plausibility gate (P0-1) -------------------------------------
  // Every metric gets 정상/주의/격리 + Korean reasons. Values are
  // returned as computed; the gate only controls whether a value may
  // enter percentiles, comps, aggregates and rankings downstream.
  const revenueAnnuals = (metrics.get("revenue")?.annualHistory ?? [])
    .map((v) => ({ value: v.value, periodEnd: v.periodEnd }));
  const revenueChecks = revenueContinuityChecks(revenue?.value ?? null, revenueAnnuals);
  const revenueDenominatorKeys = new Set([
    "psTtm", "evSales", "grossMarginPct", "operatingMarginPct",
    "ebitdaMarginPct", "netMarginPct", "fcfMarginPct", "ocfMarginPct",
    "capexIntensityPct", "sbcRevenuePct", "rdRevenuePct",
    "assetTurnover", "dsoDays",
  ]);
  const equityDenominatorKeys = new Set(["pb", "roePct", "equityMultiplier"]);
  const assetsDenominatorKeys = new Set([
    "roaPct", "debtAssetsPct", "liabilitiesAssetsPct", "cashAssetsPct",
    "accrualRatioPct",
  ]);
  const capDenominatorKeys = new Set([
    "fcfYieldPct", "dividendYieldPct", "buybackYieldPct",
    "shareholderYieldPct", "earningsYieldPct",
  ]);
  // Latest input period end per key, for the staleness check.
  const periodEndFor = (key: string): string | null => {
    if (revenueDenominatorKeys.has(key)) return revenue?.periodEnd ?? null;
    if (key === "roePct" || key === "roaPct" || key === "cashConversionPct"
      || key === "accrualRatioPct") return net?.periodEnd ?? null;
    if (key === "peTtm" || key === "earningsYieldPct" || key === "epsGrowth1yPct") {
      return eps?.periodEnd ?? null;
    }
    if (key.startsWith("revenueGrowth") || key.startsWith("revenueCagr")) {
      return revenueAnnuals[revenueAnnuals.length - 1]?.periodEnd ?? null;
    }
    if (equityDenominatorKeys.has(key) || key === "ptbv") return instEnd("equity");
    if (assetsDenominatorKeys.has(key)) return instEnd("assets");
    if (key === "currentRatio" || key === "quickRatio") return instEnd("current_assets");
    if (key === "dioDays" || key === "dpoDays" || key === "cccDays") {
      return cost?.periodEnd ?? null;
    }
    return [revenue, operating, net, ocf]
      .map((v) => v?.periodEnd ?? null)
      .filter((d): d is string => d !== null)
      .sort().at(-1) ?? instEnd("assets");
  };
  const gates: Record<string, GateResult> = {};
  for (const def of FUNDAMENTAL_DEFS) {
    const key = def.key;
    const value = values[key] ?? null;
    if (value === null) {
      // Missing stays missing (never zero-filled); no value, no gate.
      gates[key] = gateFrom([]);
      continue;
    }
    const checks: (GateCheck | null)[] = [
      bandCheck(value, def.labelKo, FUNDAMENTAL_BANDS[key] ?? { unitKo: def.unit, aboveReasonKo: "극단값입니다" }),
      stalenessCheck(periodEndFor(key), asOf),
    ];
    if (revenueDenominatorKeys.has(key)) checks.push(...revenueChecks);
    if (equityDenominatorKeys.has(key)) {
      checks.push(...denominatorChecks(
        key === "pb" ? equity : avgEquity?.value ?? null,
        "자본", avgAssets?.value ?? assets, "총자산",
      ));
    }
    if (assetsDenominatorKeys.has(key)) {
      checks.push(...denominatorChecks(
        key === "roaPct" || key === "accrualRatioPct" ? avgAssets?.value ?? null : assets,
        "총자산", marketCap, "시가총액",
      ));
    }
    if (capDenominatorKeys.has(key) && marketCap !== null && marketCap <= 0) {
      checks.push({
        level: "quarantined",
        reason: "분모인 시가총액이 0 이하라 수익률을 해석할 수 없습니다",
      });
    }
    if (key === "roePct") {
      checks.push(periodSpreadCheck([net?.periodEnd ?? null, instEnd("equity")], "순이익·자본 기간말"));
    }
    if (key === "roicPct") {
      checks.push(...denominatorChecks(investedCapital, "투하자본", assets, "총자산"));
    }
    if (key === "liabilitiesAssetsPct" && liabilities === 0) {
      checks.push({
        level: "quarantined",
        reason: "총부채가 정확히 0으로 잡혀 부채비율 0%는 부채 개념 결측이 0으로 표시된 것으로 보입니다",
      });
    }
    if (key === "debtAssetsPct" && debt === 0 && interest !== null && interest.value > 0) {
      checks.push({
        level: "caution",
        reason: "차입금이 0인데 이자비용이 있어 차입금 개념 누락을 확인해야 합니다",
      });
    }
    if ((key === "evSales" || key === "evEbitda" || key === "evOperatingIncome")
      && enterpriseValue !== null && enterpriseValue <= 0) {
      checks.push({
        level: "quarantined",
        reason: "기업가치가 0 이하라 EV 배수를 해석할 수 없습니다",
      });
    }
    gates[key] = gateFrom(checks);
  }

  const revenueMetric = metrics.get("revenue");
  const basis: Record<string, string> = {
    revenue: revenue?.basisKo ?? (revenueMetric && revenueMetric.values.length > 0
      ? "TTM 구성 불가 — 연간 이력이 부족해 누적값만 있습니다 (신규 법인 등). 연환산해 만들지 않습니다"
      : "없음"),
    dividends: dividendsCommon
      ? `보통주 배당 지급액 · ${dividendsCommon.basisKo}`
      : dividendsTotal
        ? `전체 배당 지급액(우선주 포함 가능) · ${dividendsTotal.basisKo}`
        : "배당 지급액 없음",
    debt: debtBasis,
    leases: leases !== null
      ? `리스부채 포함 (${[opLease !== null ? "운용" : null, finLease !== null ? "금융" : null].filter(Boolean).join("·")})`
      : "리스부채 미확인 — 순차입금에서 제외",
    cash: stInvest !== null ? "현금+단기투자자산" : "현금·현금성자산만",
    capex: capex
      ? `${capex === capexProd ? "생산자산 자본적 지출" : "유형자산 자본적 지출"} · ${capex.basisKo}`
      : "자본적 지출 없음",
    ebitda: ebitda !== null
      ? "영업이익+감가상각·상각비 (주식보상 미조정 근사)"
      : "감가상각·상각비 없음 — EBITDA 계산 불가",
    equity: avgEquity?.basisKo ?? "자본 없음",
    assets: avgAssets?.basisKo ?? "자산 없음",
  };
  const ttmParts = [revenue, operating, net, ocf].filter(
    (v): v is Ttm => v !== null,
  );
  const instantParts = ["equity", "assets", "cash"]
    .map((id) => instantOf(metrics.get(id)))
    .filter((v): v is NormalizedValue => v !== null);
  return {
    values,
    gates,
    basis,
    finPeriodEnd: ttmParts.map((v) => v.periodEnd).sort().at(-1)
      ?? instantParts.map((v) => v.periodEnd).sort().at(-1) ?? null,
    finFiled: ttmParts.map((v) => v.filed).sort().at(-1)
      ?? instantParts.map((v) => v.filed).sort().at(-1) ?? null,
    conflictCount: ttmParts.filter((v) => v.conflict).length,
    fcfTtm: fcf,
    fcffTtm: fcf !== null && interest !== null && taxRate !== null
      && taxRate >= -0.5 && taxRate <= 0.6
      ? fcf + interest.value * (1 - taxRate)
      : fcf !== null && interest !== null && interest.value === 0 ? fcf : null,
    minorityInterest: minority,
    dilutedShares: (() => {
      const d = ttm("diluted_shares");
      if (d && d.value > 0) return d.value;
      const so = inst("shares_outstanding");
      return so !== null && so > 0 ? so : null;
    })(),
    netDebt,
    enterpriseValue,
    revenueTtm: revenue?.value ?? null,
  };
}

const FUNDAMENTAL_DEFS: {
  key: string; labelKo: string; unit: string; formulaKo: string; groupKo: string;
}[] = [
  { key: "psTtm", labelKo: "P/S (TTM)", unit: "배", formulaKo: "시가총액 ÷ TTM 매출", groupKo: "밸류에이션" },
  { key: "peTtm", labelKo: "P/E (TTM)", unit: "배", formulaKo: "주가 ÷ TTM 희석 EPS (EPS 양수일 때만)", groupKo: "밸류에이션" },
  { key: "earningsYieldPct", labelKo: "이익수익률", unit: "%", formulaKo: "TTM 희석 EPS ÷ 주가", groupKo: "밸류에이션" },
  { key: "pb", labelKo: "P/B", unit: "배", formulaKo: "시가총액 ÷ 지배주주 자본", groupKo: "밸류에이션" },
  { key: "ptbv", labelKo: "P/유형장부가", unit: "배", formulaKo: "시가총액 ÷ (자본−영업권−무형자산)", groupKo: "밸류에이션" },
  { key: "evSales", labelKo: "EV/Sales", unit: "배", formulaKo: "기업가치 ÷ TTM 매출", groupKo: "밸류에이션" },
  { key: "evEbitda", labelKo: "EV/EBITDA (근사)", unit: "배", formulaKo: "기업가치 ÷ (영업이익+감가상각·상각비)", groupKo: "밸류에이션" },
  { key: "evOperatingIncome", labelKo: "EV/영업이익", unit: "배", formulaKo: "기업가치 ÷ TTM 영업이익", groupKo: "밸류에이션" },
  { key: "fcfYieldPct", labelKo: "FCF 수익률", unit: "%", formulaKo: "(영업현금흐름−자본적 지출) ÷ 시가총액", groupKo: "밸류에이션" },
  { key: "dividendYieldPct", labelKo: "배당수익률 (지급 기준)", unit: "%", formulaKo: "TTM 배당 지급액 ÷ 시가총액 (보통주 개념 우선, 없으면 전체 배당으로 명시)", groupKo: "밸류에이션" },
  { key: "buybackYieldPct", labelKo: "자사주 매입 수익률", unit: "%", formulaKo: "TTM 자사주 매입액 ÷ 시가총액", groupKo: "밸류에이션" },
  { key: "shareholderYieldPct", labelKo: "주주환원 수익률", unit: "%", formulaKo: "(배당 지급+자사주 매입) ÷ 시가총액", groupKo: "밸류에이션" },
  { key: "grossMarginPct", labelKo: "매출총이익률", unit: "%", formulaKo: "TTM 매출총이익 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "operatingMarginPct", labelKo: "영업이익률", unit: "%", formulaKo: "TTM 영업이익 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "ebitdaMarginPct", labelKo: "EBITDA 마진 (근사)", unit: "%", formulaKo: "(영업이익+감가상각·상각비) ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "netMarginPct", labelKo: "순이익률", unit: "%", formulaKo: "TTM 순이익 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "fcfMarginPct", labelKo: "FCF 마진", unit: "%", formulaKo: "TTM FCF ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "ocfMarginPct", labelKo: "영업현금흐름 마진", unit: "%", formulaKo: "TTM 영업현금흐름 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "capexIntensityPct", labelKo: "자본적 지출 강도", unit: "%", formulaKo: "TTM 자본적 지출 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "sbcRevenuePct", labelKo: "주식보상/매출", unit: "%", formulaKo: "TTM 주식보상비용 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "rdRevenuePct", labelKo: "연구개발비/매출", unit: "%", formulaKo: "TTM 연구개발비 ÷ 매출", groupKo: "수익성·현금흐름" },
  { key: "roePct", labelKo: "ROE", unit: "%", formulaKo: "TTM 순이익 ÷ 평균 자본 (DuPont: 순이익률×(매출÷평균 총자산)×(평균 총자산÷평균 자본))", groupKo: "수익성·현금흐름" },
  { key: "roaPct", labelKo: "ROA", unit: "%", formulaKo: "TTM 순이익 ÷ 평균 총자산", groupKo: "수익성·현금흐름" },
  { key: "roicPct", labelKo: "ROIC (근사)", unit: "%", formulaKo: "영업이익×(1−실효세율) ÷ 평균 투하자본 (평균 자본+평균 순차입금+평균 비지배지분)", groupKo: "수익성·현금흐름" },
  { key: "assetTurnover", labelKo: "자산회전율", unit: "배", formulaKo: "TTM 매출 ÷ 평균 총자산", groupKo: "수익성·현금흐름" },
  { key: "equityMultiplier", labelKo: "자본승수", unit: "배", formulaKo: "평균 총자산 ÷ 평균 자본", groupKo: "수익성·현금흐름" },
  { key: "interestCoverage", labelKo: "이자보상배율 (영업이익)", unit: "배", formulaKo: "TTM 영업이익 ÷ 이자비용", groupKo: "재무 건전성" },
  { key: "ebitdaInterestCoverage", labelKo: "이자보상배율 (EBITDA)", unit: "배", formulaKo: "EBITDA 근사 ÷ 이자비용", groupKo: "재무 건전성" },
  { key: "netDebtEbitda", labelKo: "순차입금/EBITDA", unit: "배", formulaKo: "순차입금(리스 포함) ÷ EBITDA 근사", groupKo: "재무 건전성" },
  { key: "debtAssetsPct", labelKo: "차입금/총자산", unit: "%", formulaKo: "차입금 ÷ 총자산", groupKo: "재무 건전성" },
  { key: "liabilitiesAssetsPct", labelKo: "총부채/총자산", unit: "%", formulaKo: "총부채 ÷ 총자산", groupKo: "재무 건전성" },
  { key: "currentRatio", labelKo: "유동비율", unit: "배", formulaKo: "유동자산 ÷ 유동부채", groupKo: "재무 건전성" },
  { key: "quickRatio", labelKo: "당좌비율", unit: "배", formulaKo: "(유동자산−재고자산) ÷ 유동부채", groupKo: "재무 건전성" },
  { key: "cashAssetsPct", labelKo: "현금성자산/총자산", unit: "%", formulaKo: "(현금+단기투자자산) ÷ 총자산", groupKo: "재무 건전성" },
  { key: "dsoDays", labelKo: "매출채권 회수일수 (DSO)", unit: "일", formulaKo: "매출채권 ÷ TTM 매출 × 365", groupKo: "운전자본" },
  { key: "dioDays", labelKo: "재고 보유일수 (DIO)", unit: "일", formulaKo: "재고자산 ÷ TTM 매출원가 × 365", groupKo: "운전자본" },
  { key: "dpoDays", labelKo: "매입채무 지급일수 (DPO)", unit: "일", formulaKo: "매입채무 ÷ TTM 매출원가 × 365", groupKo: "운전자본" },
  { key: "cccDays", labelKo: "현금전환주기 (CCC)", unit: "일", formulaKo: "DSO + DIO − DPO", groupKo: "운전자본" },
  { key: "cashConversionPct", labelKo: "현금전환율", unit: "%", formulaKo: "TTM 영업현금흐름 ÷ 순이익", groupKo: "이익의 질" },
  { key: "accrualRatioPct", labelKo: "발생액 비율", unit: "%", formulaKo: "(순이익−영업현금흐름) ÷ 평균 총자산", groupKo: "이익의 질" },
  { key: "revenueGrowth1yPct", labelKo: "매출 성장률 (연간)", unit: "%", formulaKo: "최신 연간 매출 ÷ 전년 연간 − 1", groupKo: "성장" },
  { key: "revenueCagr3yPct", labelKo: "매출 CAGR 3년", unit: "%", formulaKo: "연간 매출 3년 연평균 성장률", groupKo: "성장" },
  { key: "revenueCagr5yPct", labelKo: "매출 CAGR 5년", unit: "%", formulaKo: "연간 매출 5년 연평균 성장률", groupKo: "성장" },
  { key: "epsGrowth1yPct", labelKo: "희석 EPS 성장률 (연간)", unit: "%", formulaKo: "최신 연간 희석 EPS ÷ 전년 연간 − 1", groupKo: "성장" },
  { key: "effectiveTaxRatePct", labelKo: "실효세율", unit: "%", formulaKo: "TTM 법인세비용 ÷ 세전이익", groupKo: "성장" },
];

// ---------------------------------------------------------------- stock action

const riskWindowSchema = z.object({
  labelKo: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  sample: z.number(),
  annReturnPct: num(), annVolPct: num(), sharpe: num(), sortino: num(),
  beta: num(), alphaAnnPct: num(), r2: num(), correlation: num(),
  trackingErrorPct: num(), informationRatio: num(),
  upCapturePct: num(), downCapturePct: num(),
  maxDrawdownPct: num(), calmar: num(),
  var95Pct: num(), cvar95Pct: num(), var99Pct: num(),
  skewness: num(), excessKurtosis: num(),
  bestDayPct: num(), worstDayPct: num(), hitRatePct: num(),
});

const metricRowSchema = z.object({
  key: z.string(), labelKo: z.string(), groupKo: z.string(),
  value: num(), unit: z.string(), formulaKo: z.string(),
  gate: gateSchema,
  peerMedian: num(), peerPercentile: num(), peerSample: z.number(),
  peerQuarantined: z.number(), peerCaution: z.number(),
});

/** Multiple regression y ~ 1 + x1 + x2 via normal equations. */
function regression2(
  y: number[], x1: number[], x2: number[],
): { intercept: number; b1: number; b2: number; r2: number | null; n: number } | null {
  const n = Math.min(y.length, x1.length, x2.length);
  if (n < 12) return null;
  const cols = [new Array(n).fill(1), x1.slice(0, n), x2.slice(0, n)];
  const yy = y.slice(0, n);
  const xtx = cols.map((ci) => cols.map((cj) =>
    ci.reduce((s, v, i) => s + v * (cj[i] ?? 0), 0)));
  const xty = cols.map((ci) => ci.reduce((s, v, i) => s + v * (yy[i] ?? 0), 0));
  // Gaussian elimination with partial pivoting (3x3).
  const a = xtx.map((row, i) => [...row, xty[i] ?? 0]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(a[r]?.[col] ?? 0) > Math.abs(a[pivot]?.[col] ?? 0)) pivot = r;
    }
    const tmp = a[col]; a[col] = a[pivot] as number[]; a[pivot] = tmp as number[];
    const divBy = a[col]?.[col] ?? 0;
    if (Math.abs(divBy) < 1e-12) return null;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = (a[r]?.[col] ?? 0) / divBy;
      for (let c = col; c < 4; c++) {
        const row = a[r] as number[];
        row[c] = (row[c] ?? 0) - factor * (a[col]?.[c] ?? 0);
      }
    }
  }
  const beta = [0, 1, 2].map((i) => (a[i]?.[3] ?? 0) / (a[i]?.[i] ?? 1));
  const yMean = mean(yy) ?? 0;
  let ssRes = 0; let ssTot = 0;
  for (let i = 0; i < n; i++) {
    const fitted = (beta[0] ?? 0) + (beta[1] ?? 0) * (x1[i] ?? 0)
      + (beta[2] ?? 0) * (x2[i] ?? 0);
    ssRes += ((yy[i] ?? 0) - fitted) ** 2;
    ssTot += ((yy[i] ?? 0) - yMean) ** 2;
  }
  return {
    intercept: beta[0] ?? 0, b1: beta[1] ?? 0, b2: beta[2] ?? 0,
    r2: ssTot > 0 ? 1 - ssRes / ssTot : null, n,
  };
}

async function loadNormalizedFor(
  ctx: Ctx,
  symbols: string[],
  asOf: string,
  periodCutoff: string | null,
): Promise<Map<string, Map<string, NormalizedMetric>>> {
  const out = new Map<string, Map<string, NormalizedMetric>>();
  if (symbols.length === 0) return out;
  const concepts = [...new Set(
    FINANCIAL_METRICS.flatMap((m) => m.candidates
      .filter((c) => c.relation === "exact" || c.relation === "near")
      .map((c) => c.concept)),
  )];
  const rows = await loadFacts(ctx, {
    tickers: symbols,
    concepts,
    filedLte: asOf,
    periodEndGte: periodCutoff ?? undefined,
  });
  const byTicker = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byTicker.get(r.ticker) ?? [];
    list.push(r);
    byTicker.set(r.ticker, list);
  }
  for (const symbol of symbols) {
    const facts = byTicker.get(symbol) ?? [];
    out.set(symbol, new Map(
      FINANCIAL_METRICS.map((def) => [def.id, normalizeMetric(def, facts)]),
    ));
  }
  return out;
}

export function createPractitionerActions() {
  return {
    getPractitionerStock: defineAction({
      description:
        "Practitioner single-stock analysis from stored data: benchmark-relative risk (beta, alpha, tracking error, information ratio, up/down capture), Sharpe/Sortino/Calmar with the 3-month T-bill risk-free rate, historical VaR/CVaR, skew/kurtosis over 3m/6m/1y/3y windows; technicals (SMA/EMA/MACD/RSI/ATR/Bollinger/stochastic/OBV/VWAP/relative strength/12-1 momentum); TTM valuation and quality from SEC filings filed on/before the price date (P/S, P/E, EV/Sales, EV/EBITDA approx, FCF/dividend/buyback/shareholder yield, margins, DuPont ROE, ROIC, interest coverage, liquidity, cash-conversion cycle, accruals, growth) with sector peer medians/percentiles, comps regressions, characteristic profile, beta-implied stress scenarios, upcoming earnings estimates, and DCF/position-sizing/options inputs. Every fundamental metric carries a plausibility gate (정상/주의/격리 with Korean reasons: denominator collapse, revenue-concept continuity, extreme margins/ROE/multiples, stale financial period ends, zero-substituted liabilities); quarantined values stay visible but are excluded from percentiles/medians/comps, caution values are excluded from comps only. Dividend-excluded price returns; unavailable inputs are listed, never estimated.",
      request: z.object({
        symbol: z.string().trim().min(1).max(12).default("NVDA"),
        benchmark: z.string().trim().min(1).max(12).default("SPY"),
        years: z.number().int().min(1).max(10).default(5),
      }),
      response: z.object({
        symbol: z.string(), name: z.string().nullable(),
        sector: z.string().nullable(), subIndustry: z.string().nullable(),
        gradeLabelKo: z.string().nullable(),
        benchmark: z.string(),
        close: num(), lastDate: z.string().nullable(),
        marketCap: num(), marketCapSourceLabelKo: z.string().nullable(),
        dollarVolume60: num(),
        bars: z.number(), from: z.string().nullable(), to: z.string().nullable(),
        riskFreePct: num(), riskFreeDate: z.string().nullable(),
        riskWindows: z.array(riskWindowSchema),
        technicals: z.object({
          sma20: num(), sma50: num(), sma200: num(),
          distSma50Pct: num(), distSma200Pct: num(),
          goldenCross: z.boolean().nullable(),
          ema12: num(), ema26: num(),
          macd: num(), macdSignal: num(), macdHist: num(),
          rsi14: num(), atr14: num(), atrPct: num(),
          bollUpper: num(), bollMid: num(), bollLower: num(),
          bollPctB: num(), bollBandwidthPct: num(),
          stochK: num(), stochD: num(), obvSlope20: num(),
          vwap20: num(), vwap60: num(), volumeRatio20v60: num(),
          high52w: num(), low52w: num(),
          distHigh52wPct: num(), distLow52wPct: num(),
          returns: z.array(z.object({ labelKo: z.string(), valuePct: num() })),
          relativeStrength: z.array(z.object({ labelKo: z.string(), valuePct: num() })),
          momentum12_1Pct: num(),
        }),
        fundamentals: z.array(metricRowSchema),
        fundamentalBasis: z.array(z.string()),
        finPeriodEnd: z.string().nullable(),
        finFiled: z.string().nullable(),
        peerSector: z.string().nullable(),
        peerCount: z.number(),
        comps: z.array(z.object({
          labelKo: z.string(), actual: num(), predicted: num(),
          premiumPct: num(), r2: num(), sample: z.number(),
          excludedFlagged: z.number(),
          noteKo: z.string(),
        })),
        characteristics: z.array(z.object({
          labelKo: z.string(), value: num(), unit: z.string(),
          gate: gateSchema,
          peerPercentile: num(), peerSample: z.number(),
          peerQuarantined: z.number(), noteKo: z.string(),
        })),
        gateSummary: z.object({
          ok: z.number(), caution: z.number(), quarantined: z.number(),
          peerQuarantined: z.number(), peerCaution: z.number(),
        }),
        stress: z.array(z.object({
          benchmarkMovePct: z.number(), impliedMovePct: num(),
          impliedPrice: num(),
        })),
        chartRows: z.array(z.object({
          date: z.string(), close: num(), sma50: num(), sma200: num(),
          benchmarkIndexed: num(),
        })),
        rollingRows: z.array(z.object({
          date: z.string(), beta63: num(), vol63Pct: num(), rsi14: num(),
        })),
        earnings: z.array(z.object({
          date: z.string(), titleKo: z.string(),
          epsEstimate: num(), noteKo: z.string().nullable(),
          confirmed: z.boolean(),
        })),
        calculatorInputs: z.object({
          fcfTtm: num(), fcffTtm: num(), minorityInterest: num(),
          dilutedShares: num(), revenueTtm: num(), netDebt: num(),
          enterpriseValue: num(), atr14: num(), vol252Pct: num(),
          beta252: num(),
        }),
        missing: z.array(z.string()),
        notes: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const symbol = args.symbol.toUpperCase();
        const benchmark = args.benchmark.toUpperCase();
        const db = ctx.db<typeof schema>();
        const memberRows = await db.select({
          symbol: schema.universeMembers.symbol,
          name: schema.universeMembers.name,
          sector: schema.universeMembers.sector,
          subIndustry: schema.universeMembers.subIndustry,
          marketCap: schema.universeMembers.marketCap,
          marketCapSource: schema.universeMembers.marketCapSource,
          lastSale: schema.universeMembers.lastSale,
          dayVolume: schema.universeMembers.dayVolume,
        }).from(schema.universeMembers)
          .where(eq(schema.universeMembers.active, true));
        const member = memberRows.find((m) => m.symbol === symbol) ?? null;
        const sector = member?.sector ?? null;
        const peers = sector
          ? memberRows.filter((m) => m.sector === sector)
          : member ? [member] : [];
        const peerSymbols = peers.map((m) => m.symbol);

        const barsBy = await loadBars(ctx, [symbol, benchmark], null);
        const bars = barsBy.get(symbol) ?? [];
        const benchBars = barsBy.get(benchmark) ?? [];
        const lastBar = bars[bars.length - 1] ?? null;
        const asOf = lastBar?.date ?? new Date().toISOString().slice(0, 10);
        const close = lastBar?.close ?? null;

        // Risk-free: 3-month T-bill (DGS3MO) on/before each return date.
        const rfPoints = (await loadIndicators(
          ctx, ["fred:DGS3MO"], shiftDate(asOf, -365 * 11),
        )).get("fred:DGS3MO") ?? [];
        const rfLatest = valueOnOrBefore(rfPoints, asOf);
        const aligned = alignedReturns(bars, benchBars);
        const rfDaily = aligned.dates.map((d) => {
          const v = valueOnOrBefore(rfPoints, d)?.value;
          return v !== undefined && v !== null ? v / 100 / 252 : 0;
        });
        const windows: { labelKo: string; days: number }[] = [
          { labelKo: "3개월 (63일)", days: 63 },
          { labelKo: "6개월 (126일)", days: 126 },
          { labelKo: "1년 (252일)", days: 252 },
          { labelKo: "3년 (756일)", days: 756 },
        ];
        const riskWindows = windows.map((w) => {
          const n = Math.min(w.days, aligned.asset.length);
          const stats = riskStats(
            aligned.asset.slice(-n),
            aligned.benchmark.slice(-n),
            rfDaily.slice(-n),
            { calmarWindow: w.days === 756 },
          );
          return {
            labelKo: w.labelKo,
            from: aligned.dates[aligned.dates.length - n] ?? null,
            to: aligned.dates[aligned.dates.length - 1] ?? null,
            ...stats,
          };
        });
        const tech = computeTechnicals(bars, benchBars);

        // Financials: selected company full history; sector peers the
        // last ~4 years (enough for TTM + annual growth), all filed
        // on/before the price as-of date.
        const peerCutoff = shiftDate(asOf, -365 * 4 - 60);
        const [selectedFin, peerFin, peerBarsBy] = await Promise.all([
          loadNormalizedFor(ctx, [symbol], asOf, null),
          loadNormalizedFor(
            ctx,
            peerSymbols.filter((s) => s !== symbol),
            asOf,
            peerCutoff,
          ),
          loadBars(ctx, peerSymbols, shiftDate(asOf, -420)),
        ]);
        const selectedMetrics = selectedFin.get(symbol)
          ?? new Map<string, NormalizedMetric>();
        const fund = computeFundamentals(selectedMetrics, member?.marketCap ?? null, close, asOf);
        const peerFunds: FundamentalSet[] = [];
        const peerPriceStats = new Map<string, { momentum: number | null; vol: number | null }>();
        for (const peer of peers) {
          const peerBars = peerBarsBy.get(peer.symbol) ?? [];
          const peerClose = peerBars[peerBars.length - 1]?.close ?? null;
          const metrics = peer.symbol === symbol
            ? selectedMetrics
            : peerFin.get(peer.symbol) ?? new Map<string, NormalizedMetric>();
          peerFunds.push(computeFundamentals(metrics, peer.marketCap, peerClose, asOf));
          const closes = peerBars.map((b) => b.close);
          const momBase = closes[closes.length - 1 - 252];
          const momSkip = closes[closes.length - 1 - 21];
          const { rets } = dailyReturns(peerBars.slice(-253));
          const sd = stdev(rets);
          peerPriceStats.set(peer.symbol, {
            momentum: momBase !== undefined && momSkip !== undefined && momBase > 0
              ? (momSkip / momBase - 1) * 100 : null,
            vol: sd !== null ? sd * Math.sqrt(252) * 100 : null,
          });
        }
        const fundamentals = FUNDAMENTAL_DEFS.map((def) => {
          const value = fund.values[def.key] ?? null;
          const gate = fund.gates[def.key] ?? gateFrom([]);
          // Quarantined peers never enter the median/percentile
          // sample; caution peers stay (only comps excludes them).
          const peerEntries = peerFunds
            .map((f) => ({ v: f.values[def.key] ?? null, g: f.gates[def.key] }))
            .filter((e): e is { v: number; g: GateResult | undefined } =>
              e.v !== null && Number.isFinite(e.v));
          const peerValues = peerEntries
            .filter((e) => !isQuarantined(e.g))
            .map((e) => e.v);
          return {
            key: def.key, labelKo: def.labelKo, groupKo: def.groupKo,
            value, unit: def.unit, formulaKo: def.formulaKo,
            gate,
            peerMedian: median(peerValues),
            // A quarantined selected value gets no percentile rank:
            // ranking it is exactly the ESS failure mode.
            peerPercentile: value !== null && !isQuarantined(gate)
              ? percentileRank(peerValues, value) : null,
            peerSample: peerValues.length,
            peerQuarantined: peerEntries.filter((e) => isQuarantined(e.g)).length,
            peerCaution: peerEntries.filter((e) => e.g?.status === "caution").length,
          };
        });

        // Comps regressions on sector peers (log multiple on quality/
        // growth drivers). Extrapolation outside the peer driver range
        // is flagged instead of hidden.
        const comps: {
          labelKo: string; actual: number | null; predicted: number | null;
          premiumPct: number | null; r2: number | null; sample: number;
          excludedFlagged: number; noteKo: string;
        }[] = [];
        const compSpec = (
          labelKo: string,
          multipleKey: string,
          driver1: string,
          driver2: string,
          driverLabelKo: string,
        ) => {
          // Caution and quarantined values are both excluded from the
          // regression: a flagged driver/multiple must not shape the
          // fitted relationship (ESS entered this regression before).
          const candidates = peerFunds
            .map((f) => ({
              y: f.values[multipleKey] ?? null,
              x1: f.values[driver1] ?? null,
              x2: f.values[driver2] ?? null,
              flagged: isFlagged(f.gates[multipleKey])
                || isFlagged(f.gates[driver1]) || isFlagged(f.gates[driver2]),
            }))
            .filter((r): r is { y: number; x1: number; x2: number; flagged: boolean } =>
              r.y !== null && r.y > 0 && r.x1 !== null && r.x2 !== null);
          const rows = candidates.filter((r) => !r.flagged);
          const excludedFlagged = candidates.length - rows.length;
          const actual = fund.values[multipleKey] ?? null;
          const sx1 = fund.values[driver1] ?? null;
          const sx2 = fund.values[driver2] ?? null;
          const selectedGate = combineGates([
            fund.gates[multipleKey], fund.gates[driver1], fund.gates[driver2],
          ]);
          const reg = regression2(
            rows.map((r) => Math.log(r.y)),
            rows.map((r) => r.x1),
            rows.map((r) => r.x2),
          );
          if (!reg || actual === null || sx1 === null || sx2 === null
            || isFlagged(selectedGate)) {
            comps.push({
              labelKo, actual, predicted: null, premiumPct: null,
              r2: reg?.r2 ?? null, sample: rows.length, excludedFlagged,
              noteKo: isFlagged(selectedGate)
                ? `선택 종목의 배수·설명변수가 ${selectedGate.labelKo} 상태라 회귀 예측값을 만들지 않습니다. ${selectedGate.reasons.join(" · ")}`
                : rows.length < 12
                  ? `게이트 통과 섹터 표본 ${rows.length}개(주의·격리 제외 ${excludedFlagged}개)로 회귀를 만들지 않습니다 (12개 이상 필요).`
                  : "선택 종목의 설명변수가 없어 예측값을 만들지 않습니다.",
            });
            return;
          }
          const predicted = Math.exp(reg.intercept + reg.b1 * sx1 + reg.b2 * sx2);
          const x1Range = [Math.min(...rows.map((r) => r.x1)), Math.max(...rows.map((r) => r.x1))];
          const x2Range = [Math.min(...rows.map((r) => r.x2)), Math.max(...rows.map((r) => r.x2))];
          const extrapolated = sx1 < (x1Range[0] ?? 0) || sx1 > (x1Range[1] ?? 0)
            || sx2 < (x2Range[0] ?? 0) || sx2 > (x2Range[1] ?? 0);
          comps.push({
            labelKo, actual, predicted,
            premiumPct: predicted > 0 ? (actual / predicted - 1) * 100 : null,
            r2: reg.r2, sample: rows.length, excludedFlagged,
            noteKo: `log(배수) ~ ${driverLabelKo} 섹터 회귀 (n=${rows.length}, 주의·격리 제외 ${excludedFlagged}개).`
              + (extrapolated ? " 선택 종목 설명변수가 섹터 범위를 벗어나 외삽입니다." : "")
              + " 예측값은 섹터 평균 관계일 뿐 적정가치가 아닙니다.",
          });
        };
        compSpec("P/S ~ 영업이익률·매출성장", "psTtm", "operatingMarginPct", "revenueGrowth1yPct", "영업이익률+매출 성장률");
        compSpec("P/E ~ ROE·EPS성장", "peTtm", "roePct", "epsGrowth1yPct", "ROE+EPS 성장률");
        compSpec("EV/EBITDA ~ EBITDA마진·매출성장", "evEbitda", "ebitdaMarginPct", "revenueGrowth1yPct", "EBITDA 마진+매출 성장률");

        // Characteristic profile vs sector peers. Quarantined peers
        // leave the sample; a quarantined selected value gets no rank.
        const charSpec = (
          labelKo: string,
          value: number | null,
          unit: string,
          peerEntries: { v: number | null; g?: GateResult }[],
          noteKo: string,
          rankValue: number | null = value,
          gate: GateResult = gateFrom([]),
        ) => {
          const entries = peerEntries.filter(
            (e): e is { v: number; g?: GateResult } =>
              e.v !== null && Number.isFinite(e.v),
          );
          const xs = entries.filter((e) => !isQuarantined(e.g)).map((e) => e.v);
          return {
            labelKo, value, unit, gate,
            peerPercentile: rankValue !== null && !isQuarantined(gate)
              ? percentileRank(xs, rankValue) : null,
            peerSample: xs.length,
            peerQuarantined: entries.filter((e) => isQuarantined(e.g)).length,
            noteKo,
          };
        };
        const peerEntriesFor = (key: string, invert = false) =>
          peerFunds.map((f) => {
            const v = f.values[key] ?? null;
            return { v: v === null ? null : invert ? -v : v, g: f.gates[key] };
          });
        const peerMom = peers.map((p) => peerPriceStats.get(p.symbol)?.momentum ?? null);
        const peerVol = peers.map((p) => peerPriceStats.get(p.symbol)?.vol ?? null);
        const selectedVol = peerPriceStats.get(symbol)?.vol
          ?? riskWindows[2]?.annVolPct ?? null;
        const characteristics = [
          charSpec("규모 (시가총액)", member?.marketCap ?? null, "달러",
            peers.map((p) => ({ v: p.marketCap })), "백분위가 높을수록 섹터 내 대형주입니다."),
          charSpec("모멘텀 12-1개월", tech.momentum12_1Pct, "%",
            peerMom.map((v) => ({ v })), "최근 1개월을 제외한 12개월 가격수익률입니다."),
          charSpec("저변동성 (1년 변동성 역순위)", selectedVol, "%",
            peerVol.map((v) => ({ v: v === null ? null : -v })),
            "백분위는 변동성이 낮을수록 높게 계산했습니다.",
            selectedVol === null ? null : -selectedVol),
          charSpec("퀄리티 (ROE)", fund.values.roePct ?? null, "%",
            peerEntriesFor("roePct"), "TTM 순이익/평균 자본입니다.",
            fund.values.roePct ?? null, fund.gates.roePct),
          charSpec("퀄리티 (영업이익률)", fund.values.operatingMarginPct ?? null, "%",
            peerEntriesFor("operatingMarginPct"), "TTM 기준입니다.",
            fund.values.operatingMarginPct ?? null, fund.gates.operatingMarginPct),
          charSpec("밸류 (이익수익률)", fund.values.earningsYieldPct ?? null, "%",
            peerEntriesFor("earningsYieldPct"),
            "백분위가 높을수록 섹터 대비 이익 대비 가격이 낮습니다.",
            fund.values.earningsYieldPct ?? null, fund.gates.earningsYieldPct),
          charSpec("밸류 (FCF 수익률)", fund.values.fcfYieldPct ?? null, "%",
            peerEntriesFor("fcfYieldPct"), "TTM FCF/시가총액입니다.",
            fund.values.fcfYieldPct ?? null, fund.gates.fcfYieldPct),
          charSpec("저레버리지 (차입금/자산 역순위)", fund.values.debtAssetsPct ?? null, "%",
            peerEntriesFor("debtAssetsPct", true),
            "백분위는 차입금 비율이 낮을수록 높게 계산했습니다.",
            fund.values.debtAssetsPct === null || fund.values.debtAssetsPct === undefined
              ? null : -fund.values.debtAssetsPct,
            fund.gates.debtAssetsPct),
        ];

        const beta252 = riskWindows[2]?.beta ?? riskWindows[3]?.beta ?? null;
        const stress = [-10, -5, -2, 2, 5, 10].map((move) => ({
          benchmarkMovePct: move,
          impliedMovePct: beta252 !== null ? beta252 * move : null,
          impliedPrice: beta252 !== null && close !== null
            ? close * (1 + (beta252 * move) / 100) : null,
        }));

        // Charts: price + SMAs + benchmark indexed to the window start;
        // rolling 63-day beta/vol and RSI.
        const chartStart = shiftDate(asOf, -365 * args.years);
        const closes = bars.map((b) => b.close);
        const sma50All = smaSeries(closes, 50);
        const sma200All = smaSeries(closes, 200);
        const benchByDate = new Map(benchBars.map((b) => [b.date, b.close]));
        const windowIdx = bars
          .map((b, i) => ({ b, i }))
          .filter(({ b }) => b.date >= chartStart);
        const benchBase = windowIdx
          .map(({ b }) => benchByDate.get(b.date))
          .find((v): v is number => v !== undefined && v > 0) ?? null;
        const step = Math.max(1, Math.floor(windowIdx.length / 350));
        const chartRows = windowIdx
          .filter((_, i) => i % step === 0 || i === windowIdx.length - 1)
          .map(({ b, i }) => ({
            date: b.date,
            close: b.close,
            sma50: sma50All[i] ?? null,
            sma200: sma200All[i] ?? null,
            benchmarkIndexed: benchBase && benchByDate.get(b.date)
              ? ((benchByDate.get(b.date) as number) / benchBase) * (windowIdx[0]?.b.close ?? 100)
              : null,
          }));
        const rsiAll = rsiSeries(closes, 14);
        const barIndexByDate = new Map(bars.map((b, i) => [b.date, i]));
        const rollingAll = aligned.dates.map((date, i) => {
          if (i < 62) return { date, beta63: null, vol63Pct: null, rsi14: null };
          const a = aligned.asset.slice(i - 62, i + 1);
          const b = aligned.benchmark.slice(i - 62, i + 1);
          const reg = regression(a, b);
          const sd = stdev(a);
          const barIdx = barIndexByDate.get(date);
          return {
            date,
            beta63: reg?.beta ?? null,
            vol63Pct: sd !== null ? sd * Math.sqrt(252) * 100 : null,
            rsi14: barIdx !== undefined ? rsiAll[barIdx] ?? null : null,
          };
        }).filter((r) => r.date >= chartStart && r.beta63 !== null);
        const rollingStep = Math.max(1, Math.floor(rollingAll.length / 300));
        const rollingRows = rollingAll
          .filter((_, i) => i % rollingStep === 0 || i === rollingAll.length - 1);

        const earningsRows = await db.select().from(schema.calendarEvents)
          .where(sql`${schema.calendarEvents.id} LIKE ${`earnings:${symbol}:%`}
            AND ${schema.calendarEvents.eventDate} >= ${shiftDate(asOf, -7)}`)
          .orderBy(schema.calendarEvents.eventDate)
          .limit(4);

        const selectedGateCounts = gateCounts(
          fundamentals.filter((f) => f.value !== null).map((f) => f.gate),
        );
        const gateSummary = {
          ...selectedGateCounts,
          peerQuarantined: fundamentals.reduce((s, f) => s + f.peerQuarantined, 0),
          peerCaution: fundamentals.reduce((s, f) => s + f.peerCaution, 0),
        };
        const missing = fundamentals
          .filter((f) => f.value === null)
          .map((f) => f.labelKo);
        const dollarVolume60 = medianDollarVolume60(bars);
        const grade = member
          ? classifyGradeWithFallback(
              member.marketCap, dollarVolume60,
              member.lastSale !== null && member.dayVolume !== null && member.lastSale > 0 && member.dayVolume > 0
                ? member.lastSale * member.dayVolume : null,
              member.marketCapSource,
            )
          : null;
        return {
          symbol,
          name: member?.name ?? null,
          sector,
          subIndustry: member?.subIndustry ?? null,
          gradeLabelKo: grade?.labelKo ?? null,
          benchmark,
          close,
          lastDate: lastBar?.date ?? null,
          marketCap: member?.marketCap ?? null,
          marketCapSourceLabelKo: marketCapSourceLabelKo(member?.marketCapSource ?? null),
          dollarVolume60,
          bars: bars.length,
          from: bars[0]?.date ?? null,
          to: lastBar?.date ?? null,
          riskFreePct: rfLatest?.value ?? null,
          riskFreeDate: rfLatest?.date ?? null,
          riskWindows,
          technicals: tech,
          fundamentals,
          fundamentalBasis: [
            `매출 ${fund.basis.revenue ?? ""}`,
            `차입금: ${fund.basis.debt ?? ""}`,
            `리스: ${fund.basis.leases ?? ""}`,
            `현금성자산: ${fund.basis.cash ?? ""}`,
            `자본적 지출: ${fund.basis.capex ?? ""}`,
            `배당: ${fund.basis.dividends ?? ""}`,
            `EBITDA: ${fund.basis.ebitda ?? ""}`,
            `자본: ${fund.basis.equity ?? ""} · 자산: ${fund.basis.assets ?? ""}`,
            fund.conflictCount > 0
              ? `XBRL 후보 개념 충돌 ${fund.conflictCount}건이 TTM 구성에 포함됐습니다. 대표값은 의미 우선순위를 따르며 기업 화면 감사에서 확인할 수 있습니다.`
              : "TTM 구성 사실에 XBRL 후보 개념 충돌이 없습니다.",
            `비현실성 게이트: 이 종목 지표 정상 ${gateSummary.ok}개·주의 ${gateSummary.caution}개·격리 ${gateSummary.quarantined}개, 섹터 피어 값 중 격리 ${gateSummary.peerQuarantined}개·주의 ${gateSummary.peerCaution}개. 격리값은 원계산값과 사유를 그대로 표시하되 섹터 백분위·중앙값·comps 회귀에서 제외하고, 주의값은 표시하되 comps 회귀에서만 제외합니다.`,
          ],
          finPeriodEnd: fund.finPeriodEnd,
          finFiled: fund.finFiled,
          peerSector: sector,
          peerCount: peers.length,
          comps,
          characteristics,
          gateSummary,
          stress,
          chartRows,
          rollingRows,
          earnings: earningsRows.map((e) => ({
            date: e.eventDate,
            titleKo: e.titleKo,
            epsEstimate: e.consensusValue,
            noteKo: e.consensusNote,
            confirmed: e.confirmed,
          })),
          calculatorInputs: {
            fcfTtm: fund.fcfTtm,
            fcffTtm: fund.fcffTtm,
            minorityInterest: fund.minorityInterest,
            dilutedShares: fund.dilutedShares,
            revenueTtm: fund.revenueTtm,
            netDebt: fund.netDebt,
            enterpriseValue: fund.enterpriseValue,
            atr14: tech.atr14,
            vol252Pct: riskWindows[2]?.annVolPct ?? null,
            beta252,
          },
          missing,
          notes: [
            "수익률·베타·샤프 등은 Nasdaq 일봉 종가 기준 배당 제외 가격수익률입니다. 배당 조정 총수익률은 워크스페이스 조정종가 패널에서 수집된 종목·기간에 한해 별도로 계산합니다.",
            `무위험수익률은 FRED DGS3MO(3개월 국채 수익률, 최신 ${rfLatest?.date ?? "—"} ${rfLatest ? `${rfLatest.value.toFixed(2)}%` : "없음"})를 일별로 나눠 적용했습니다. 알파는 무위험수익률 차감 후 시장모형 절편의 연율 환산입니다.`,
            `재무는 가격 기준일(${asOf})까지 제출된 SEC 공시만 사용했습니다. TTM은 최신 연간+현재 누적−전년 누적으로 구성하고, 구성할 수 없으면 최신 연간값이라고 명시합니다.`,
            "기업가치(EV)는 시가총액+순차입금(차입금+리스부채−현금성자산)+비지배지분 근사입니다. 연금부채·우선주는 포함하지 않습니다. 시가총액은 Nasdaq 스크리너 제공값이라 복수 주식종류는 중복될 수 있습니다.",
            "섹터 백분위는 같은 GICS 섹터 구성종목 중 값이 있고 비현실성 게이트를 통과(정상·주의)한 종목 기준입니다. 격리된 피어는 표본에서 빠지고, 선택 종목 값이 격리면 백분위를 만들지 않습니다. 금융·부동산처럼 영업이익·EBITDA 개념이 맞지 않는 업종은 해당 지표가 비어 있거나 해석이 다릅니다.",
            "비현실성 게이트 기준: 영업·순이익률 100% 초과 주의·300% 초과 격리, ROE 절대값 100% 초과 주의·300% 초과 격리(자본 음수·극소는 값과 무관하게 격리·주의), P/S·EV/Sales 50배 초과 주의·200배 초과 격리, TTM 매출이 최신 연간 매출의 20% 미만·5배 초과 주의·5% 미만·20배 초과 격리(매출 개념 연속성), 재무 기간말이 가격 기준일보다 450일 초과 오래되면 주의·730일 초과 격리, 총부채 0으로 인한 부채비율 0%는 개념 결측으로 격리합니다. 원자료와 원계산값은 삭제·보정하지 않습니다.",
            "선행 P/E·PEG(컨센서스 전망), 옵션 내재변동성·그릭스 시장값, 공매도 잔고, 기관 보유는 확보 가능한 출처가 없어 계산하지 않습니다. 실적 일정 EPS 예상은 Finnhub 벤더 일정·컨센서스이며 기업 IR 확정 전에는 미확정입니다.",
            "스트레스 시나리오는 1년 베타만으로 기계적으로 환산한 값입니다. 실제 하락장에서는 상관·베타가 변하므로 손실 상한이 아닙니다.",
          ],
        };
      },
    }),
  };
}

// ---------------------------------------------------------------- market action

const tableRowSchema = z.object({
  labelKo: z.string(),
  value: num(),
  unit: z.string(),
  change1m: num(),
  change1y: num(),
  percentile: num(),
  sampleFrom: z.string().nullable(),
  sampleTo: z.string().nullable(),
  sample: z.number(),
  formulaKo: z.string(),
});

function summarizeSeries(
  labelKo: string,
  unit: string,
  points: Obs[],
  formulaKo: string,
  percentileFrom: string | null = null,
): z.infer<typeof tableRowSchema> {
  const last = points[points.length - 1] ?? null;
  const ago = (days: number): Obs | null =>
    last ? valueOnOrBefore(points, shiftDate(last.date, -days)) : null;
  const ago1m = ago(30);
  const ago1y = ago(365);
  const sample = percentileFrom
    ? points.filter((p) => p.date >= percentileFrom)
    : points;
  return {
    labelKo,
    value: last?.value ?? null,
    unit,
    change1m: last && ago1m ? last.value - ago1m.value : null,
    change1y: last && ago1y ? last.value - ago1y.value : null,
    percentile: last
      ? percentileRank(sample.map((p) => p.value), last.value) : null,
    sampleFrom: sample[0]?.date ?? null,
    sampleTo: last?.date ?? null,
    sample: sample.length,
    formulaKo,
  };
}

function emaOf(values: number[], window: number): (number | null)[] {
  return emaSeries(values, window);
}

export function createPractitionerMarketActions() {
  return {
    getPractitionerMarket: defineAction({
      description:
        "Practitioner market analysis from stored data: breadth history (advance/decline, % above 50/200-day averages, McClellan oscillator and summation index, Arms TRIN, 52-week new highs/lows), monthly-rebalanced characteristic factor quintiles (12-1 momentum, 1-month reversal, low volatility, low beta, liquidity) with long-short and long-only performance, turnover and current membership, cross-asset daily correlations (equities, VIX, dollar, oil, 10Y yield, credit spreads) with rolling correlations, yield-curve forwards/curvature/real yields/breakevens, credit gaps/ratios and spread equity betas, inflation momentum (YoY/3m/6m annualized), Sahm rule, payroll momentum, and financial-conditions z-scores/percentiles. Current-constituent survivorship bias and dividend-excluded returns are stated; nothing is interpolated. P1-3: the whole computation is snapshot-cached by input fingerprint (inputs change only at collection); snapshot.computedAt is the calculation basis time, fromCache says whether this response reused it, and persisted=false means the cache write failed and the value was freshly computed.",
      request: z.object({}),
      response: z.object({
        asOf: z.string().nullable(),
        breadth: z.object({
          advancers: z.number(), decliners: z.number(), unchanged: z.number(),
          advDeclRatio: num(), pctAbove50: num(), pctAbove200: num(),
          newHighs52w: z.number(), newLows52w: z.number(),
          mcclellanOscillator: num(), mcclellanSummation: num(),
          trin: num(), trin10dAvg: num(),
          sample: z.number(),
          points: z.array(z.object({
            date: z.string(), pctAbove50: num(), pctAbove200: num(),
            advDeclRatio10d: num(), mcclellan: num(), trin10d: num(),
          })),
        }),
        factors: z.array(z.object({
          key: z.string(), labelKo: z.string(), definitionKo: z.string(),
          months: z.number(), from: z.string().nullable(), to: z.string().nullable(),
          longShortAnnReturnPct: num(), longShortVolPct: num(),
          longShortSharpe: num(), longShortMaxDrawdownPct: num(),
          longShortHitRatePct: num(),
          topQuintileAnnReturnPct: num(), universeAnnReturnPct: num(),
          avgTurnoverPct: num(), eligibleLatest: z.number(),
          currentTop: z.array(z.string()), currentBottom: z.array(z.string()),
          points: z.array(z.object({
            date: z.string(), longShort: num(), topQuintile: num(), universe: num(),
          })),
        })),
        crossAsset: z.object({
          labels: z.array(z.string()),
          matrix: z.array(z.object({
            labelKo: z.string(), values: z.array(num()),
          })),
          sample: z.number(),
          from: z.string().nullable(), to: z.string().nullable(),
          rolling: z.array(z.object({
            date: z.string(), spyVix: num(), spyHy: num(), spyYield10: num(),
          })),
        }),
        rates: z.array(tableRowSchema),
        credit: z.array(tableRowSchema),
        macro: z.array(tableRowSchema),
        taylorInputs: z.object({
          policyRatePct: num(), policyRateDate: z.string().nullable(),
          corePceYoyPct: num(), unemploymentPct: num(),
          realGdpGrowthPct: num(),
        }),
        notes: z.array(z.string()),
        snapshot: z.object({
          computedAt: z.string(),
          fromCache: z.boolean(),
          persisted: z.boolean(),
        }),
      }),
      async handler(ctx) {
        // P1-3 snapshot cache: breadth/factor inputs change only at
        // collection time, so an unchanged fingerprint serves the
        // stored payload instead of rescanning the bar history.
        const snap = await getOrComputeSnapshot(
          ctx,
          "practitioner-market:v1",
          await practitionerMarketFingerprint(ctx),
          async () => {
        const db = ctx.db<typeof schema>();
        const members = await db.select({ symbol: schema.universeMembers.symbol })
          .from(schema.universeMembers)
          .where(eq(schema.universeMembers.active, true));
        const symbols = members.map((m) => m.symbol);
        const maxRow = symbols.length > 0
          ? await db.select({ last: sql<string | null>`max(${schema.priceHistoryCanonical.date})` })
              .from(schema.priceHistoryCanonical)
              .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
          : [];
        const asOf = maxRow[0]?.last ?? null;

        // ---- Breadth history (last ~300 trading days shown) ----
        const breadthBars = asOf
          ? await loadBars(ctx, symbols, shiftDate(asOf, -820))
          : new Map<string, Bar[]>();
        interface DayBreadth {
          date: string; adv: number; dec: number; unch: number;
          advVol: number; decVol: number;
          above50: number; known50: number;
          above200: number; known200: number;
          newHighs: number; newLows: number;
        }
        const byDate = new Map<string, DayBreadth>();
        const dayOf = (date: string): DayBreadth => {
          let d = byDate.get(date);
          if (!d) {
            d = {
              date, adv: 0, dec: 0, unch: 0, advVol: 0, decVol: 0,
              above50: 0, known50: 0, above200: 0, known200: 0,
              newHighs: 0, newLows: 0,
            };
            byDate.set(date, d);
          }
          return d;
        };
        for (const symbol of symbols) {
          const bars = breadthBars.get(symbol) ?? [];
          const closes = bars.map((b) => b.close);
          const sma50 = smaSeries(closes, 50);
          const sma200 = smaSeries(closes, 200);
          for (let i = 1; i < bars.length; i++) {
            const bar = bars[i];
            const prev = bars[i - 1];
            if (!bar || !prev) continue;
            const d = dayOf(bar.date);
            if (bar.close > prev.close) {
              d.adv++; d.advVol += bar.volume ?? 0;
            } else if (bar.close < prev.close) {
              d.dec++; d.decVol += bar.volume ?? 0;
            } else {
              d.unch++;
            }
            const m50 = sma50[i];
            if (m50 !== null && m50 !== undefined) {
              d.known50++;
              if (bar.close > m50) d.above50++;
            }
            const m200 = sma200[i];
            if (m200 !== null && m200 !== undefined) {
              d.known200++;
              if (bar.close > m200) d.above200++;
            }
            // 52-week extremes only for the recent window (cost bound).
            if (i >= bars.length - 70 && i >= 251) {
              const year = bars.slice(i - 251, i + 1);
              const hi = Math.max(...year.map((b) => b.high ?? b.close));
              const lo = Math.min(...year.map((b) => b.low ?? b.close));
              if ((bar.high ?? bar.close) >= hi) d.newHighs++;
              if ((bar.low ?? bar.close) <= lo) d.newLows++;
            }
          }
        }
        const breadthDays = [...byDate.values()]
          .sort((a, b) => a.date.localeCompare(b.date))
          .filter((d) => d.adv + d.dec + d.unch >= 100);
        const ratioAdjNet = breadthDays.map((d) =>
          d.adv + d.dec > 0 ? ((d.adv - d.dec) / (d.adv + d.dec)) * 1000 : 0);
        const ema19 = emaOf(ratioAdjNet, 19);
        const ema39 = emaOf(ratioAdjNet, 39);
        const mcclellan = breadthDays.map((_, i) => {
          const a = ema19[i]; const b = ema39[i];
          return a !== null && a !== undefined && b !== null && b !== undefined
            ? a - b : null;
        });
        let summation = 0;
        const summationSeries = mcclellan.map((v) => {
          if (v !== null) summation += v;
          return v === null ? null : summation;
        });
        const trinOf = (d: DayBreadth): number | null =>
          d.dec > 0 && d.adv > 0 && d.decVol > 0 && d.advVol > 0
            ? (d.adv / d.dec) / (d.advVol / d.decVol) : null;
        const breadthPointsAll = breadthDays.map((d, i) => {
          const last10 = breadthDays.slice(Math.max(0, i - 9), i + 1);
          const adv10 = last10.reduce((s, x) => s + x.adv, 0);
          const dec10 = last10.reduce((s, x) => s + x.dec, 0);
          const trin10 = last10
            .map(trinOf).filter((v): v is number => v !== null);
          return {
            date: d.date,
            pctAbove50: d.known50 > 0 ? (d.above50 / d.known50) * 100 : null,
            pctAbove200: d.known200 > 0 ? (d.above200 / d.known200) * 100 : null,
            advDeclRatio10d: dec10 > 0 ? adv10 / dec10 : null,
            mcclellan: mcclellan[i] ?? null,
            trin10d: trin10.length >= 5 ? mean(trin10) : null,
          };
        });
        const lastBreadth = breadthDays[breadthDays.length - 1] ?? null;
        const lastPoint = breadthPointsAll[breadthPointsAll.length - 1] ?? null;
        const breadth = {
          advancers: lastBreadth?.adv ?? 0,
          decliners: lastBreadth?.dec ?? 0,
          unchanged: lastBreadth?.unch ?? 0,
          advDeclRatio: lastBreadth && lastBreadth.dec > 0
            ? lastBreadth.adv / lastBreadth.dec : null,
          pctAbove50: lastPoint?.pctAbove50 ?? null,
          pctAbove200: lastPoint?.pctAbove200 ?? null,
          newHighs52w: lastBreadth?.newHighs ?? 0,
          newLows52w: lastBreadth?.newLows ?? 0,
          mcclellanOscillator: mcclellan[mcclellan.length - 1] ?? null,
          mcclellanSummation: summationSeries[summationSeries.length - 1] ?? null,
          trin: lastBreadth ? trinOf(lastBreadth) : null,
          trin10dAvg: lastPoint?.trin10d ?? null,
          sample: lastBreadth
            ? lastBreadth.adv + lastBreadth.dec + lastBreadth.unch : 0,
          points: breadthPointsAll.slice(-300),
        };

        // ---- Characteristic factor quintiles (monthly) ----
        const monthlySince = asOf ? shiftDate(asOf, -365 * 8) : "2016-01-01";
        // Month-end close must come from the max-date row itself.
        // SQLite's bare-column rule only guarantees that with a single
        // min/max aggregate, and this query also sums dollar volume,
        // so aggregate first, then fetch closes on the month-end dates
        // and join in memory.
        const monthlyAgg = await db.select({
          symbol: schema.priceHistoryCanonical.symbol,
          month: sql<string>`substr(${schema.priceHistoryCanonical.date}, 1, 7)`,
          date: sql<string>`max(${schema.priceHistoryCanonical.date})`,
          dollarVolume: sql<number>`sum(${schema.priceHistoryCanonical.close} * coalesce(${schema.priceHistoryCanonical.volume}, 0))`,
        }).from(schema.priceHistoryCanonical)
          .where(sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join([...symbols, "SPY"].map((s) => sql`${s}`), sql`, `)})
            AND ${schema.priceHistoryCanonical.date} >= ${monthlySince}`)
          .groupBy(schema.priceHistoryCanonical.symbol, sql`substr(${schema.priceHistoryCanonical.date}, 1, 7)`)
          .orderBy(schema.priceHistoryCanonical.symbol, sql`substr(${schema.priceHistoryCanonical.date}, 1, 7)`);
        const monthEndDates = [...new Set(monthlyAgg.map((r) => r.date))];
        const monthEndCloses = monthEndDates.length > 0
          ? await db.select({
              symbol: schema.priceHistoryCanonical.symbol,
              date: schema.priceHistoryCanonical.date,
              close: schema.priceHistoryCanonical.close,
            }).from(schema.priceHistoryCanonical)
              .where(sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join([...symbols, "SPY"].map((s) => sql`${s}`), sql`, `)})
                AND ${schema.priceHistoryCanonical.date} IN (${sql.join(monthEndDates.map((d) => sql`${d}`), sql`, `)})`)
          : [];
        const closeBySymbolDate = new Map(
          monthEndCloses.map((r) => [`${r.symbol}|${r.date}`, r.close]),
        );
        const monthlyRows = monthlyAgg.flatMap((r) => {
          const close = closeBySymbolDate.get(`${r.symbol}|${r.date}`);
          return close !== undefined ? [{ ...r, close }] : [];
        });
        const months = [...new Set(monthlyRows.map((r) => r.month))].sort();
        const monthIndex = new Map(months.map((m, i) => [m, i]));
        interface MonthBar { close: number; dollarVolume: number }
        const monthlyBy = new Map<string, (MonthBar | null)[]>();
        for (const r of monthlyRows) {
          let arr = monthlyBy.get(r.symbol);
          if (!arr) {
            arr = new Array(months.length).fill(null);
            monthlyBy.set(r.symbol, arr);
          }
          const idx = monthIndex.get(r.month);
          if (idx !== undefined) {
            arr[idx] = { close: r.close, dollarVolume: Number(r.dollarVolume) || 0 };
          }
        }
        const monthlyRet = (symbol: string, i: number): number | null => {
          const arr = monthlyBy.get(symbol);
          const cur = arr?.[i];
          const prev = arr?.[i - 1];
          return cur && prev && prev.close > 0 ? cur.close / prev.close - 1 : null;
        };
        const spyMonthlyRets = months.map((_, i) => monthlyRet("SPY", i));
        const factorDefs: {
          key: string; labelKo: string; definitionKo: string;
          score: (symbol: string, i: number) => number | null;
        }[] = [
          {
            key: "momentum", labelKo: "모멘텀 12-1",
            definitionKo: "형성월 직전 12개월 중 최근 1개월을 제외한 수익률 상위 20% 매수·하위 20% 매도",
            score: (s, i) => {
              const arr = monthlyBy.get(s);
              const skip = arr?.[i - 1];
              const base = arr?.[i - 12];
              return skip && base && base.close > 0
                ? skip.close / base.close - 1 : null;
            },
          },
          {
            key: "reversal", labelKo: "단기 반전 1개월",
            definitionKo: "직전 1개월 하락폭이 큰 하위 20% 매수·상승폭이 큰 상위 20% 매도",
            score: (s, i) => {
              const r = monthlyRet(s, i);
              return r === null ? null : -r;
            },
          },
          {
            key: "lowvol", labelKo: "저변동성",
            definitionKo: "직전 12개월 월수익률 표준편차가 낮은 20% 매수·높은 20% 매도",
            score: (s, i) => {
              const rets: number[] = [];
              for (let j = i - 11; j <= i; j++) {
                const r = monthlyRet(s, j);
                if (r === null) return null;
                rets.push(r);
              }
              const sd = stdev(rets);
              return sd === null ? null : -sd;
            },
          },
          {
            key: "lowbeta", labelKo: "저베타",
            definitionKo: "직전 36개월 SPY 대비 월간 베타가 낮은 20% 매수·높은 20% 매도",
            score: (s, i) => {
              const a: number[] = []; const b: number[] = [];
              for (let j = i - 35; j <= i; j++) {
                const ra = monthlyRet(s, j);
                const rb = spyMonthlyRets[j] ?? null;
                if (ra === null || rb === null) return null;
                a.push(ra); b.push(rb);
              }
              const reg = regression(a, b);
              return reg ? -reg.beta : null;
            },
          },
          {
            key: "liquidity", labelKo: "유동성 (거래대금)",
            definitionKo: "직전 3개월 평균 거래대금이 큰 20% 매수·작은 20% 매도 (유동성 프리미엄의 반대 방향 점검용)",
            score: (s, i) => {
              const arr = monthlyBy.get(s);
              const vals = [arr?.[i - 2], arr?.[i - 1], arr?.[i]]
                .filter((v): v is MonthBar => v !== null && v !== undefined)
                .map((v) => v.dollarVolume);
              const m = vals.length === 3 ? mean(vals) : null;
              return m !== null && m > 0 ? Math.log(m) : null;
            },
          },
        ];
        // The final month is usually incomplete (prices through the
        // as-of date, not month-end). Treating its month-to-date move
        // as a full monthly return would contaminate the last
        // formation, so factors use completed months only; current
        // membership is scored at the latest completed month-end.
        const lastMonth = months[months.length - 1] ?? "";
        const monthComplete = asOf !== null
          && asOf.slice(0, 7) === lastMonth
          && Number(asOf.slice(8, 10)) >= 28;
        const effectiveMonths = monthComplete ? months.length : months.length - 1;
        const factors = factorDefs.map((def) => {
          interface Formation {
            month: string; top: string[]; bottom: string[];
            lsReturn: number; topReturn: number; universeReturn: number;
            eligible: number;
          }
          const formations: Formation[] = [];
          // Formation at month i uses data through i; return is i+1.
          for (let i = 36; i < effectiveMonths - 1; i++) {
            const scored: { symbol: string; score: number; next: number }[] = [];
            for (const symbol of symbols) {
              const score = def.score(symbol, i);
              const next = monthlyRet(symbol, i + 1);
              if (score !== null && next !== null && Number.isFinite(score)) {
                scored.push({ symbol, score, next });
              }
            }
            if (scored.length < 100) continue;
            const formation = quintileFormation(scored);
            if (!formation) continue;
            formations.push({
              month: months[i + 1] ?? "",
              top: formation.top,
              bottom: formation.bottom,
              lsReturn: formation.lsReturn,
              topReturn: formation.topReturn,
              universeReturn: formation.universeReturn,
              eligible: scored.length,
            });
          }
          const recent = formations.slice(-60);
          const ls = recent.map((f) => f.lsReturn);
          // Long-short is a zero-investment excess return already;
          // subtracting the risk-free rate again would double-count.
          const lsStats = factorLongShortStats(ls);
          const points = recent.map((f) => ({ date: `${f.month}-01`, f }));
          let topLevel = 100; let uniLevel = 100;
          const chartPoints = points.map(({ date, f }) => {
            topLevel *= 1 + f.topReturn;
            uniLevel *= 1 + f.universeReturn;
            return {
              date,
              longShort: null as number | null,
              topQuintile: topLevel,
              universe: uniLevel,
            };
          });
          // Long-short cumulative needs its own pass in order.
          let lsLevel = 100;
          recent.forEach((f, i) => {
            lsLevel *= 1 + f.lsReturn;
            const row = chartPoints[i];
            if (row) row.longShort = lsLevel;
          });
          const turnovers: number[] = [];
          for (let i = 1; i < recent.length; i++) {
            const prev = new Set([
              ...(recent[i - 1]?.top ?? []), ...(recent[i - 1]?.bottom ?? []),
            ]);
            const cur = [
              ...(recent[i]?.top ?? []), ...(recent[i]?.bottom ?? []),
            ];
            if (cur.length > 0) {
              const overlap = cur.filter((s) => prev.has(s)).length;
              turnovers.push((1 - overlap / cur.length) * 100);
            }
          }
          // Current membership: score at the latest month (no next
          // return yet).
          const latestI = effectiveMonths - 1;
          const currentScored = symbols
            .map((symbol) => ({ symbol, score: def.score(symbol, latestI) }))
            .filter((x): x is { symbol: string; score: number } =>
              x.score !== null && Number.isFinite(x.score))
            .sort((a, b) => b.score - a.score);
          return {
            key: def.key,
            labelKo: def.labelKo,
            definitionKo: def.definitionKo,
            months: recent.length,
            from: recent[0]?.month ?? null,
            to: recent[recent.length - 1]?.month ?? null,
            longShortAnnReturnPct: lsStats.annReturnPct,
            longShortVolPct: lsStats.volPct,
longShortSharpe: lsStats.sharpe,
            longShortMaxDrawdownPct: recent.length > 0 ? lsStats.maxDrawdownPct : null,
longShortHitRatePct: lsStats.hitRatePct,
            topQuintileAnnReturnPct: geoAnnMonthly(recent.map((f) => f.topReturn)),
            universeAnnReturnPct: geoAnnMonthly(recent.map((f) => f.universeReturn)),
            avgTurnoverPct: mean(turnovers),
            eligibleLatest: currentScored.length,
            currentTop: currentScored.slice(0, 10).map((x) => x.symbol),
            currentBottom: currentScored.slice(-10).reverse().map((x) => x.symbol),
            points: chartPoints,
          };
        });

        // ---- Cross-asset correlations ----
        const crossSince = asOf ? shiftDate(asOf, -560) : "2024-01-01";
        const etfBars = await loadBars(ctx, ["SPY", "QQQ", "IWM", "DIA"], crossSince);
        const crossIndicators = await loadIndicators(ctx, [
          "fred:VIXCLS", "fred:DTWEXBGS", "fred:DCOILWTICO", "fred:DGS10",
          "fred:BAMLH0A0HYM2", "fred:BAMLC0A0CM", "fred:DFII10", "fred:DEXKOUS",
        ], crossSince);
        const changeMap = (
          points: { date: string; value: number }[],
          mode: "log" | "diffBp",
        ): Map<string, number> => {
          const out = new Map<string, number>();
          for (let i = 1; i < points.length; i++) {
            const prev = points[i - 1];
            const cur = points[i];
            if (!prev || !cur) continue;
            if (daysBetween(prev.date, cur.date) > 10) continue;
            out.set(cur.date, mode === "log"
              ? (prev.value > 0 && cur.value > 0
                ? Math.log(cur.value / prev.value) * 100 : NaN)
              : (cur.value - prev.value) * 100);
          }
          return out;
        };
        const crossDefs: { labelKo: string; changes: Map<string, number> }[] = [
          ...(["SPY", "QQQ", "IWM", "DIA"] as const).map((s) => ({
            labelKo: s,
            changes: changeMap(
              (etfBars.get(s) ?? []).map((b) => ({ date: b.date, value: b.close })),
              "log",
            ),
          })),
          { labelKo: "VIX", changes: changeMap(crossIndicators.get("fred:VIXCLS") ?? [], "log") },
          { labelKo: "달러지수", changes: changeMap(crossIndicators.get("fred:DTWEXBGS") ?? [], "log") },
          { labelKo: "원/달러", changes: changeMap(crossIndicators.get("fred:DEXKOUS") ?? [], "log") },
          { labelKo: "WTI", changes: changeMap(crossIndicators.get("fred:DCOILWTICO") ?? [], "log") },
          { labelKo: "국채 10년 (bp)", changes: changeMap(crossIndicators.get("fred:DGS10") ?? [], "diffBp") },
          { labelKo: "실질금리 10년 (bp)", changes: changeMap(crossIndicators.get("fred:DFII10") ?? [], "diffBp") },
          { labelKo: "하이일드 OAS (bp)", changes: changeMap(crossIndicators.get("fred:BAMLH0A0HYM2") ?? [], "diffBp") },
          { labelKo: "투자등급 OAS (bp)", changes: changeMap(crossIndicators.get("fred:BAMLC0A0CM") ?? [], "diffBp") },
        ];
        const commonDates = crossDefs
          .map((d) => new Set(d.changes.keys()))
          .reduce<string[]>((acc, set, i) =>
            i === 0 ? [...set] : acc.filter((d) => set.has(d)), [])
          .sort()
          .slice(-252);
        const alignedCross = crossDefs.map((d) =>
          commonDates.map((date) => d.changes.get(date) ?? NaN));
        const crossAsset = {
          labels: crossDefs.map((d) => d.labelKo),
          matrix: crossDefs.map((d, i) => ({
            labelKo: d.labelKo,
            values: crossDefs.map((_, j) =>
              correlation(alignedCross[i] ?? [], alignedCross[j] ?? [])),
          })),
          sample: commonDates.length,
          from: commonDates[0] ?? null,
          to: commonDates[commonDates.length - 1] ?? null,
          rolling: commonDates
            .map((date, i) => {
              if (i < 62) return null;
              const slice = (idx: number) =>
                (alignedCross[idx] ?? []).slice(i - 62, i + 1);
              return {
                date,
                spyVix: correlation(slice(0), slice(4)),
                spyHy: correlation(slice(0), slice(10)),
                spyYield10: correlation(slice(0), slice(8)),
              };
            })
            .filter((r): r is NonNullable<typeof r> => r !== null)
            .filter((_, i, arr) => i % 5 === 0 || i === arr.length - 1),
        };

        // ---- Rates: forwards, curvature, real/breakeven ----
        const curveIds = [
          "fred:DGS3MO", "fred:DGS1", "fred:DGS2", "fred:DGS5",
          "fred:DGS7", "fred:DGS10", "fred:DGS20", "fred:DGS30",
        ];
        const curveObs = await loadIndicators(ctx, curveIds, "2000-01-01");
        const curveByDate = new Map<string, Map<string, number>>();
        for (const id of curveIds) {
          for (const p of curveObs.get(id) ?? []) {
            let row = curveByDate.get(p.date);
            if (!row) { row = new Map(); curveByDate.set(p.date, row); }
            row.set(id, p.value);
          }
        }
        const forward = (yShort: number, tShort: number, yLong: number, tLong: number) =>
          (((1 + yLong / 100) ** tLong / (1 + yShort / 100) ** tShort)
            ** (1 / (tLong - tShort)) - 1) * 100;
        const curveSeries = (
          pick: (row: Map<string, number>) => number | null,
        ): Obs[] => [...curveByDate.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .flatMap(([date, row]) => {
            const v = pick(row);
            return v !== null && Number.isFinite(v) ? [{ date, value: v }] : [];
          });
        const get = (row: Map<string, number>, id: string) => row.get(id) ?? null;
        const fwd1y1y = curveSeries((r) => {
          const a = get(r, "fred:DGS1"); const b = get(r, "fred:DGS2");
          return a !== null && b !== null ? forward(a, 1, b, 2) : null;
        });
        const fwd2y3y = curveSeries((r) => {
          const a = get(r, "fred:DGS2"); const b = get(r, "fred:DGS5");
          return a !== null && b !== null ? forward(a, 2, b, 5) : null;
        });
        const fwd5y5y = curveSeries((r) => {
          const a = get(r, "fred:DGS5"); const b = get(r, "fred:DGS10");
          return a !== null && b !== null ? forward(a, 5, b, 10) : null;
        });
        const fwd10y10y = curveSeries((r) => {
          const a = get(r, "fred:DGS10"); const b = get(r, "fred:DGS20");
          return a !== null && b !== null ? forward(a, 10, b, 20) : null;
        });
        const curvature = curveSeries((r) => {
          const y2 = get(r, "fred:DGS2");
          const y5 = get(r, "fred:DGS5");
          const y10 = get(r, "fred:DGS10");
          return y2 !== null && y5 !== null && y10 !== null
            ? (2 * y5 - y2 - y10) * 100 : null;
        });
        const slope10y2y = curveSeries((r) => {
          const a = get(r, "fred:DGS2"); const b = get(r, "fred:DGS10");
          return a !== null && b !== null ? (b - a) * 100 : null;
        });
        const longIds = [
          "fred:DFII5", "fred:DFII10", "fred:DFII30",
          "fred:T5YIE", "fred:T10YIE", "fred:T5YIFR",
          "fred:BAMLH0A0HYM2", "fred:BAMLC0A0CM", "fred:DAAA", "fred:DBAA",
          "fred:NFCI", "fred:STLFSI4", "fred:VIXCLS", "fred:DTWEXBGS",
          "fred:DFF",
        ];
        const longObs = await loadIndicators(ctx, longIds, "2000-01-01");
        const rates = [
          summarizeSeries("선도금리 1년 후 1년 (1y1y)", "%", fwd1y1y,
            "패러 수익률에서 근사: ((1+y2)^2/(1+y1))−1"),
          summarizeSeries("선도금리 2년 후 3년 (2y3y)", "%", fwd2y3y,
            "패러 수익률 근사 선도금리"),
          summarizeSeries("선도금리 5년 후 5년 (5y5y)", "%", fwd5y5y,
            "패러 수익률 근사 선도금리"),
          summarizeSeries("선도금리 10년 후 10년 (10y10y)", "%", fwd10y10y,
            "패러 수익률 근사 선도금리"),
          summarizeSeries("곡선 곡률 (2·5년−2년−10년)", "bp", curvature,
            "양수면 중간 만기가 상대적으로 비쌈(버터플라이)"),
          summarizeSeries("기울기 10년−2년", "bp", slope10y2y,
            "공통 관측일 기준"),
          summarizeSeries("실질금리 5년 (TIPS)", "%", longObs.get("fred:DFII5") ?? [],
            "FRED DFII5"),
          summarizeSeries("실질금리 10년 (TIPS)", "%", longObs.get("fred:DFII10") ?? [],
            "FRED DFII10"),
          summarizeSeries("실질금리 30년 (TIPS)", "%", longObs.get("fred:DFII30") ?? [],
            "FRED DFII30"),
          summarizeSeries("손익분기 인플레이션 5년", "%", longObs.get("fred:T5YIE") ?? [],
            "FRED T5YIE (명목−실질, 유동성 프리미엄 포함)"),
          summarizeSeries("손익분기 인플레이션 10년", "%", longObs.get("fred:T10YIE") ?? [],
            "FRED T10YIE"),
          summarizeSeries("5년 후 5년 기대인플레이션", "%", longObs.get("fred:T5YIFR") ?? [],
            "FRED T5YIFR"),
        ];

        // ---- Credit gaps, ratios, equity betas ----
        const hy = longObs.get("fred:BAMLH0A0HYM2") ?? [];
        const ig = longObs.get("fred:BAMLC0A0CM") ?? [];
        const igByDate = new Map(ig.map((p) => [p.date, p.value]));
        const hyIgGap: Obs[] = hy.flatMap((p) => {
          const other = igByDate.get(p.date);
          return other !== undefined
            ? [{ date: p.date, value: (p.value - other) * 100 }] : [];
        });
        const hyIgRatio: Obs[] = hy.flatMap((p) => {
          const other = igByDate.get(p.date);
          return other !== undefined && other > 0
            ? [{ date: p.date, value: p.value / other }] : [];
        });
        const aaa = longObs.get("fred:DAAA") ?? [];
        const baa = longObs.get("fred:DBAA") ?? [];
        const aaaByDate = new Map(aaa.map((p) => [p.date, p.value]));
        const baaAaa: Obs[] = baa.flatMap((p) => {
          const other = aaaByDate.get(p.date);
          return other !== undefined
            ? [{ date: p.date, value: (p.value - other) * 100 }] : [];
        });
        // Spread equity beta: non-overlapping 5-trading-day changes.
        const spyBarsAll = await loadBars(ctx, ["SPY"], crossSince);
        const spyCloseByDate = new Map(
          (spyBarsAll.get("SPY") ?? []).map((b) => [b.date, b.close]),
        );
        const spreadBeta = (points: Obs[]): { beta: number | null; r2: number | null; n: number } => {
          const alignedPts = points.filter((p) => spyCloseByDate.has(p.date));
          const xs: number[] = []; const ys: number[] = [];
          for (let i = 5; i < alignedPts.length; i += 5) {
            const cur = alignedPts[i];
            const prev = alignedPts[i - 5];
            if (!cur || !prev) continue;
            const spyCur = spyCloseByDate.get(cur.date) ?? 0;
            const spyPrev = spyCloseByDate.get(prev.date) ?? 0;
            if (spyCur <= 0 || spyPrev <= 0) continue;
            xs.push((spyCur / spyPrev - 1) * 100);
            ys.push((cur.value - prev.value) * 100);
          }
          const reg = regression(ys, xs);
          return { beta: reg?.beta ?? null, r2: reg?.r2 ?? null, n: xs.length };
        };
        const hyBeta = spreadBeta(hy);
        const igBeta = spreadBeta(ig);
        const credit = [
          summarizeSeries("하이일드 OAS", "bp",
            hy.map((p) => ({ date: p.date, value: p.value * 100 })),
            "ICE BofA 하이일드 OAS (FRED 공개 약 3년)"),
          summarizeSeries("투자등급 OAS", "bp",
            ig.map((p) => ({ date: p.date, value: p.value * 100 })),
            "ICE BofA 투자등급 OAS (FRED 공개 약 3년)"),
          summarizeSeries("하이일드−투자등급 OAS 격차", "bp", hyIgGap,
            "같은 날짜 공통 관측만"),
          summarizeSeries("하이일드/투자등급 OAS 비율", "배", hyIgRatio,
            "같은 날짜 공통 관측만"),
          summarizeSeries("무디스 Baa−Aaa 수익률 격차", "bp", baaAaa,
            "장기 신용 등급 격차 (ICE OAS와 병합하지 않음)"),
          {
            labelKo: "하이일드 스프레드 주식 베타",
            value: hyBeta.beta, unit: "bp / SPY 1%",
            change1m: null, change1y: null, percentile: null,
            sampleFrom: hy[0]?.date ?? null,
            sampleTo: hy[hy.length - 1]?.date ?? null,
            sample: hyBeta.n,
            formulaKo: `5거래일 비중첩 변화 회귀 (R² ${hyBeta.r2 !== null ? hyBeta.r2.toFixed(2) : "—"})`,
          },
          {
            labelKo: "투자등급 스프레드 주식 베타",
            value: igBeta.beta, unit: "bp / SPY 1%",
            change1m: null, change1y: null, percentile: null,
            sampleFrom: ig[0]?.date ?? null,
            sampleTo: ig[ig.length - 1]?.date ?? null,
            sample: igBeta.n,
            formulaKo: `5거래일 비중첩 변화 회귀 (R² ${igBeta.r2 !== null ? igBeta.r2.toFixed(2) : "—"})`,
          },
        ];

        // ---- Macro momentum ----
        const macroIds = [
          "fred:CPIAUCSL", "fred:CPILFESL", "fred:PCEPI", "fred:PCEPILFE",
          "fred:UNRATE", "fred:PAYEMS", "fred:CIVPART", "fred:ICSA",
          "bea:GDP_GROWTH_Q",
        ];
        const macroObs = await loadIndicators(ctx, macroIds, "2000-01-01");
        const inflationRow = (labelKo: string, id: string) => {
          const points = macroObs.get(id) ?? [];
          const last = points[points.length - 1] ?? null;
          const back = (months: number): Obs | null => {
            if (!last) return null;
            const target = shiftDate(last.date, -Math.round(months * 30.44));
            let best: Obs | null = null;
            for (const p of points) {
              if (Math.abs(daysBetween(target, p.date)) <= 20) best = p;
            }
            return best;
          };
          const ann = (months: number): number | null => {
            const base = back(months);
            return last && base && base.value > 0
              ? ((last.value / base.value) ** (12 / months) - 1) * 100 : null;
          };
          return {
            labelKo,
            value: ann(12),
            unit: "% (전년동월비)",
            change1m: ann(3),
            change1y: ann(6),
            percentile: null,
            sampleFrom: points[0]?.date ?? null,
            sampleTo: last?.date ?? null,
            sample: points.length,
            formulaKo: "값=전년동월비, 1개월 변화 열=3개월 연율, 1년 변화 열=6개월 연율 (지수에서 계산)",
          };
        };
        const unrate = macroObs.get("fred:UNRATE") ?? [];
        const sahm = ((): number | null => {
          if (unrate.length < 15) return null;
          const avg3 = (endIdx: number): number | null => {
            const slice = unrate.slice(endIdx - 2, endIdx + 1);
            return slice.length === 3 ? mean(slice.map((p) => p.value)) : null;
          };
          const current = avg3(unrate.length - 1);
          if (current === null) return null;
          let minPrior = Infinity;
          for (let i = unrate.length - 13; i < unrate.length - 1; i++) {
            const v = avg3(i);
            if (v !== null) minPrior = Math.min(minPrior, v);
          }
          return Number.isFinite(minPrior) ? current - minPrior : null;
        })();
        const payems = macroObs.get("fred:PAYEMS") ?? [];
        const payroll3m = ((): number | null => {
          if (payems.length < 4) return null;
          const changes: number[] = [];
          for (let i = payems.length - 3; i < payems.length; i++) {
            const cur = payems[i];
            const prev = payems[i - 1];
            if (cur && prev) changes.push(cur.value - prev.value);
          }
          return changes.length === 3 ? mean(changes) : null;
        })();
        const icsa = macroObs.get("fred:ICSA") ?? [];
        const icsa4w = icsa.length >= 4
          ? mean(icsa.slice(-4).map((p) => p.value)) : null;
        const finCond = (
          labelKo: string, id: string, unit: string,
        ): z.infer<typeof tableRowSchema> => {
          const points = longObs.get(id) ?? [];
          const last = points[points.length - 1] ?? null;
          const decade = last
            ? points.filter((p) => p.date >= shiftDate(last.date, -3650))
            : [];
          const m = mean(decade.map((p) => p.value));
          const sd = stdev(decade.map((p) => p.value));
          const zScore = last && m !== null && sd !== null && sd > 0
            ? (last.value - m) / sd : null;
          const row = summarizeSeries(labelKo, unit, points,
            `최근 10년 z-score ${zScore !== null ? zScore.toFixed(2) : "—"} · 백분위는 최근 10년 기준`,
            last ? shiftDate(last.date, -3650) : null);
          return row;
        };
        const macro = [
          inflationRow("CPI 물가 모멘텀", "fred:CPIAUCSL"),
          inflationRow("근원 CPI 물가 모멘텀", "fred:CPILFESL"),
          inflationRow("PCE 물가 모멘텀", "fred:PCEPI"),
          inflationRow("근원 PCE 물가 모멘텀", "fred:PCEPILFE"),
          {
            labelKo: "샴 규칙 지표 (Sahm)",
            value: sahm, unit: "%p",
            change1m: null, change1y: null, percentile: null,
            sampleFrom: unrate[0]?.date ?? null,
            sampleTo: unrate[unrate.length - 1]?.date ?? null,
            sample: unrate.length,
            formulaKo: "실업률 3개월 평균 − 직전 12개월 중 3개월 평균 최저값. 0.50%p 이상이 역사적 침체 신호 구간. 수정된 최신 실업률 기준이라 실시간 빈티지와 다를 수 있음",
          },
          {
            labelKo: "비농업 고용 3개월 평균 증가",
            value: payroll3m, unit: "천 명/월",
            change1m: null, change1y: null, percentile: null,
            sampleFrom: payems[0]?.date ?? null,
            sampleTo: payems[payems.length - 1]?.date ?? null,
            sample: payems.length,
            formulaKo: "PAYEMS 수준의 전월 차이를 최근 3개월 평균",
          },
          summarizeSeries("실업률", "%", unrate, "FRED UNRATE (BLS)"),
          summarizeSeries("경제활동참가율", "%",
            macroObs.get("fred:CIVPART") ?? [], "FRED CIVPART"),
          {
            labelKo: "신규 실업수당 청구 4주 평균",
            value: icsa4w, unit: "건",
            change1m: null, change1y: null,
            percentile: icsa4w !== null
              ? percentileRank(
                icsa.slice(-520).map((p) => p.value), icsa4w) : null,
            sampleFrom: icsa[Math.max(0, icsa.length - 520)]?.date ?? null,
            sampleTo: icsa[icsa.length - 1]?.date ?? null,
            sample: Math.min(520, icsa.length),
            formulaKo: "최근 4주 평균, 백분위는 최근 약 10년 주간 관측 기준",
          },
          finCond("금융여건 NFCI", "fred:NFCI", "지수"),
          finCond("금융스트레스 STLFSI4", "fred:STLFSI4", "지수"),
          finCond("VIX", "fred:VIXCLS", "지수"),
          finCond("달러지수 (광의)", "fred:DTWEXBGS", "지수"),
        ];
        const dff = longObs.get("fred:DFF") ?? [];
        const corePce = macro.find((r) => r.labelKo.startsWith("근원 PCE"));
        const gdpGrowth = macroObs.get("bea:GDP_GROWTH_Q") ?? [];
        return {
          asOf,
          breadth,
          factors,
          crossAsset,
          rates,
          credit,
          macro,
          taylorInputs: {
            policyRatePct: dff[dff.length - 1]?.value ?? null,
            policyRateDate: dff[dff.length - 1]?.date ?? null,
            corePceYoyPct: corePce?.value ?? null,
            unemploymentPct: unrate[unrate.length - 1]?.value ?? null,
            realGdpGrowthPct: gdpGrowth[gdpGrowth.length - 1]?.value ?? null,
          },
          notes: [
            "시장 폭·팩터는 현재 S&P 500 구성종목 기준이라 지수에서 제외된 기업이 빠져 생존편향이 있습니다. 수익률은 배당 제외 가격수익률이며 거래비용·세금·공매도 비용을 반영하지 않았습니다.",
            "팩터는 월말 특성으로 5분위를 만들고 다음 달 동일가중 수익률을 측정합니다. 특성은 형성 시점까지의 데이터만 사용합니다. 롱숏 누적 곡선은 월별 롱숏 수익률 차이를 복리로 연결한 표시입니다. 롱숏 샤프는 무위험수익률을 차감하지 않습니다(롱숏 자체가 초과수익). 연율 수익률은 기하(복리) 연율입니다.",
            "맥클렐런 오실레이터는 비율조정 순상승종목수((상승−하락)/(상승+하락)×1000)의 19일−39일 지수이동평균 차이, 합산지수는 최근 약 560거래일 구간의 누적합이라 절대 수준보다 방향을 봅니다. TRIN은 (상승/하락 종목수)÷(상승/하락 거래량)입니다. 팩터는 완성된 월말까지만 사용하고 진행 중인 달의 부분 수익률은 제외합니다.",
            "상관행렬은 공통 거래일 일별 변화 기준입니다. 주가·VIX·환율·유가는 로그 변화(%), 금리·스프레드는 bp 변화입니다. ICE OAS 공개 범위가 약 3년이라 표본이 그 구간으로 제한됩니다.",
            "선도금리는 패러 수익률곡선에서 근사한 값으로, 제로금리곡선·기간프리미엄을 분리한 선도금리와 다릅니다. 손익분기 인플레이션에는 유동성·위험 프리미엄이 섞여 있습니다.",
            "물가 모멘텀 표의 열은 값=전년동월비, 다음 열=3개월 연율, 그다음 열=6개월 연율입니다. 샴 규칙은 수정된 최신 실업률로 계산해 실시간 발표 당시 값과 다를 수 있습니다.",
          ],
        };
          },
        );
        return {
          ...snap.payload,
          snapshot: { computedAt: snap.computedAt, fromCache: snap.fromCache, persisted: snap.persisted },
        };
      },
    }),
  };
}
