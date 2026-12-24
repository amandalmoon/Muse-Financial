// Pure finance math shared by server actions, client calculators and
// scripts/formula-check.ts. Keeping one implementation means the
// regression tests exercise the exact code the screens run (PRAC,
// FACTOR, DCF, bond, Greeks, screener ratios), not a copy.
//
// Conventions (practitioner definitions, fixed in the 2026-12-21
// formula audit):
// - Black-Scholes-Merton with continuous dividend yield q; vega/rho
//   per 1 percentage point, theta per calendar day.
// - Bond dirty price discounts by the fractional first coupon period;
//   accrued is actual/actual within the coupon period; clean = dirty
//   - accrued. Macaulay/modified duration and convexity are computed
//   on the dirty price.
// - DCF discounts FCFF (FCF + after-tax interest) at WACC, subtracts
//   net debt and noncontrolling interest, divides by diluted shares.
// - Factor long-short is a zero-investment excess return: its Sharpe
//   does NOT subtract the risk-free rate again.
// - Screener ratios use same-period revenue for margins; ROE is
//   annual net income over latest equity (periods may differ, gated
//   upstream); debt ratio is liabilities/assets.

export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937
    + t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}
export const normPdf = (x: number): number =>
  Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);

export interface BsInput {
  S: number; K: number; T: number; vol: number; rate: number; q: number;
}

export function bsPrice(type: "call" | "put", { S, K, T, vol, rate, q }: BsInput): number {
  if (T <= 0) return type === "call" ? Math.max(0, S - K) : Math.max(0, K - S);
  if (vol <= 0) {
    const fwd = S * Math.exp(-q * T) - K * Math.exp(-rate * T);
    return type === "call" ? Math.max(0, fwd) : Math.max(0, -fwd);
  }
  const d1 = (Math.log(S / K) + (rate - q + vol * vol / 2) * T) / (vol * Math.sqrt(T));
  const d2 = d1 - vol * Math.sqrt(T);
  return type === "call"
    ? S * Math.exp(-q * T) * normCdf(d1) - K * Math.exp(-rate * T) * normCdf(d2)
    : K * Math.exp(-rate * T) * normCdf(-d2) - S * Math.exp(-q * T) * normCdf(-d1);
}

export function bsGreeks(type: "call" | "put", input: BsInput) {
  const { S, K, T, vol, rate, q } = input;
  const d1 = (Math.log(S / K) + (rate - q + vol * vol / 2) * T) / (vol * Math.sqrt(T));
  const d2 = d1 - vol * Math.sqrt(T);
  const deltaCall = Math.exp(-q * T) * normCdf(d1);
  return {
    d1, d2,
    price: bsPrice(type, input),
    delta: type === "call" ? deltaCall : deltaCall - Math.exp(-q * T),
    gamma: Math.exp(-q * T) * normPdf(d1) / (S * vol * Math.sqrt(T)),
    vegaPerPp: S * Math.exp(-q * T) * normPdf(d1) * Math.sqrt(T) / 100,
    thetaPerDay: (-(S * Math.exp(-q * T) * normPdf(d1) * vol) / (2 * Math.sqrt(T))
      + (type === "call"
        ? q * S * Math.exp(-q * T) * normCdf(d1) - rate * K * Math.exp(-rate * T) * normCdf(d2)
        : -q * S * Math.exp(-q * T) * normCdf(-d1) + rate * K * Math.exp(-rate * T) * normCdf(-d2))) / 365,
    rhoPerPp: (type === "call"
      ? K * T * Math.exp(-rate * T) * normCdf(d2)
      : -K * T * Math.exp(-rate * T) * normCdf(-d2)) / 100,
  };
}

/** Implied vol (%) by bisection; null outside no-arbitrage bounds. */
export function impliedVolPct(
  type: "call" | "put",
  input: Omit<BsInput, "vol">,
  market: number,
): number | null {
  let lo = 0.001; let hi = 5;
  const pLo = bsPrice(type, { ...input, vol: lo });
  const pHi = bsPrice(type, { ...input, vol: hi });
  if (!(market >= pLo && market <= pHi)) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (bsPrice(type, { ...input, vol: mid }) < market) lo = mid; else hi = mid;
  }
  return ((lo + hi) / 2) * 100;
}

// ---------------------------------------------------------------- bond

const DAY_MS = 86400000;
function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

export interface BondMath {
  dirty: number; clean: number; accrued: number;
  macaulay: number | null; modified: number | null; convexity: number | null;
  periods: number; prevCoupon: Date; nextCoupon: Date;
  elapsedDays: number; periodDays: number;
}

export function bondMath(
  face: number, couponPct: number, freq: number, yieldPct: number,
  settlement: Date, maturity: Date,
): BondMath {
  const stepMonths = 12 / freq;
  const dates: Date[] = [];
  let d = maturity;
  while (d.getTime() > settlement.getTime() && dates.length < 400) {
    dates.unshift(d);
    d = addMonths(d, -stepMonths);
  }
  const prevCoupon = d;
  const nextCoupon = dates[0] ?? maturity;
  const periodDays = Math.max(1, (nextCoupon.getTime() - prevCoupon.getTime()) / DAY_MS);
  const elapsedDays = Math.max(0, (settlement.getTime() - prevCoupon.getTime()) / DAY_MS);
  const daysToNext = Math.max(0, (nextCoupon.getTime() - settlement.getTime()) / DAY_MS);
  const w = daysToNext / periodDays;
  const coupon = face * couponPct / 100 / freq;
  const accrued = coupon * (elapsedDays / periodDays);
  const y = yieldPct / 100 / freq;
  let dirty = 0; let weighted = 0; let convexSum = 0;
  dates.forEach((_date, i) => {
    const cf = coupon + (i === dates.length - 1 ? face : 0);
    const periods = w + i;
    const pv = cf / (1 + y) ** periods;
    dirty += pv;
    weighted += (periods / freq) * pv;
    convexSum += periods * (periods + 1) * pv;
  });
  const macaulay = dirty > 0 ? weighted / dirty : null;
  const modified = macaulay !== null ? macaulay / (1 + y) : null;
  const convexity = dirty > 0
    ? convexSum / (dirty * (1 + y) ** 2 * freq * freq) : null;
  return {
    dirty, clean: dirty - accrued, accrued, macaulay, modified, convexity,
    periods: dates.length, prevCoupon, nextCoupon,
    elapsedDays: Math.round(elapsedDays), periodDays: Math.round(periodDays),
  };
}

/** YTM (%/yr) from a clean price; null when not bracketed. */
export function bondYtm(
  face: number, couponPct: number, freq: number, cleanPrice: number,
  settlement: Date, maturity: Date,
): number | null {
  const accrued = bondMath(face, couponPct, freq, 0, settlement, maturity).accrued;
  const target = cleanPrice + accrued;
  let lo = -90; let hi = 200;
  const dirtyAt = (yPct: number) =>
    bondMath(face, couponPct, freq, yPct, settlement, maturity).dirty;
  if (cleanPrice <= 0 || target > dirtyAt(lo) || target < dirtyAt(hi)) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (dirtyAt(mid) > target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// ----------------------------------------------------------------- DCF

export interface DcfInput {
  fcffTtm: number | null;
  netDebt: number | null;
  minorityInterest: number | null;
  dilutedShares: number | null;
  growthPct: number;
  discountPct: number; // WACC
  terminalGrowthPct: number;
  years: number;
}

/** Per-share value: FCFF grown at g for `years`, Gordon terminal
 * value at tg, discounted at WACC, less net debt + NCI, / shares. */
export function dcfPerShare(input: DcfInput): number | null {
  const { fcffTtm, netDebt, minorityInterest, dilutedShares } = input;
  const g = input.growthPct; const r = input.discountPct; const tg = input.terminalGrowthPct;
  if (fcffTtm === null || fcffTtm <= 0 || netDebt === null
    || dilutedShares === null || dilutedShares <= 0
    || r <= tg || r <= 0 || g <= -100 || input.years < 1) return null;
  let pv = 0;
  let fcf = fcffTtm;
  for (let i = 1; i <= input.years; i++) {
    fcf *= 1 + g / 100;
    pv += fcf / (1 + r / 100) ** i;
  }
  const tv = (fcf * (1 + tg / 100)) / ((r - tg) / 100);
  pv += tv / (1 + r / 100) ** input.years;
  return (pv - netDebt - (minorityInterest ?? 0)) / dilutedShares;
}

// -------------------------------------------------------------- factor

const meanOf = (xs: number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
function stdevOf(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = meanOf(xs) ?? 0;
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1));
}

/** One monthly formation: score-sorted names with next-month returns.
 * Top quintile long, bottom quintile short, equal weight. */
export function quintileFormation(
  scored: { symbol: string; score: number; next: number }[],
): { top: string[]; bottom: string[]; lsReturn: number; topReturn: number; universeReturn: number } | null {
  if (scored.length < 5) return null;
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const q = Math.floor(sorted.length / 5);
  if (q < 1) return null;
  const top = sorted.slice(0, q);
  const bottom = sorted.slice(-q);
  const topReturn = meanOf(top.map((x) => x.next)) ?? 0;
  const bottomReturn = meanOf(bottom.map((x) => x.next)) ?? 0;
  return {
    top: top.map((x) => x.symbol),
    bottom: bottom.map((x) => x.symbol),
    lsReturn: topReturn - bottomReturn,
    topReturn,
    universeReturn: meanOf(sorted.map((x) => x.next)) ?? 0,
  };
}

/** Long-short monthly return statistics. Sharpe uses the raw LS mean
 * (zero-investment excess return; no second risk-free subtraction). */
export function factorLongShortStats(monthly: number[]): {
  annReturnPct: number | null; volPct: number | null; sharpe: number | null;
  maxDrawdownPct: number; hitRatePct: number | null;
} {
  const growth = monthly.reduce((g, r) => g * (1 + r), 1);
  const annReturnPct = monthly.length > 0 && growth > 0
    ? (growth ** (12 / monthly.length) - 1) * 100 : null;
  const sd = stdevOf(monthly);
  let level = 100; let peak = 100; let worst = 0;
  for (const r of monthly) {
    level *= 1 + r;
    peak = Math.max(peak, level);
    worst = Math.min(worst, (level / peak - 1) * 100);
  }
  return {
    annReturnPct,
    volPct: sd !== null ? sd * Math.sqrt(12) * 100 : null,
    sharpe: sd !== null && sd > 0 ? ((meanOf(monthly) ?? 0) / sd) * Math.sqrt(12) : null,
    maxDrawdownPct: worst,
    hitRatePct: monthly.length > 0
      ? (monthly.filter((r) => r > 0).length / monthly.length) * 100 : null,
  };
}

// ------------------------------------------------------------ screener

export interface ScreenerRatioInput {
  revenue: { value: number; periodEnd: string } | null;
  operating: { value: number; periodEnd: string } | null;
  net: { value: number; periodEnd: string } | null;
  assets: { value: number; periodEnd: string } | null;
  liabilities: { value: number; periodEnd: string } | null;
  equity: { value: number; periodEnd: string } | null;
}

export function screenerRatios(input: ScreenerRatioInput): {
  opMargin: number | null; netMargin: number | null;
  roe: number | null; debtRatio: number | null;
} {
  const { revenue: rev, operating: op, net, assets, liabilities: liab, equity } = input;
  return {
    opMargin: rev && op && rev.value !== 0 && rev.periodEnd === op.periodEnd
      ? (op.value / rev.value) * 100 : null,
    netMargin: rev && net && rev.value !== 0 && rev.periodEnd === net.periodEnd
      ? (net.value / rev.value) * 100 : null,
    roe: net && equity && equity.value !== 0
      ? (net.value / equity.value) * 100 : null,
    debtRatio: assets && liab && assets.value !== 0
      ? (liab.value / assets.value) * 100 : null,
  };
}

// ------------------------------------------------- adjusted / surprise

/** Total return (%) from adjusted closes; price return from closes.
 * Both null when the source did not publish the needed series. */
export function adjustedReturnPct(
  firstAdj: number | null, lastAdj: number | null,
  firstClose: number | null, lastClose: number | null,
): { totalReturnPct: number | null; priceReturnPct: number | null; dividendContributionPct: number | null } {
  const totalReturnPct = firstAdj !== null && lastAdj !== null && firstAdj > 0
    ? (lastAdj / firstAdj - 1) * 100 : null;
  const priceReturnPct = firstClose !== null && lastClose !== null && firstClose > 0
    ? (lastClose / firstClose - 1) * 100 : null;
  return {
    totalReturnPct,
    priceReturnPct,
    dividendContributionPct: totalReturnPct !== null && priceReturnPct !== null
      ? totalReturnPct - priceReturnPct : null,
  };
}

/** Standardized surprise: (actual - consensus) / stdev of past
 * surprises for the same series. Null without a usable history. */
export function surpriseZScore(
  actual: number, consensus: number, pastSurprises: number[],
): number | null {
  const sd = stdevOf(pastSurprises);
  if (sd === null || sd === 0) return null;
  return (actual - consensus) / sd;
}

/** Rebalance trade list toward target weights (fractions of total
 * value incl. cash). Whole-share rounding only when requested; the
 * residual cash after rounding is reported, never hidden. */
export function rebalanceTrades(input: {
  holdings: { symbol: string; shares: number; price: number | null }[];
  cashUsd: number;
  targets: { symbol: string; weight: number }[]; // fractions, may sum < 1 (rest cash)
  wholeShares: boolean;
}): {
  totalValueUsd: number;
  trades: {
    symbol: string; currentShares: number; targetShares: number | null;
    tradeShares: number | null; tradeValueUsd: number | null;
    currentWeightPct: number | null; targetWeightPct: number; price: number | null;
  }[];
  residualCashUsd: number | null;
  turnoverPct: number | null;
} {
  const priceOf = new Map(input.holdings.map((h) => [h.symbol, h.price]));
  const sharesOf = new Map(input.holdings.map((h) => [h.symbol, h.shares]));
  const holdingsValue = input.holdings.reduce(
    (s, h) => s + (h.price !== null ? h.shares * h.price : 0), 0);
  const totalValueUsd = holdingsValue + input.cashUsd;
  const symbols = [...new Set([
    ...input.holdings.map((h) => h.symbol),
    ...input.targets.map((t) => t.symbol),
  ])];
  const targetOf = new Map(input.targets.map((t) => [t.symbol, t.weight]));
  let tradedValue = 0;
  let residualCashUsd: number | null = totalValueUsd > 0 ? input.cashUsd : null;
  const trades = symbols.map((symbol) => {
    const price = priceOf.get(symbol) ?? null;
    const currentShares = sharesOf.get(symbol) ?? 0;
    const targetWeight = targetOf.get(symbol) ?? 0;
    const targetValue = totalValueUsd * targetWeight;
    const rawTargetShares = price !== null && price > 0 ? targetValue / price : null;
    const targetShares = rawTargetShares === null ? null
      : input.wholeShares ? Math.floor(rawTargetShares) : rawTargetShares;
    const tradeShares = targetShares === null ? null : targetShares - currentShares;
    const tradeValueUsd = tradeShares === null || price === null
      ? null : tradeShares * price;
    if (tradeValueUsd !== null) {
      tradedValue += Math.abs(tradeValueUsd);
      if (residualCashUsd !== null) residualCashUsd -= tradeValueUsd;
    }
    return {
      symbol, currentShares, targetShares, tradeShares, tradeValueUsd,
      currentWeightPct: totalValueUsd > 0 && price !== null
        ? (currentShares * price / totalValueUsd) * 100 : null,
      targetWeightPct: targetWeight * 100,
      price,
    };
  });
  return {
    totalValueUsd,
    trades,
    residualCashUsd,
    turnoverPct: totalValueUsd > 0 ? (tradedValue / 2 / totalValueUsd) * 100 : null,
  };
}
