// Geometrically linked (Frongello) contribution attribution.
//
// Daily fixed-weight portfolio: R_t = Σ_i w_i r_i,t. Scaling each
// day's contribution by the growth factor before that day,
// A_i = Σ_t (Π_{s<t} (1 + R_s)) w_i r_i,t, makes Σ_i A_i exactly
// equal the compounded total return (the daily terms telescope:
// growthBefore_t * R_t = growthAfter_t − growthBefore_t), unlike
// the arithmetic Σ_t w_i r_i,t which drifts by the compounding gap.
// Excess contribution A_i − w_i R_bench then sums exactly to the
// excess return R_total − R_bench (weights sum to 1).
export function linkContributions(
  weights: number[],
  dailyReturns: number[][],
): { contributions: number[]; totalReturn: number; dailyPortfolio: number[] } {
  const contributions = weights.map(() => 0);
  const dailyPortfolio: number[] = [];
  let growthBefore = 1;
  for (const rets of dailyReturns) {
    let r = 0;
    for (let i = 0; i < weights.length; i++) {
      r += (weights[i] ?? 0) * (rets[i] ?? 0);
    }
    dailyPortfolio.push(r);
    for (let i = 0; i < weights.length; i++) {
      contributions[i] = (contributions[i] ?? 0)
        + (weights[i] ?? 0) * (rets[i] ?? 0) * growthBefore;
    }
    growthBefore *= 1 + r;
  }
  return { contributions, totalReturn: growthBefore - 1, dailyPortfolio };
}
