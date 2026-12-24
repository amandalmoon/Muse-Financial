// Pure practitioner statistics (extracted 2026-12-25 so the build
// gate's formula-check can run the real functions on a plain
// checkout without the Muse-only @hatch/space-sdk package).
// No SDK, database, or I/O imports belong in this module;
// practitioner.ts re-exports these names for existing callers.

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

export function stdev(xs: number[]): number | null {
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

