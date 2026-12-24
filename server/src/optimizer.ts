// Mean-variance portfolio optimization over stored daily returns.
//
// Covariance: sample covariance plus Ledoit-Wolf (2004) shrinkage
// toward a scaled identity target, with the estimated shrinkage
// intensity reported. Optimization: FISTA projected gradient with an
// exact projection onto {sum w = 1, lo <= w <= cap} (water-filling
// bisection), so box constraints (no-short, per-name cap) are exact.
// Max-Sharpe uses projected gradient ascent with backtracking and
// multiple starts. The efficient frontier is traced by sweeping the
// risk-aversion parameter in min w'Σw - λ μ'w. Risk parity solves
// the log-barrier form min ½w'Σw - (1/n)Σ ln w_i, then normalizes;
// at the optimum every asset's risk contribution is equal.
//
// Historical mean returns are noisy estimates of expected returns;
// callers must state that limit and may pass user expected returns.

export interface CovarianceResult {
  /** Daily covariance matrix (sample). */
  sample: number[][];
  /** Ledoit-Wolf shrunk covariance matrix (daily). */
  shrunk: number[][];
  /** Shrinkage intensity in [0, 1]. */
  intensity: number;
  means: number[];
  observations: number;
}

export function covariance(returns: number[][]): CovarianceResult {
  // returns[t][i]
  const t = returns.length;
  const n = returns[0]?.length ?? 0;
  const means = Array.from({ length: n }, (_, i) =>
    returns.reduce((s, r) => s + (r[i] ?? 0), 0) / Math.max(1, t));
  const centered = returns.map((r) => r.map((v, i) => v - (means[i] ?? 0)));
  const sample: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  for (const row of centered) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        sample[i]![j]! += (row[i] ?? 0) * (row[j] ?? 0);
      }
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      sample[i]![j]! /= Math.max(1, t - 1);
    }
  }
  // Ledoit-Wolf: target m*I, m = trace(S)/n.
  const m = n > 0
    ? sample.reduce((s, row, i) => s + (row[i] ?? 0), 0) / n : 0;
  let d2 = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const target = i === j ? m : 0;
      d2 += ((sample[i]?.[j] ?? 0) - target) ** 2;
    }
  }
  // b-bar^2 = (1/t^2) Σ_t ||x_t x_t' - S||_F^2 (LW eq. with 1/t cov;
  // using the 1/(t-1) sample matrix is the standard practical form).
  let bbar2 = 0;
  for (const row of centered) {
    let fro = 0;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        fro += ((row[i] ?? 0) * (row[j] ?? 0) - (sample[i]?.[j] ?? 0)) ** 2;
      }
    }
    bbar2 += fro;
  }
  bbar2 /= Math.max(1, t * t);
  const intensity = d2 > 0 ? Math.min(1, Math.max(0, bbar2 / d2)) : 0;
  const shrunk = sample.map((row, i) =>
    row.map((v, j) => (1 - intensity) * v + intensity * (i === j ? m : 0)));
  return { sample, shrunk, intensity, means, observations: t };
}

const dot = (a: number[], b: number[]) =>
  a.reduce((s, v, i) => s + v * (b[i] ?? 0), 0);
export const matVec = (m: number[][], v: number[]) =>
  m.map((row) => dot(row, v));
export const quadForm = (m: number[][], v: number[]) => dot(v, matVec(m, v));

/** Exact projection onto {sum w = 1, lo <= w <= cap} by bisection on
 * the Lagrange multiplier (water-filling). */
export function projectSimplexBox(v: number[], lo: number, cap: number): number[] {
  let a = Math.min(...v) - cap - 1;
  let b = Math.max(...v) - lo + 1;
  for (let iter = 0; iter < 200; iter++) {
    const mid = (a + b) / 2;
    const sum = v.reduce(
      (s, x) => s + Math.min(cap, Math.max(lo, x - mid)), 0);
    if (sum > 1) a = mid; else b = mid;
  }
  const mid = (a + b) / 2;
  return v.map((x) => Math.min(cap, Math.max(lo, x - mid)));
}

function largestEigenvalue(m: number[][]): number {
  const n = m.length;
  let v = Array.from({ length: n }, () => 1 / Math.sqrt(Math.max(1, n)));
  for (let iter = 0; iter < 200; iter++) {
    const w = matVec(m, v);
    const norm = Math.sqrt(dot(w, w));
    if (norm === 0) return 0;
    v = w.map((x) => x / norm);
  }
  return Math.max(0, quadForm(m, v));
}

export interface Constraints {
  lo: number;
  cap: number;
  /** Current weights (fractions summing to ~1) for the turnover cap. */
  currentWeights?: number[];
  /** One-way turnover cap as a fraction: 0.5 * sum|w - current| <= cap. */
  maxTurnover?: number | null;
  /** Sector label per asset (null = unclassified, uncapped). */
  sectorOf?: (string | null)[];
  /** Per-sector weight cap as a fraction (e.g. 0.35). */
  sectorCap?: number | null;
}

export function validateConstraints(n: number, c: Constraints): string | null {
  if (c.lo * n > 1 + 1e-9) return "하한 합이 100%를 넘어 실행 불가능한 제약입니다.";
  if (c.cap * n < 1 - 1e-9) return "종목별 상한 합이 100% 미만이라 실행 불가능한 제약입니다.";
  if (c.maxTurnover !== null && c.maxTurnover !== undefined) {
    if (!c.currentWeights || c.currentWeights.length !== n) {
      return "회전율 상한에는 현재 비중이 필요합니다.";
    }
    if (c.maxTurnover < 0) return "회전율 상한은 0 이상이어야 합니다.";
  }
  if (c.sectorCap !== null && c.sectorCap !== undefined && c.sectorOf) {
    const sectors = new Set(c.sectorOf.filter((x): x is string => x !== null));
    const uncapped = c.sectorOf.filter((x) => x === null).length;
    // Feasible only if capped sectors plus uncapped names can reach 100%.
    const reachable = sectors.size * Math.min(c.sectorCap, 1)
      + uncapped * c.cap;
    if (reachable < 1 - 1e-9) {
      return "섹터 상한이 너무 낮아 합계 100%에 도달할 수 없습니다.";
    }
    if (c.sectorCap < c.lo) return "섹터 상한이 종목 하한보다 낮습니다.";
  }
  return null;
}

function projectL1Ball(v: number[], center: number[], radius: number): number[] {
  const diff = v.map((x, i) => x - (center[i] ?? 0));
  const l1 = diff.reduce((s, x) => s + Math.abs(x), 0);
  if (l1 <= radius) return [...v];
  // Soft-threshold: find tau with sum max(|diff|-tau,0) = radius.
  const sorted = diff.map((x) => Math.abs(x)).sort((a, b) => b - a);
  let cum = 0; let tau = 0;
  for (let i = 0; i < sorted.length; i++) {
    cum += sorted[i] ?? 0;
    const t = (cum - radius) / (i + 1);
    if (t < (sorted[i] ?? 0) && (i === sorted.length - 1 || t >= (sorted[i + 1] ?? 0))) {
      tau = t; break;
    }
    tau = t;
  }
  return v.map((_x, i) => {
    const d = diff[i] ?? 0;
    const shrunk = Math.sign(d) * Math.max(0, Math.abs(d) - tau);
    return (center[i] ?? 0) + shrunk;
  });
}

function projectSectorCaps(
  v: number[], sectorOf: (string | null)[], cap: number,
): number[] {
  const out = [...v];
  const groups = new Map<string, number[]>();
  sectorOf.forEach((sector, i) => {
    if (sector === null) return;
    const list = groups.get(sector) ?? [];
    list.push(i);
    groups.set(sector, list);
  });
  for (const idxs of groups.values()) {
    const sum = idxs.reduce((s, i) => s + (out[i] ?? 0), 0);
    if (sum > cap) {
      const excess = (sum - cap) / idxs.length;
      for (const i of idxs) out[i] = (out[i] ?? 0) - excess;
    }
  }
  return out;
}

/** Projection onto {sum=1, lo<=w<=cap} intersected with the optional
 * turnover L1 ball and sector caps, by Dykstra alternating
 * projections. Without the optional constraints this is the exact
 * simplex-box projection. */
export function projectConstraints(v: number[], c: Constraints): number[] {
  const hasTurnover = c.maxTurnover !== null && c.maxTurnover !== undefined
    && c.currentWeights !== undefined;
  const hasSector = c.sectorCap !== null && c.sectorCap !== undefined
    && c.sectorOf !== undefined;
  if (!hasTurnover && !hasSector) return projectSimplexBox(v, c.lo, c.cap);
  const projectors: ((x: number[]) => number[])[] = [
    (x) => projectSimplexBox(x, c.lo, c.cap),
  ];
  if (hasTurnover) {
    const center = c.currentWeights as number[];
    const radius = 2 * (c.maxTurnover as number);
    projectors.push((x) => projectL1Ball(x, center, radius));
  }
  if (hasSector) {
    const sectorOf = c.sectorOf as (string | null)[];
    const cap = c.sectorCap as number;
    projectors.push((x) => projectSectorCaps(x, sectorOf, cap));
  }
  let x = [...v];
  const corrections = projectors.map(() => Array(v.length).fill(0) as number[]);
  for (let iter = 0; iter < 300; iter++) {
    let shift = 0;
    projectors.forEach((project, k) => {
      const corr = corrections[k] as number[];
      const y = project(x.map((xi, i) => xi + (corr[i] ?? 0)));
      corrections[k] = x.map((xi, i) => xi + (corr[i] ?? 0) - (y[i] ?? 0));
      shift = Math.max(shift, ...y.map((yi, i) => Math.abs(yi - (x[i] ?? 0))));
      x = y;
    });
    if (shift < 1e-12) break;
  }
  // Final simplex-box pass keeps sum/box exact; turnover/sector are
  // then within Dykstra tolerance of their caps.
  return projectSimplexBox(x, c.lo, c.cap);
}

export function turnoverOf(w: number[], current: number[]): number {
  return 0.5 * w.reduce((s, x, i) => s + Math.abs(x - (current[i] ?? 0)), 0);
}

/** Minimize ½ w'Σw - λ μ'w subject to sum w = 1 and box bounds.
 * λ = 0 is the minimum-variance portfolio. FISTA projected gradient. */
export function minimizeVariance(
  sigma: number[][], mu: number[], lambda: number, c: Constraints,
  start?: number[],
): number[] {
  const n = sigma.length;
  const lip = Math.max(1e-12, largestEigenvalue(sigma));
  let w = start
    ? projectConstraints(start, c)
    : projectConstraints(Array(n).fill(1 / n), c);
  let y = [...w];
  let tk = 1;
  for (let iter = 0; iter < 4000; iter++) {
    const grad = matVec(sigma, y).map((g, i) => g - lambda * (mu[i] ?? 0));
    const next = projectConstraints(
      y.map((v, i) => v - grad[i]! / lip), c);
    const tNext = (1 + Math.sqrt(1 + 4 * tk * tk)) / 2;
    const momentum = (tk - 1) / tNext;
    y = next.map((v, i) => v + momentum * (v - (w[i] ?? 0)));
    const shift = Math.max(...next.map((v, i) => Math.abs(v - (w[i] ?? 0))));
    w = next;
    tk = tNext;
    if (shift < 1e-13) break;
  }
  return w;
}

/** Tangency (max Sharpe) portfolio by projected gradient ascent with
 * backtracking; null when no asset has positive excess return. */
export function maxSharpe(
  sigma: number[][], mu: number[], rf: number, c: Constraints,
): number[] | null {
  const excess = mu.map((v) => v - rf);
  if (Math.max(...excess) <= 0) return null;
  const sharpe = (w: number[]) => {
    const vol = Math.sqrt(Math.max(0, quadForm(sigma, w)));
    return vol > 0 ? dot(excess, w) / vol : -Infinity;
  };
  const starts = [
    minimizeVariance(sigma, mu, 0, c),
    projectConstraints(mu.map((v) => Math.max(0, v)), c),
    projectConstraints(Array(mu.length).fill(1 / mu.length), c),
  ];
  let best: number[] | null = null;
  let bestValue = -Infinity;
  for (const start of starts) {
    let w = [...start];
    let value = sharpe(w);
    let step = 1;
    for (let iter = 0; iter < 2000; iter++) {
      const sw = matVec(sigma, w);
      const vol2 = Math.max(1e-18, dot(w, sw));
      const vol = Math.sqrt(vol2);
      const num = dot(excess, w);
      // grad of num/vol
      const grad = excess.map((e, i) =>
        e / vol - (num * (sw[i] ?? 0)) / (vol2 * vol));
      let improved = false;
      let s = step;
      for (let bt = 0; bt < 40; bt++) {
        const cand = projectConstraints(
          w.map((v, i) => v + s * (grad[i] ?? 0)), c);
        const candValue = sharpe(cand);
        if (candValue > value + 1e-14) {
          w = cand;
          value = candValue;
          step = Math.min(10, s * 1.5);
          improved = true;
          break;
        }
        s /= 2;
      }
      if (!improved) break;
    }
    if (value > bestValue) {
      bestValue = value;
      best = w;
    }
  }
  return best;
}

/** Risk parity (equal risk contributions), long-only. Solves
 * min ½w'Σw - (1/n)Σ ln w_i by gradient descent with backtracking,
 * then normalizes to sum 1. */
export function riskParity(sigma: number[][], c?: Constraints): number[] {
  if (c && ((c.maxTurnover !== null && c.maxTurnover !== undefined)
    || (c.sectorCap !== null && c.sectorCap !== undefined) || c.lo > 0 || c.cap < 1)) {
    // Constrained risk parity: projected gradient on the same
    // log-barrier objective, staying inside the constraint set.
    const n = sigma.length;
    const objectiveC = (x: number[]) =>
      0.5 * quadForm(sigma, x)
      - x.reduce((sum, v) => sum + Math.log(Math.max(v, 1e-12)), 0) / n;
    let w = projectConstraints(Array(n).fill(1 / n), c);
    w = w.map((v) => Math.max(v, 1e-9));
    let value = objectiveC(w);
    let step = 1;
    for (let iter = 0; iter < 3000; iter++) {
      const sw = matVec(sigma, w);
      const grad = sw.map((g, i) => g - 1 / (n * Math.max(w[i] ?? 1e-12, 1e-12)));
      let improved = false;
      let s = step;
      for (let bt = 0; bt < 50; bt++) {
        const cand = projectConstraints(w.map((v, i) => v - s * (grad[i] ?? 0)), c)
          .map((v) => Math.max(v, 0));
        const candValue = objectiveC(cand.map((v) => Math.max(v, 1e-12)));
        if (candValue < value - 1e-16) {
          w = cand; value = candValue; step = Math.min(100, s * 1.5);
          improved = true; break;
        }
        s /= 2;
      }
      if (!improved) break;
    }
    const sum = w.reduce((a, b) => a + b, 0);
    return sum > 0 ? w.map((v) => v / sum) : w;
  }
  const n = sigma.length;
  let w = Array.from({ length: n }, () => 1 / n);
  const objective = (x: number[]) =>
    0.5 * quadForm(sigma, x)
    - x.reduce((s, v) => s + Math.log(Math.max(v, 1e-16)), 0) / n;
  let value = objective(w);
  let step = 1;
  for (let iter = 0; iter < 5000; iter++) {
    const sw = matVec(sigma, w);
    const grad = sw.map((g, i) => g - 1 / (n * Math.max(w[i] ?? 1e-16, 1e-16)));
    let improved = false;
    let s = step;
    for (let bt = 0; bt < 60; bt++) {
      const cand = w.map((v, i) => v - s * (grad[i] ?? 0));
      if (cand.every((v) => v > 0)) {
        const candValue = objective(cand);
        if (candValue < value - 1e-16) {
          w = cand;
          value = candValue;
          step = Math.min(100, s * 1.5);
          improved = true;
          break;
        }
      }
      s /= 2;
    }
    if (!improved) break;
  }
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((v) => v / sum);
}

export interface PortfolioStats {
  weights: number[];
  /** Annualized expected return (fraction). */
  ret: number;
  /** Annualized volatility (fraction). */
  vol: number;
  sharpe: number | null;
  /** Marginal contribution to risk per asset (annualized vol units). */
  mctr: number[];
  /** Component risk contribution share per asset (sums to 1). */
  rcShare: number[];
}

/** Stats from daily mu/sigma, annualized x252. */
export function portfolioStats(
  weights: number[], muDaily: number[], sigmaDaily: number[][],
  rfAnnual: number | null,
): PortfolioStats {
  const ret = dot(weights, muDaily) * 252;
  const volDaily = Math.sqrt(Math.max(0, quadForm(sigmaDaily, weights)));
  const vol = volDaily * Math.sqrt(252);
  const sw = matVec(sigmaDaily, weights);
  const mctr = sw.map((v) =>
    volDaily > 0 ? (v / volDaily) * Math.sqrt(252) : 0);
  const rcShare = weights.map((w, i) =>
    vol > 0 ? (w * (mctr[i] ?? 0)) / vol : 0);
  return {
    weights, ret, vol,
    sharpe: rfAnnual !== null && vol > 0 ? (ret - rfAnnual) / vol : null,
    mctr, rcShare,
  };
}
