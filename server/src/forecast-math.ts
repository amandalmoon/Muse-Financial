// Pure scoring/rule math for the forecast record/evaluation loop.
// No SDK or DB imports, so scripts/forecast-check.ts can verify the
// definitions directly (Brier, log loss, base rate, calibration,
// rule probability mapping) without a running store.
//
// Definitions (practitioner-standard):
// - A forecast states P(up) = P(value at horizon > reference value).
// - Brier score = (P(up) - outcome)^2, outcome 1 if up else 0.
//   Lower is better; a coin flip scores 0.25.
// - Log loss = -ln(P assigned to the realized outcome), with the
//   probability clipped to [0.01, 0.99] so one confident miss is
//   heavily but not infinitely punished.
// - The naive benchmark is the historical base rate of "up over the
//   same horizon" computed from stored history at issuance and frozen
//   into the record; skill = 1 - Brier / Brier_naive.
// - Rule probabilities come from a logistic map of a standardized
//   signal z, clipped to [0.05, 0.95]: the rules never claim more
//   than 95% on a 4-week direction.

export const PROB_FLOOR = 0.05;
export const PROB_CEIL = 0.95;

export function clipProbability(p: number): number {
  return Math.min(PROB_CEIL, Math.max(PROB_FLOOR, p));
}

export function logistic(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

/** Rule probability from a standardized signal. k scales how strongly
 * one standard deviation of signal moves the probability; k=0.6 maps
 * z=1 to ~0.65, z=2 to ~0.77 — deliberately unconfident, because
 * 4-week direction signals are weak and the ledger exists to measure
 * exactly how weak. */
export function ruleProbability(z: number, k = 0.6): number {
  return clipProbability(logistic(k * z));
}

export function brierScore(probabilityUp: number, outcomeUp: boolean): number {
  const outcome = outcomeUp ? 1 : 0;
  return (probabilityUp - outcome) ** 2;
}

export function logLoss(probabilityUp: number, outcomeUp: boolean): number {
  const p = Math.min(0.99, Math.max(0.01, probabilityUp));
  return outcomeUp ? -Math.log(p) : -Math.log(1 - p);
}

/** Directional hit: the side the probability favored is the side
 * that happened. Exactly 0.5 favors neither and never hits. */
export function isHit(probabilityUp: number, outcomeUp: boolean): boolean {
  return probabilityUp > 0.5 ? outcomeUp : probabilityUp < 0.5 ? !outcomeUp : false;
}

/** Historical base rate of "value rises over `step` observations",
 * from an ascending value series. Returns null when history is too
 * short to say anything (< 60 windows); callers then use 0.5 and
 * label it as such. */
export function baseRateUp(values: number[], step: number): number | null {
  if (step < 1 || values.length <= step + 59) return null;
  let up = 0;
  let total = 0;
  for (let i = step; i < values.length; i += 1) {
    const before = values[i - step];
    const after = values[i];
    if (before === undefined || after === undefined) continue;
    total += 1;
    if (after > before) up += 1;
  }
  return total >= 60 ? up / total : null;
}

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function stdev(values: number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values);
  if (m === null) return null;
  const variance = values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export interface CalibrationBucket {
  label: string;
  low: number;
  high: number;
  count: number;
  meanProbability: number | null;
  realizedFrequency: number | null;
}

/** Calibration in fixed probability buckets: a well-calibrated
 * forecaster's 60-70% bucket realizes "up" 60-70% of the time. */
export function calibrationBuckets(
  evaluated: { probabilityUp: number; outcomeUp: boolean }[],
): CalibrationBucket[] {
  const edges: [number, number][] = [
    [0, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 0.7], [0.7, 1.01],
  ];
  return edges.map(([low, high]) => {
    const rows = evaluated.filter(
      (r) => r.probabilityUp >= low && r.probabilityUp < high,
    );
    return {
      label: `${Math.round(low * 100)}–${Math.min(100, Math.round(high * 100))}%`,
      low,
      high: Math.min(1, high),
      count: rows.length,
      meanProbability: mean(rows.map((r) => r.probabilityUp)),
      realizedFrequency: rows.length
        ? rows.filter((r) => r.outcomeUp).length / rows.length
        : null,
    };
  });
}

/** Trend signal z for a price/value series (ascending, latest last):
 * half weight on distance from the 50-observation mean in units of
 * recent volatility, half on the 20-observation change standardized
 * the same way. Positive = uptrend. Null when history is short. */
export function trendSignalZ(values: number[]): number | null {
  if (values.length < 80) return null;
  const last = values[values.length - 1];
  if (last === undefined || last === 0) return null;
  const ma50 = mean(values.slice(-50));
  const changes: number[] = [];
  for (let i = values.length - 60; i < values.length; i += 1) {
    const prev = values[i - 1];
    const cur = values[i];
    if (prev === undefined || cur === undefined || prev === 0) continue;
    changes.push((cur - prev) / Math.abs(prev));
  }
  const dailyVol = stdev(changes);
  if (ma50 === null || dailyVol === null || dailyVol === 0) return null;
  const distanceZ = ((last - ma50) / Math.abs(last)) / (dailyVol * Math.sqrt(25));
  const ago20 = values[values.length - 21];
  if (ago20 === undefined || ago20 === 0) return null;
  const momentumZ = ((last - ago20) / Math.abs(ago20)) / (dailyVol * Math.sqrt(20));
  return 0.5 * distanceZ + 0.5 * momentumZ;
}

/** Mean-reversion signal z: how far the latest value sits from its
 * trailing median, in trailing interquartile units. Returned signed
 * so a value far BELOW its median gives a positive (expect up) z. */
export function meanReversionZ(values: number[]): number | null {
  if (values.length < 120) return null;
  const window = values.slice(-250);
  const sorted = [...window].sort((a, b) => a - b);
  const q = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)));
    return sorted[idx] ?? 0;
  };
  const median = q(0.5);
  const iqr = q(0.75) - q(0.25);
  const last = values[values.length - 1];
  if (last === undefined || iqr === 0) return null;
  return (median - last) / iqr;
}

// --- Bayesian uncertainty layer (2026-12-25) ---
// Three conjugate pieces, all stated on screen with their priors:
//
// 1. Beta-Binomial posterior for a hit rate / base rate. Prior
//    Beta(2,2): centered at 50%, worth 4 pseudo-observations, so a
//    handful of evaluations moves the mean but the 90% credible
//    interval stays honestly wide until evidence accumulates.
//    Sequential updating is automatic: the posterior is recomputed
//    from the evaluated records, each evaluation is one more
//    Bernoulli observation. A single miss cannot flip P(theta>50%)
//    from confident to rejected — that is the point.
// 2. Base-rate posterior at issuance: likelihood from NON-overlapping
//    horizon windows only. Overlapping windows share most of their
//    path, so counting them as independent would fabricate sample
//    size and shrink the interval dishonestly.
// 3. Posterior predictive distribution for the horizon change:
//    Normal likelihood with unknown mean/variance under the
//    Jeffreys (normal-inverse-gamma limit) prior gives a Student-t
//    predictive t_{n-1}(mean, s*sqrt(1+1/n)) over non-overlapping
//    horizon changes. The 80% interval (q10-q90) is frozen at
//    issuance and scored by coverage + Winkler interval score.
//    Caveat stated on screen: symmetric, no skew/jumps; coverage
//    tracking exists to expose exactly that misfit.

export const BETA_PRIOR_A = 2;
export const BETA_PRIOR_B = 2;

/** Log gamma (Lanczos approximation). */
export function logGamma(x: number): number {
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let acc = c[0] ?? 0;
  for (let i = 1; i < c.length; i += 1) acc += (c[i] ?? 0) / (z + i);
  const t = z + c.length - 1.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(acc);
}

/** Regularized incomplete beta I_x(a,b) via continued fraction
 * (Numerical Recipes betacf). */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b)
    + a * Math.log(x) + b * Math.log(1 - x),
  );
  const betacf = (aa: number, bb: number, xx: number): number => {
    const MAXIT = 200;
    const EPS = 3e-12;
    const FPMIN = 1e-300;
    const qab = aa + bb;
    const qap = aa + 1;
    const qam = aa - 1;
    let c = 1;
    let d = 1 - (qab * xx) / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1 / d;
    let h = d;
    for (let m = 1; m <= MAXIT; m += 1) {
      const m2 = 2 * m;
      let aaStep = (m * (bb - m) * xx) / ((qam + m2) * (aa + m2));
      d = 1 + aaStep * d;
      if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aaStep / c;
      if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d;
      h *= d * c;
      aaStep = (-(aa + m) * (qab + m) * xx) / ((aa + m2) * (qap + m2));
      d = 1 + aaStep * d;
      if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aaStep / c;
      if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < EPS) break;
    }
    return h;
  };
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Beta(a,b) quantile by bisection on the CDF. */
export function betaQuantile(p: number, a: number, b: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2;
    if (regularizedIncompleteBeta(mid, a, b) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface BetaPosterior {
  a: number;
  b: number;
  successes: number;
  failures: number;
  mean: number;
  ci90Low: number;
  ci90High: number;
  /** P(theta > 0.5 | data). With no data this is the prior's 0.5. */
  probAboveHalf: number;
}

/** Beta-Binomial posterior from success/failure counts. */
export function betaPosterior(
  successes: number, failures: number,
  priorA = BETA_PRIOR_A, priorB = BETA_PRIOR_B,
): BetaPosterior {
  const a = priorA + successes;
  const b = priorB + failures;
  return {
    a, b, successes, failures,
    mean: a / (a + b),
    ci90Low: betaQuantile(0.05, a, b),
    ci90High: betaQuantile(0.95, a, b),
    probAboveHalf: 1 - regularizedIncompleteBeta(0.5, a, b),
  };
}

/** Student-t CDF via the incomplete beta relation. */
export function studentTCdf(t: number, df: number): number {
  const x = df / (df + t * t);
  const ib = regularizedIncompleteBeta(x, df / 2, 0.5);
  return t >= 0 ? 1 - 0.5 * ib : 0.5 * ib;
}

/** Student-t quantile by bisection on the CDF. */
export function studentTQuantile(p: number, df: number): number {
  if (p <= 0 || p >= 1) throw new Error("studentTQuantile: p must be in (0,1)");
  if (p === 0.5) return 0;
  let lo = -1;
  let hi = 1;
  while (studentTCdf(lo, df) > p) lo *= 2;
  while (studentTCdf(hi, df) < p) hi *= 2;
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2;
    if (studentTCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Non-overlapping horizon changes from an ascending value series:
 * windows [0,step], [step,2step], ... so observations do not share
 * path segments. Relative (fraction) for prices, absolute for
 * yields/indices where a percent of a percent misleads. */
export function horizonChanges(
  values: number[], step: number, relative: boolean,
): number[] {
  if (step < 1) return [];
  const changes: number[] = [];
  for (let i = 0; i + step < values.length; i += step) {
    const before = values[i];
    const after = values[i + step];
    if (before === undefined || after === undefined) continue;
    if (relative) {
      if (before === 0) continue;
      changes.push((after - before) / Math.abs(before));
    } else {
      changes.push(after - before);
    }
  }
  return changes;
}

export interface PredictiveDistribution {
  /** Non-overlapping horizon windows behind the distribution. */
  n: number;
  meanChange: number;
  sdChange: number;
  /** Quantiles of the change (same units as the input changes). */
  q10Change: number;
  q50Change: number;
  q90Change: number;
  /** Posterior predictive P(change > 0). */
  probUp: number;
}

/** Posterior predictive (Student-t) for the next horizon change.
 * Null below 12 windows: a predictive interval from fewer windows
 * would pretend to knowledge the history does not contain. */
export function predictiveDistribution(changes: number[]): PredictiveDistribution | null {
  const n = changes.length;
  if (n < 12) return null;
  const m = mean(changes);
  const s = stdev(changes);
  if (m === null || s === null || s === 0) return null;
  const scale = s * Math.sqrt(1 + 1 / n);
  const df = n - 1;
  const q = (p: number) => m + studentTQuantile(p, df) * scale;
  return {
    n, meanChange: m, sdChange: s,
    q10Change: q(0.1), q50Change: q(0.5), q90Change: q(0.9),
    probUp: 1 - studentTCdf((0 - m) / scale, df),
  };
}

/** Winkler interval score for a central (1-alpha) interval:
 * width plus a penalty proportional to the miss distance.
 * Lower is better; a narrow interval that misses scores worse
 * than an honest wide one. */
export function intervalScore(
  low: number, high: number, actual: number, alpha = 0.2,
): number {
  const width = high - low;
  if (actual < low) return width + (2 / alpha) * (low - actual);
  if (actual > high) return width + (2 / alpha) * (actual - high);
  return width;
}
