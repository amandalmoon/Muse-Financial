// Forecast-loop scoring regression checks (build gate,
// client/build.mjs). Pins the practitioner definitions the ledger
// publishes: Brier, log loss, hit, base rate, calibration buckets,
// and the rule probability map's bounds/monotonicity.
import {
  baseRateUp, betaPosterior, betaQuantile, brierScore, calibrationBuckets,
  clipProbability, horizonChanges, intervalScore, isHit, logLoss,
  meanReversionZ, predictiveDistribution, regularizedIncompleteBeta,
  ruleProbability, studentTCdf, studentTQuantile, trendSignalZ,
} from "../server/src/forecast-math";

let failures = 0;
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failures += 1;
};
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) < eps;

// Brier: coin flip = 0.25 either way; confident correct < confident wrong.
check("brier coin flip", near(brierScore(0.5, true), 0.25) && near(brierScore(0.5, false), 0.25));
check("brier confident correct", near(brierScore(0.9, true), 0.01));
check("brier confident wrong", near(brierScore(0.9, false), 0.81));

// Log loss: -ln(p) on the realized side, clipped at 0.99.
check("log loss up", near(logLoss(0.8, true), -Math.log(0.8)));
check("log loss down", near(logLoss(0.8, false), -Math.log(0.2)));
check("log loss clip", near(logLoss(0.999, false), -Math.log(0.01)));

// Hit: favored side must happen; 0.5 never hits.
check("hit up", isHit(0.6, true) && !isHit(0.6, false));
check("hit down", isHit(0.4, false) && !isHit(0.4, true));
check("hit neutral never", !isHit(0.5, true) && !isHit(0.5, false));

// Rule probability: bounded [0.05, 0.95], monotone, z=0 -> 0.5.
check("rule prob bounds", ruleProbability(100) === 0.95 && ruleProbability(-100) === 0.05);
check("rule prob neutral", near(ruleProbability(0), 0.5));
check("rule prob monotone",
  ruleProbability(-2) < ruleProbability(-1)
  && ruleProbability(-1) < ruleProbability(0)
  && ruleProbability(0) < ruleProbability(1)
  && ruleProbability(1) < ruleProbability(2));
check("clip", clipProbability(0.99) === 0.95 && clipProbability(0.01) === 0.05);

// Base rate: strictly rising series -> 1; short history -> null.
const rising = Array.from({ length: 200 }, (_, i) => 100 + i);
check("base rate rising", baseRateUp(rising, 20) === 1);
check("base rate short null", baseRateUp(rising.slice(0, 50), 20) === null);
const alternating = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 100 : 101));
const altRate = baseRateUp(alternating, 1);
check("base rate alternating ~0.5", altRate !== null && Math.abs(altRate - 0.5) < 0.02);

// Calibration buckets partition the evaluated set.
const buckets = calibrationBuckets([
  { probabilityUp: 0.3, outcomeUp: false },
  { probabilityUp: 0.45, outcomeUp: true },
  { probabilityUp: 0.55, outcomeUp: true },
  { probabilityUp: 0.65, outcomeUp: false },
  { probabilityUp: 0.8, outcomeUp: true },
]);
check("calibration counts", buckets.reduce((s, b) => s + b.count, 0) === 5);
check("calibration realized", buckets[4]?.realizedFrequency === 1
  && buckets[0]?.realizedFrequency === 0);

// Signals: uptrend -> positive z; value far below median -> positive
// mean-reversion z; short history -> null.
const uptrend = Array.from({ length: 200 }, (_, i) => 100 * (1.001 ** i) + Math.sin(i) * 0.5);
const downtrend = [...uptrend].reverse();
const zUp = trendSignalZ(uptrend);
const zDown = trendSignalZ(downtrend);
check("trend z sign", zUp !== null && zUp > 0 && zDown !== null && zDown < 0);
check("trend z short null", trendSignalZ(uptrend.slice(0, 40)) === null);
const calm = Array.from({ length: 250 }, (_, i) => 20 + Math.sin(i / 10) * 2);
const spiked = [...calm.slice(0, 249), 45];
const crashed = [...calm.slice(0, 249), 9];
const zSpike = meanReversionZ(spiked);
const zCrash = meanReversionZ(crashed);
check("meanrev z sign", zSpike !== null && zSpike < 0 && zCrash !== null && zCrash > 0);
check("meanrev z short null", meanReversionZ(calm.slice(0, 60)) === null);

// --- Bayesian layer ---
// Incomplete beta: uniform CDF is identity; symmetric Beta(2,2) median 0.5.
check("incomplete beta uniform", near(regularizedIncompleteBeta(0.3, 1, 1), 0.3, 1e-10));
check("incomplete beta symmetric", near(regularizedIncompleteBeta(0.5, 2, 2), 0.5, 1e-10));
check("beta quantile uniform", near(betaQuantile(0.9, 1, 1), 0.9, 1e-9));
check("beta quantile symmetric ci",
  near(betaQuantile(0.05, 2, 2) + betaQuantile(0.95, 2, 2), 1, 1e-9));

// Prior only: mean 0.5, P(>0.5)=0.5, wide 90% CI (~0.135-0.865 for Beta(2,2)).
const priorOnly = betaPosterior(0, 0);
check("posterior prior mean", near(priorOnly.mean, 0.5));
check("posterior prior probAboveHalf", near(priorOnly.probAboveHalf, 0.5, 1e-9));
check("posterior prior ci wide",
  priorOnly.ci90Low > 0.1 && priorOnly.ci90Low < 0.17
  && priorOnly.ci90High > 0.83 && priorOnly.ci90High < 0.9);

// One miss must not reject the rule; many hits must concentrate.
const oneMiss = betaPosterior(0, 1);
check("posterior one miss gentle",
  oneMiss.mean > 0.35 && oneMiss.probAboveHalf > 0.25);
const manyHits = betaPosterior(40, 10);
check("posterior concentrates",
  manyHits.mean > 0.75 && manyHits.probAboveHalf > 0.999
  && manyHits.ci90High - manyHits.ci90Low < 0.25);
const shrunk = betaPosterior(3, 0);
check("posterior shrinkage small n", shrunk.mean < 0.75 && shrunk.ci90Low < 0.5);

// Student-t: known quantiles (df=10: 0.975 -> 2.228; df=5: 0.95 -> 2.015).
check("t quantile df10", near(studentTQuantile(0.975, 10), 2.2281, 1e-3));
check("t quantile df5", near(studentTQuantile(0.95, 5), 2.0150, 1e-3));
check("t cdf median", near(studentTCdf(0, 7), 0.5, 1e-12));
check("t cdf symmetry", near(studentTCdf(1.3, 9) + studentTCdf(-1.3, 9), 1, 1e-10));

// Horizon changes: non-overlapping windows only.
const seq = Array.from({ length: 101 }, (_, i) => 100 + i);
const absChanges = horizonChanges(seq, 20, false);
check("horizon changes count", absChanges.length === 5
  && absChanges.every((c) => c === 20));
const relChanges = horizonChanges([100, 110, 121], 1, true);
check("horizon changes relative",
  relChanges.length === 2 && near(relChanges[0] ?? 0, 0.1) && near(relChanges[1] ?? 0, 0.1));

// Predictive: symmetric input -> probUp ~0.5, ordered quantiles,
// small n widens the interval relative to the sample sd.
const symChanges = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.02));
const pred = predictiveDistribution(symChanges);
check("predictive symmetric",
  pred !== null && near(pred.probUp, 0.5, 1e-9)
  && pred.q10Change < pred.q50Change && pred.q50Change < pred.q90Change);
const driftChanges = Array.from({ length: 40 }, (_, i) => 0.03 + (i % 2 === 0 ? 0.02 : -0.02));
const predDrift = predictiveDistribution(driftChanges);
check("predictive drift probUp", predDrift !== null && predDrift.probUp > 0.9 && predDrift.probUp < 0.95);
check("predictive short null", predictiveDistribution(symChanges.slice(0, 11)) === null);
const predSmall = predictiveDistribution(symChanges.slice(0, 12));
check("predictive small n wider",
  pred !== null && predSmall !== null
  && (predSmall.q90Change - predSmall.q10Change) > (pred.q90Change - pred.q10Change));

// Interval score: inside = width; miss penalized (2/alpha)*distance.
check("interval score inside", near(intervalScore(90, 110, 100), 20));
check("interval score miss low", near(intervalScore(90, 110, 80), 20 + 10 * 10));
check("interval score miss high", near(intervalScore(90, 110, 115), 20 + 10 * 5));

if (failures > 0) {
  console.error(`forecast-check: ${failures} failure(s)`);
  process.exit(1);
}
console.log("forecast-check: all pass");
