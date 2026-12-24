// Regression checks for formula definitions (run: bun scripts/formula-check.ts).
// The identical-benchmark case is the one the 2026-12-21 formula audit
// caught: a portfolio moving exactly like its benchmark must have
// excess contributions summing to zero, not a large negative number.
import { linkContributions } from "../server/src/contribution";
import {
  covariance, maxSharpe, minimizeVariance, portfolioStats, riskParity,
  turnoverOf, validateConstraints,
} from "../server/src/optimizer";
import {
  adjustedReturnPct, bondMath, bondYtm, bsGreeks, bsPrice, dcfPerShare,
  factorLongShortStats, impliedVolPct, quintileFormation, rebalanceTrades,
  screenerRatios, surpriseZScore,
} from "../server/src/finance-math";
import { regression, riskStats } from "../server/src/practitioner-math";
import { bandCheck, gateFrom, SCREENER_BANDS, type Band } from "../server/src/plausibility";

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
};
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

// Deterministic pseudo-random daily returns, 3 years.
let seed = 42;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const benchDaily = Array.from({ length: 756 }, () => (rand() - 0.48) * 0.03);
const benchTotal = benchDaily.reduce((g, r) => g * (1 + r), 1) - 1;

// Case 1: single holding identical to benchmark.
{
  const { contributions, totalReturn } = linkContributions(
    [1], benchDaily.map((r) => [r]),
  );
  check("identical benchmark: contribution = total return",
    near(contributions[0] ?? NaN, totalReturn));
  check("identical benchmark: total = benchmark total",
    near(totalReturn, benchTotal));
  const excess = (contributions[0] ?? 0) - 1 * benchTotal;
  check("identical benchmark: excess contribution = 0", near(excess, 0),
    `excess=${excess}`);
}

// Case 2: two holdings, weights 60/40, different return paths.
{
  const a = benchDaily.map((r) => r * 1.4 + 0.0002);
  const b = benchDaily.map((r) => r * 0.6 - 0.0001);
  const daily = benchDaily.map((_, i) => [a[i] ?? 0, b[i] ?? 0]);
  const { contributions, totalReturn } = linkContributions([0.6, 0.4], daily);
  const sum = contributions.reduce((s, v) => s + v, 0);
  check("contributions sum to total return", near(sum, totalReturn),
    `sum=${sum} total=${totalReturn}`);
  const excessSum = contributions
    .reduce((s, c, i) => s + c - [0.6, 0.4][i]! * benchTotal, 0);
  check("excess contributions sum to excess return",
    near(excessSum, totalReturn - benchTotal),
    `excessSum=${excessSum} excess=${totalReturn - benchTotal}`);
}

// Case 3: both holdings identical to benchmark, split weights.
{
  const daily = benchDaily.map((r) => [r, r]);
  const { contributions, totalReturn } = linkContributions([0.6, 0.4], daily);
  const excessSum = contributions
    .reduce((s, c, i) => s + c - [0.6, 0.4][i]! * benchTotal, 0);
  check("split identical benchmark: excess sum = 0", near(excessSum, 0));
  check("split identical benchmark: contributions split by weight",
    near(contributions[0] ?? NaN, 0.6 * totalReturn)
    && near(contributions[1] ?? NaN, 0.4 * totalReturn));
}

// --- Optimizer known-answer cases ---
{
  // Two assets: sigma1=20%, sigma2=10%, rho=0.3 (annual units; the
  // optimizer is scale-invariant). Analytic min-variance weight:
  // w1 = (s2^2 - rho s1 s2) / (s1^2 + s2^2 - 2 rho s1 s2).
  const s1 = 0.2; const s2 = 0.1; const rho = 0.3;
  const sigma = [[s1 * s1, rho * s1 * s2], [rho * s1 * s2, s2 * s2]];
  const mu = [0.08, 0.05];
  const analytic = (s2 * s2 - rho * s1 * s2)
    / (s1 * s1 + s2 * s2 - 2 * rho * s1 * s2);
  const w = minimizeVariance(sigma, mu, 0, { lo: 0, cap: 1 });
  check("2-asset min-variance matches analytic solution",
    Math.abs((w[0] ?? NaN) - analytic) < 1e-4,
    `w1=${w[0]} analytic=${analytic}`);
  check("min-variance weights sum to 1",
    near((w[0] ?? 0) + (w[1] ?? 0), 1, 1e-9));

  // Tangency with rf=2%: analytic w proportional to Sigma^-1 (mu-rf).
  const ex = [mu[0]! - 0.02, mu[1]! - 0.02];
  const det = sigma[0]![0]! * sigma[1]![1]! - sigma[0]![1]! ** 2;
  const invEx = [
    (sigma[1]![1]! * ex[0]! - sigma[0]![1]! * ex[1]!) / det,
    (-sigma[0]![1]! * ex[0]! + sigma[0]![0]! * ex[1]!) / det,
  ];
  const tangency = invEx.map((v) => v / (invEx[0]! + invEx[1]!));
  const wt = maxSharpe(sigma, mu, 0.02, { lo: -2, cap: 2 });
  check("2-asset tangency matches analytic solution",
    wt !== null && Math.abs((wt[0] ?? NaN) - tangency[0]!) < 1e-3,
    `w=${wt} analytic=${tangency}`);

  // Cap constraint binds: cap 30% on the min-variance solution above
  // (analytic w1 is about 8%, so cap asset 2 instead via cap on both
  // is infeasible; use mu-driven lambda to push w1 up, cap at 0.5).
  const wc = minimizeVariance(sigma, mu, 10, { lo: 0, cap: 0.5 });
  check("per-name cap is respected",
    (wc[0] ?? 1) <= 0.5 + 1e-9 && (wc[1] ?? 1) <= 0.5 + 1e-9,
    `w=${wc}`);
}
{
  // Risk parity: equal risk-contribution shares for 3 assets.
  const sigma = [
    [0.04, 0.006, 0.002],
    [0.006, 0.01, 0.001],
    [0.002, 0.001, 0.0225],
  ];
  const w = riskParity(sigma);
  const stats = portfolioStats(w, [0, 0, 0], sigma, null);
  const shares = stats.rcShare;
  check("risk parity equalizes risk contributions",
    shares.every((v) => Math.abs(v - 1 / 3) < 0.01),
    `shares=${shares.map((v) => v.toFixed(4))}`);
  check("risk parity weights sum to 1",
    near(w.reduce((a, b) => a + b, 0), 1, 1e-9));
}
{
  // Ledoit-Wolf: intensity in [0,1], shrunk off-diagonals pulled
  // toward zero relative to sample.
  const rets: number[][] = [];
  let sd = 7;
  const rnd = () => {
    sd = (sd * 1103515245 + 12345) % 2147483648;
    return sd / 2147483648 - 0.5;
  };
  for (let t = 0; t < 120; t++) {
    const f = rnd() * 0.02;
    rets.push([f + rnd() * 0.01, f * 0.8 + rnd() * 0.012, rnd() * 0.015]);
  }
  const cov = covariance(rets);
  check("LW intensity within [0,1]",
    cov.intensity >= 0 && cov.intensity <= 1, `delta=${cov.intensity}`);
  check("LW shrinks off-diagonal toward zero",
    Math.abs(cov.shrunk[0]![1]!) <= Math.abs(cov.sample[0]![1]!) + 1e-15);
}

// --- PRAC risk stats: beta/alpha/Sharpe/VaR known answers ---
{
  // Asset = 0.001 + 1.5 * benchmark exactly (rf = 0): beta 1.5,
  // alpha 0.001*252*100 = 25.2%/yr, R2 = 1.
  const bench: number[] = [];
  let sd2 = 11;
  const rnd2 = () => {
    sd2 = (sd2 * 1103515245 + 12345) % 2147483648;
    return sd2 / 2147483648 - 0.5;
  };
  for (let i = 0; i < 252; i++) bench.push(rnd2() * 0.02);
  const asset = bench.map((b) => 0.001 + 1.5 * b);
  const stats = riskStats(asset, bench, Array(252).fill(0));
  check("PRAC beta recovers 1.5", Math.abs((stats.beta ?? NaN) - 1.5) < 1e-9,
    `beta=${stats.beta}`);
  check("PRAC alpha annualizes daily intercept x252",
    Math.abs((stats.alphaAnnPct ?? NaN) - 25.2) < 1e-6, `alpha=${stats.alphaAnnPct}`);
  check("PRAC R2 = 1 for exact linear relation",
    Math.abs((stats.r2 ?? NaN) - 1) < 1e-9, `r2=${stats.r2}`);
  const reg = regression(asset, bench);
  check("OLS regression alpha/beta", reg !== null
    && Math.abs(reg.alpha - 0.001) < 1e-12 && Math.abs(reg.beta - 1.5) < 1e-9);
  // Constant +0.1%/day, rf 0.05%/day: excess is constant, Sharpe is
  // huge/undefined (zero excess vol) but annReturn compounds exactly.
  const flat = riskStats(Array(252).fill(0.001), [], Array(252).fill(0.0005));
  check("PRAC annReturn compounds daily returns",
    Math.abs((flat.annReturnPct ?? NaN) - ((1.001 ** 252 - 1) * 100)) < 1e-6,
    `ann=${flat.annReturnPct}`);
  check("PRAC max drawdown of monotone series is 0",
    near(flat.maxDrawdownPct ?? NaN, 0));
  // VaR95 of a known loss distribution: 100 days, losses 1..100 bp.
  const losses = Array.from({ length: 100 }, (_, i) => -(i + 1) / 10000);
  const varStats = riskStats([...losses, ...losses], [], Array(200).fill(0));
  // 95th percentile of {0.01%..1%} doubled = 0.95% (linear interp).
  check("PRAC historical VaR95 quantile",
    Math.abs((varStats.var95Pct ?? NaN) - 0.95) < 0.02, `var95=${varStats.var95Pct}`);
  check("PRAC CVaR95 >= VaR95",
    (varStats.cvar95Pct ?? 0) >= (varStats.var95Pct ?? 0));
}

// --- FACTOR quintiles + long-short stats ---
{
  const scored = Array.from({ length: 100 }, (_, i) => ({
    symbol: `S${i}`, score: i, next: i / 1000,
  }));
  const f = quintileFormation(scored);
  // Top quintile scores 80..99 (mean next 8.95%), bottom 0..19 (0.95%).
  check("FACTOR quintile long-short spread",
    f !== null && Math.abs(f.lsReturn - 0.08) < 1e-12, `ls=${f?.lsReturn}`);
  check("FACTOR quintile membership sizes",
    f !== null && f.top.length === 20 && f.bottom.length === 20);
  const ls = factorLongShortStats(Array(12).fill(0.01));
  check("FACTOR LS ann return compounds monthly",
    Math.abs((ls.annReturnPct ?? NaN) - ((1.01 ** 12 - 1) * 100)) < 1e-9);
  check("FACTOR LS hit rate 100% for all-positive months",
    near(ls.hitRatePct ?? NaN, 100));
  // Sharpe must not subtract rf: mean 1%/mo, sd known.
  const ls2 = factorLongShortStats([0.02, 0, 0.02, 0, 0.02, 0, 0.02, 0, 0.02, 0, 0.02, 0]);
  const sdLs = Math.sqrt(12 * 0.01 ** 2 / 11);
  check("FACTOR LS Sharpe uses raw mean (no rf subtraction)",
    Math.abs((ls2.sharpe ?? NaN) - (0.01 / sdLs) * Math.sqrt(12)) < 1e-9,
    `sharpe=${ls2.sharpe}`);
}

// --- DCF known answer ---
{
  // FCFF 100, g=0, WACC=10%, tg=0, 5y: EV = 100/0.10 = 1000 exactly
  // (annuity + Gordon TV collapses to perpetuity). Net debt 200,
  // NCI 50, shares 10 => (1000-250)/10 = 75.
  const v = dcfPerShare({
    fcffTtm: 100, netDebt: 200, minorityInterest: 50, dilutedShares: 10,
    growthPct: 0, discountPct: 10, terminalGrowthPct: 0, years: 5,
  });
  check("DCF perpetuity identity", Math.abs((v ?? NaN) - 75) < 1e-9, `v=${v}`);
  check("DCF rejects WACC <= terminal growth", dcfPerShare({
    fcffTtm: 100, netDebt: 0, minorityInterest: null, dilutedShares: 10,
    growthPct: 5, discountPct: 3, terminalGrowthPct: 3, years: 5,
  }) === null);
  check("DCF rejects non-positive FCFF", dcfPerShare({
    fcffTtm: -5, netDebt: 0, minorityInterest: null, dilutedShares: 10,
    growthPct: 5, discountPct: 9, terminalGrowthPct: 3, years: 5,
  }) === null);
}

// --- Bond: par, premium/discount, accrued, YTM inversion, duration ---
{
  const settle = new Date("2026-01-15T00:00:00Z");
  const maturity = new Date("2036-01-15T00:00:00Z");
  const par = bondMath(1000, 4, 2, 4, settle, maturity);
  check("Bond par: coupon=yield on coupon date => clean=face",
    Math.abs(par.clean - 1000) < 1e-6 && near(par.accrued, 0),
    `clean=${par.clean} accrued=${par.accrued}`);
  const premium = bondMath(1000, 6, 2, 4, settle, maturity);
  const discount = bondMath(1000, 2, 2, 4, settle, maturity);
  check("Bond premium/discount ordering",
    premium.clean > 1000 && discount.clean < 1000);
  const ytm = bondYtm(1000, 6, 2, premium.clean, settle, maturity);
  check("Bond YTM inverts price", Math.abs((ytm ?? NaN) - 4) < 1e-6, `ytm=${ytm}`);
  // Mid-period settlement: accrued > 0, dirty = clean + accrued.
  const mid = bondMath(1000, 4, 2, 4, new Date("2026-04-15T00:00:00Z"), maturity);
  check("Bond accrued interest mid-period",
    mid.accrued > 0 && Math.abs(mid.dirty - mid.clean - mid.accrued) < 1e-9,
    `accrued=${mid.accrued}`);
  // Zero-coupon Macaulay duration = maturity (10y), modified = 10/1.02.
  const zero = bondMath(1000, 0, 2, 4, settle, maturity);
  check("Zero-coupon Macaulay duration = maturity",
    Math.abs((zero.macaulay ?? NaN) - 10) < 1e-9, `mac=${zero.macaulay}`);
  check("Modified duration = Macaulay/(1+y/freq)",
    Math.abs((zero.modified ?? NaN) - 10 / 1.02) < 1e-9);
  check("Bond convexity positive", (par.convexity ?? 0) > 0);
  // Price sensitivity: +100bp approx -modified duration %.
  const shocked = bondMath(1000, 4, 2, 5, settle, maturity);
  const approx = -(par.modified ?? 0) * 1;
  const actual = (shocked.clean / par.clean - 1) * 100;
  check("Duration approximates +100bp price change (convexity gap small)",
    Math.abs(actual - approx) < 0.6, `actual=${actual} approx=${approx}`);
}

// --- Black-Scholes: put-call parity, Greeks signs, IV inversion ---
{
  const input = { S: 100, K: 100, T: 0.5, vol: 0.25, rate: 0.04, q: 0.01 };
  const call = bsPrice("call", input);
  const put = bsPrice("put", input);
  const parity = 100 * Math.exp(-0.01 * 0.5) - 100 * Math.exp(-0.04 * 0.5);
  check("Put-call parity", Math.abs(call - put - parity) < 1e-6,
    `c-p=${call - put} parity=${parity}`);
  const gc = bsGreeks("call", input);
  const gp = bsGreeks("put", input);
  check("Call delta in (0,1), put delta in (-1,0)",
    gc.delta > 0 && gc.delta < 1 && gp.delta < 0 && gp.delta > -1);
  check("Delta parity: deltaC - deltaP = exp(-qT)",
    Math.abs(gc.delta - gp.delta - Math.exp(-0.01 * 0.5)) < 1e-9);
  check("Gamma/vega positive and equal for call/put",
    gc.gamma > 0 && Math.abs(gc.gamma - gp.gamma) < 1e-12
    && gc.vegaPerPp > 0 && Math.abs(gc.vegaPerPp - gp.vegaPerPp) < 1e-12);
  check("Theta negative for long ATM call", gc.thetaPerDay < 0);
  const iv = impliedVolPct("call",
    { S: 100, K: 100, T: 0.5, rate: 0.04, q: 0.01 }, call);
  check("IV inversion recovers vol", Math.abs((iv ?? NaN) - 25) < 1e-4, `iv=${iv}`);
  check("IV rejects price below intrinsic bound",
    impliedVolPct("call", { S: 100, K: 100, T: 0.5, rate: 0.04, q: 0.01 }, 0.01) === null);
  // Deep ITM call approaches discounted forward intrinsic.
  const deep = bsPrice("call", { S: 200, K: 100, T: 0.5, vol: 0.25, rate: 0.04, q: 0 });
  check("Deep ITM call near forward intrinsic",
    Math.abs(deep - (200 - 100 * Math.exp(-0.02))) < 0.5, `deep=${deep}`);
}

// --- Screener ratios + plausibility gate bands ---
{
  const ratios = screenerRatios({
    revenue: { value: 1000, periodEnd: "2025-12-31" },
    operating: { value: 200, periodEnd: "2025-12-31" },
    net: { value: 150, periodEnd: "2025-12-31" },
    assets: { value: 2000, periodEnd: "2025-12-31" },
    liabilities: { value: 1200, periodEnd: "2025-12-31" },
    equity: { value: 800, periodEnd: "2025-12-31" },
  });
  check("Screener margins/ROE/debt ratio",
    near(ratios.opMargin ?? NaN, 20) && near(ratios.netMargin ?? NaN, 15)
    && near(ratios.roe ?? NaN, 18.75) && near(ratios.debtRatio ?? NaN, 60));
  const mismatched = screenerRatios({
    revenue: { value: 1000, periodEnd: "2025-12-31" },
    operating: { value: 200, periodEnd: "2024-12-31" },
    net: null, assets: null, liabilities: null, equity: null,
  });
  check("Screener margin null on period mismatch", mismatched.opMargin === null);
  // ESS-style collapsed denominator: margin 7693% must quarantine.
  const essGate = gateFrom([
    bandCheck(7693, "영업이익률", SCREENER_BANDS.opMargin as Band),
  ]);
  check("Gate quarantines ESS-style extreme margin",
    essGate.status === "quarantined", essGate.reasons.join(";"));
  const okGate = gateFrom([
    bandCheck(20, "영업이익률", SCREENER_BANDS.opMargin as Band),
  ]);
  check("Gate passes normal margin", okGate.status === "ok");
}

// --- Adjusted return / surprise / rebalance helpers ---
{
  const adj = adjustedReturnPct(90, 110, 100, 110);
  check("Total return from adjusted close",
    Math.abs((adj.totalReturnPct ?? NaN) - (110 / 90 - 1) * 100) < 1e-9);
  check("Dividend contribution = total - price",
    Math.abs((adj.dividendContributionPct ?? NaN)
      - ((adj.totalReturnPct ?? 0) - (adj.priceReturnPct ?? 0))) < 1e-12);
  check("No adjusted series => total return null, never synthesized",
    adjustedReturnPct(null, null, 100, 110).totalReturnPct === null);
  const z = surpriseZScore(3.2, 3.0, [0.1, -0.1, 0.1, -0.1, 0.1, -0.1]);
  check("Surprise z-score standardizes by past surprise sd",
    z !== null && z > 1.5 && z < 2.2, `z=${z}`);
  const reb = rebalanceTrades({
    holdings: [
      { symbol: "AAA", shares: 10, price: 100 },
      { symbol: "BBB", shares: 10, price: 100 },
    ],
    cashUsd: 0,
    targets: [{ symbol: "AAA", weight: 0.75 }, { symbol: "BBB", weight: 0.25 }],
    wholeShares: true,
  });
  const aaa = reb.trades.find((t) => t.symbol === "AAA");
  check("Rebalance whole-share trade list",
    aaa?.tradeShares === 5 && near(reb.residualCashUsd ?? NaN, 0)
    && Math.abs((reb.turnoverPct ?? NaN) - 25) < 1e-9,
    `turnover=${reb.turnoverPct}`);
}

// --- Optimizer turnover / sector constraints ---
{
  const sigma = [
    [0.04, 0.006, 0.002],
    [0.006, 0.01, 0.001],
    [0.002, 0.001, 0.0225],
  ];
  const mu = [0.10, 0.05, 0.06];
  const current = [0.6, 0.2, 0.2];
  const capped = minimizeVariance(sigma, mu, 5, {
    lo: 0, cap: 1, currentWeights: current, maxTurnover: 0.05,
  });
  check("Turnover cap respected (one-way <= 5%)",
    turnoverOf(capped, current) <= 0.05 + 1e-6,
    `turnover=${turnoverOf(capped, current)} w=${capped}`);
  check("Turnover-capped weights sum to 1",
    near(capped.reduce((a, b) => a + b, 0), 1, 1e-9));
  const sectorCapped = minimizeVariance(sigma, mu, 5, {
    lo: 0, cap: 1, sectorOf: ["Tech", "Tech", null], sectorCap: 0.4,
  });
  check("Sector cap respected (Tech <= 40%)",
    (sectorCapped[0] ?? 0) + (sectorCapped[1] ?? 0) <= 0.4 + 1e-6,
    `w=${sectorCapped}`);
  check("Infeasible sector cap is reported, not silently relaxed",
    validateConstraints(3, {
      lo: 0, cap: 1, sectorOf: ["Tech", "Tech", "Tech"], sectorCap: 0.4,
    }) !== null);
  const rp = riskParity(sigma, {
    lo: 0, cap: 0.5, currentWeights: current, maxTurnover: 0.1,
  });
  check("Constrained risk parity respects cap + turnover",
    rp.every((w) => w <= 0.5 + 1e-6) && turnoverOf(rp, current) <= 0.1 + 1e-6,
    `w=${rp} turnover=${turnoverOf(rp, current)}`);
}

if (failures > 0) {
  console.error(`${failures} formula check(s) failed`);
  process.exit(1);
}
console.log("All formula checks passed");
