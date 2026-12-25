// Forecast record/evaluation loop (2026-12-25). The operating
// prediction ledger outside the frozen research layer:
//
// - System forecasts are issued weekly by transparent deterministic
//   rules over stored data only (trend on index ETFs, momentum on
//   the 10y yield, mean reversion on VIX), each stating P(up) over a
//   28-day horizon with the signal values frozen into its basis text.
// - Manual forecasts record a judgment (direction + confidence +
//   basis + invalidation) before its horizon; the reference value is
//   the latest stored value at issuance, so a forecast cannot be
//   backdated or quietly rebased.
// - Evaluation is automatic: when a stored bar/observation on or
//   after the horizon date exists, the outcome is filled once and
//   scored (Brier, log loss, hit) against the naive base-rate
//   probability frozen at issuance. Nothing is evaluated from data
//   that did not exist after the horizon.
// - Misses wait for a review (failure cause, alternative explanation,
//   lesson). A single miss never rewrites a rule; the summary shows
//   counts so repeated patterns are visible as records.
//
// runForecastLoop is the scheduled entry point (daily): evaluate due
// forecasts, then issue this week's system forecasts if the weekly
// gate allows. It makes no external calls.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gte, isNull, sql } from "drizzle-orm";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import {
  baseRateUp, betaPosterior, brierScore, calibrationBuckets,
  clipProbability, horizonChanges, intervalScore, isHit, logLoss, mean,
  meanReversionZ, predictiveDistribution, ruleProbability, trendSignalZ,
  type BetaPosterior,
} from "./forecast-math";

const HORIZON_DAYS = 28;
const WEEKLY_GATE_DAYS = 6;

interface RuleTarget {
  ruleId: string;
  ruleLabelKo: string;
  targetKind: "symbol" | "series";
  targetKey: string;
  targetLabel: string;
  unit: string;
  signal: "trend" | "meanReversion";
  stepObs: number; // observations spanning the horizon, for base rate
}

const RULE_TARGETS: RuleTarget[] = [
  { ruleId: "trend-4w", ruleLabelKo: "추세 규칙 (50일 평균 거리 + 20일 모멘텀)", targetKind: "symbol", targetKey: "SPY", targetLabel: "S&P 500 추종 ETF (SPY)", unit: "USD", signal: "trend", stepObs: 20 },
  { ruleId: "trend-4w", ruleLabelKo: "추세 규칙 (50일 평균 거리 + 20일 모멘텀)", targetKind: "symbol", targetKey: "QQQ", targetLabel: "나스닥100 추종 ETF (QQQ)", unit: "USD", signal: "trend", stepObs: 20 },
  { ruleId: "trend-4w", ruleLabelKo: "추세 규칙 (50일 평균 거리 + 20일 모멘텀)", targetKind: "symbol", targetKey: "IWM", targetLabel: "러셀2000 추종 ETF (IWM)", unit: "USD", signal: "trend", stepObs: 20 },
  { ruleId: "trend-4w", ruleLabelKo: "추세 규칙 (50일 평균 거리 + 20일 모멘텀)", targetKind: "symbol", targetKey: "DIA", targetLabel: "다우 추종 ETF (DIA)", unit: "USD", signal: "trend", stepObs: 20 },
  { ruleId: "yield-trend-4w", ruleLabelKo: "금리 추세 규칙 (50관측 평균 거리 + 20관측 변화)", targetKind: "series", targetKey: "fred:DGS10", targetLabel: "미국 국채 10년물 수익률", unit: "%", signal: "trend", stepObs: 20 },
  { ruleId: "vix-meanrev-4w", ruleLabelKo: "VIX 평균회귀 규칙 (250관측 중앙값 거리)", targetKind: "series", targetKey: "fred:VIXCLS", targetLabel: "VIX 변동성 지수", unit: "지수", signal: "meanReversion", stepObs: 20 },
];

function addDaysIso(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function todayEtIso(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" })
    .format(new Date());
}

interface StoredPoint { date: string; value: number }

/** Ascending stored history for a target (canonical bars or series
 * observations), latest last. Bounded: the rules need ~250 points
 * and the base rate a few years, never the whole table. */
async function loadHistory(
  ctx: Ctx, targetKind: "symbol" | "series", targetKey: string, limit = 1500,
): Promise<StoredPoint[]> {
  const db = ctx.db<typeof schema>();
  if (targetKind === "symbol") {
    const rows = await db
      .select({ date: schema.priceHistoryCanonical.date, value: schema.priceHistoryCanonical.close })
      .from(schema.priceHistoryCanonical)
      .where(eq(schema.priceHistoryCanonical.symbol, targetKey))
      .orderBy(desc(schema.priceHistoryCanonical.date))
      .limit(limit);
    return rows.reverse();
  }
  const rows = await db
    .select({ date: schema.indicatorObservations.periodDate, value: schema.indicatorObservations.value })
    .from(schema.indicatorObservations)
    .where(eq(schema.indicatorObservations.seriesPk, targetKey))
    .orderBy(desc(schema.indicatorObservations.periodDate))
    .limit(limit);
  return rows.reverse();
}

/** First stored value on/after a date — the evaluation actual. */
async function firstValueOnOrAfter(
  ctx: Ctx, targetKind: "symbol" | "series", targetKey: string, dateIso: string,
): Promise<StoredPoint | null> {
  const db = ctx.db<typeof schema>();
  if (targetKind === "symbol") {
    const rows = await db
      .select({ date: schema.priceHistoryCanonical.date, value: schema.priceHistoryCanonical.close })
      .from(schema.priceHistoryCanonical)
      .where(and(
        eq(schema.priceHistoryCanonical.symbol, targetKey),
        gte(schema.priceHistoryCanonical.date, dateIso),
      ))
      .orderBy(asc(schema.priceHistoryCanonical.date))
      .limit(1);
    return rows[0] ?? null;
  }
  const rows = await db
    .select({ date: schema.indicatorObservations.periodDate, value: schema.indicatorObservations.value })
    .from(schema.indicatorObservations)
    .where(and(
      eq(schema.indicatorObservations.seriesPk, targetKey),
      gte(schema.indicatorObservations.periodDate, dateIso),
    ))
    .orderBy(asc(schema.indicatorObservations.periodDate))
    .limit(1);
  return rows[0] ?? null;
}

/** Bayesian quantities frozen at issuance, from stored history only:
 * the base-rate posterior (Beta(2,2) prior, non-overlapping horizon
 * windows as likelihood) and the posterior predictive quantiles of
 * the horizon value (Student-t over non-overlapping horizon
 * changes). Nulls when history is too short — the record then says
 * so instead of carrying an interval the data cannot support. */
function bayesianAtIssuance(
  values: number[], stepObs: number, relative: boolean, referenceValue: number,
) {
  const changes = horizonChanges(values, stepObs, relative);
  const upWindows = changes.filter((c) => c > 0).length;
  const basePosterior = changes.length >= 12
    ? betaPosterior(upWindows, changes.length - upWindows)
    : null;
  const predictive = predictiveDistribution(changes);
  const toValue = (change: number) =>
    relative ? referenceValue * (1 + change) : referenceValue + change;
  return {
    naiveCiLow: basePosterior?.ci90Low ?? null,
    naiveCiHigh: basePosterior?.ci90High ?? null,
    predQ10: predictive ? toValue(predictive.q10Change) : null,
    predQ50: predictive ? toValue(predictive.q50Change) : null,
    predQ90: predictive ? toValue(predictive.q90Change) : null,
    predProbUp: predictive?.probUp ?? null,
    predWindows: predictive?.n ?? null,
  };
}

async function evaluateDue(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const open = await db.select().from(schema.forecastRecords)
    .where(eq(schema.forecastRecords.status, "open"))
    .orderBy(asc(schema.forecastRecords.horizonDate))
    .limit(500);
  let evaluated = 0;
  for (const row of open) {
    const actual = await firstValueOnOrAfter(
      ctx, row.targetKind as "symbol" | "series", row.targetKey, row.horizonDate,
    );
    if (!actual || actual.date <= row.referenceDate) continue;
    const outcomeUp = actual.value > row.referenceValue;
    const hit = isHit(row.probabilityUp, outcomeUp);
    const updated = await db.update(schema.forecastRecords).set({
      status: "evaluated",
      actualDate: actual.date,
      actualValue: actual.value,
      outcomeUp,
      hit,
      brier: brierScore(row.probabilityUp, outcomeUp),
      naiveBrier: brierScore(row.naiveProbabilityUp, outcomeUp),
      logLoss: logLoss(row.probabilityUp, outcomeUp),
      pointError: row.predictedValue !== null ? actual.value - row.predictedValue : null,
      intervalHit: row.predQ10 !== null && row.predQ90 !== null
        ? actual.value >= row.predQ10 && actual.value <= row.predQ90 : null,
      intervalScore: row.predQ10 !== null && row.predQ90 !== null
        ? intervalScore(row.predQ10, row.predQ90, actual.value) : null,
      evaluatedAt: new Date(),
      reviewStatus: "pending",
    }).where(and(
      eq(schema.forecastRecords.id, row.id),
      eq(schema.forecastRecords.status, "open"),
      isNull(schema.forecastRecords.actualValue),
    )).returning({ id: schema.forecastRecords.id });
    if (updated.length > 0) evaluated += 1;
  }
  return evaluated;
}

async function generateSystemForecasts(ctx: Ctx): Promise<{ generated: number; notes: string[] }> {
  const db = ctx.db<typeof schema>();
  const notes: string[] = [];
  let generated = 0;
  for (const target of RULE_TARGETS) {
    const history = await loadHistory(ctx, target.targetKind, target.targetKey);
    const latest = history[history.length - 1];
    if (!latest) {
      notes.push(`${target.targetKey}: 저장 데이터 없음`);
      continue;
    }
    // Weekly gate: one system forecast per rule/target per ~week,
    // keyed on the reference date so reruns cannot stack duplicates.
    const recent = await db
      .select({ referenceDate: schema.forecastRecords.referenceDate })
      .from(schema.forecastRecords)
      .where(and(
        eq(schema.forecastRecords.ruleId, target.ruleId),
        eq(schema.forecastRecords.targetKey, target.targetKey),
      ))
      .orderBy(desc(schema.forecastRecords.referenceDate))
      .limit(1);
    const lastRef = recent[0]?.referenceDate;
    if (lastRef && addDaysIso(lastRef, WEEKLY_GATE_DAYS) > latest.date) {
      notes.push(`${target.targetKey}: 주간 게이트 (직전 기준일 ${lastRef})`);
      continue;
    }
    const values = history.map((p) => p.value);
    const zSignal = target.signal === "trend"
      ? trendSignalZ(values)
      : meanReversionZ(values);
    if (zSignal === null) {
      notes.push(`${target.targetKey}: 신호 계산에 필요한 이력 부족 (${values.length}관측)`);
      continue;
    }
    const probabilityUp = ruleProbability(zSignal);
    const base = baseRateUp(values, target.stepObs);
    const naiveProbabilityUp = clipProbability(base ?? 0.5);
    const bayes = bayesianAtIssuance(
      values, target.stepObs, target.targetKind === "symbol", latest.value,
    );
    const horizonDate = addDaysIso(latest.date, HORIZON_DAYS);
    const basis =
      `${target.ruleLabelKo}. 기준일 ${latest.date} 값 ${latest.value}`
      + ` · 신호 z=${zSignal.toFixed(2)} → 상승 확률 ${(probabilityUp * 100).toFixed(0)}%`
      + ` (로지스틱 k=0.6, 5–95% 제한)`
      + ` · 기준선(과거 ${target.stepObs}관측 상승 빈도) `
      + (base !== null ? `${(base * 100).toFixed(0)}%` : "이력 부족으로 50%")
      + (bayes.predQ10 !== null && bayes.predQ90 !== null
        ? ` · 사후 예측 80% 구간 ${bayes.predQ10.toFixed(2)}–${bayes.predQ90.toFixed(2)}`
          + ` (비가중 ${bayes.predWindows}개 구간, Student-t)`
        : " · 사후 예측구간은 이력 부족으로 없음")
      + `. 기한 ${horizonDate} 이후 첫 저장값으로 평가합니다.`;
    const inserted = await db.insert(schema.forecastRecords).values({
      origin: "system",
      ruleId: target.ruleId,
      targetKind: target.targetKind,
      targetKey: target.targetKey,
      targetLabel: target.targetLabel,
      unit: target.unit,
      issuedAt: new Date(),
      referenceDate: latest.date,
      referenceValue: latest.value,
      horizonDays: HORIZON_DAYS,
      horizonDate,
      probabilityUp,
      naiveProbabilityUp,
      ...bayes,
      basis,
    }).onConflictDoNothing().returning({ id: schema.forecastRecords.id });
    if (inserted.length > 0) generated += 1;
    else notes.push(`${target.targetKey}: 같은 기준일 기록이 이미 있음`);
  }
  return { generated, notes };
}

async function runLoop(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const evaluated = await evaluateDue(ctx);
  const { generated, notes } = await generateSystemForecasts(ctx);
  const note = `평가 ${evaluated}건 · 신규 시스템 예측 ${generated}건`
    + (notes.length ? ` · ${notes.join(" / ")}` : "");
  const existing = await db.select().from(schema.forecastLoopState)
    .where(eq(schema.forecastLoopState.id, 1)).limit(1);
  if (existing[0]) {
    await db.update(schema.forecastLoopState).set({
      lastRunAt: new Date(), lastGenerated: generated,
      lastEvaluated: evaluated, lastNote: note,
      totalRuns: existing[0].totalRuns + 1,
    }).where(eq(schema.forecastLoopState.id, 1));
  } else {
    await db.insert(schema.forecastLoopState).values({
      id: 1, lastRunAt: new Date(), lastGenerated: generated,
      lastEvaluated: evaluated, lastNote: note, totalRuns: 1,
    });
  }
  invalidate(ctx, "forecast");
  return { evaluated, generated, note };
}

const recordSchema = z.object({
  id: z.number(),
  origin: z.string(),
  ruleId: z.string().nullable(),
  targetKind: z.string(),
  targetKey: z.string(),
  targetLabel: z.string(),
  unit: z.string(),
  issuedAt: z.string(),
  referenceDate: z.string(),
  referenceValue: z.number(),
  horizonDays: z.number(),
  horizonDate: z.string(),
  probabilityUp: z.number(),
  naiveProbabilityUp: z.number(),
  naiveCiLow: z.number().nullable(),
  naiveCiHigh: z.number().nullable(),
  predQ10: z.number().nullable(),
  predQ50: z.number().nullable(),
  predQ90: z.number().nullable(),
  predProbUp: z.number().nullable(),
  predWindows: z.number().nullable(),
  intervalHit: z.boolean().nullable(),
  intervalScore: z.number().nullable(),
  predictedValue: z.number().nullable(),
  basis: z.string(),
  invalidation: z.string().nullable(),
  status: z.string(),
  actualDate: z.string().nullable(),
  actualValue: z.number().nullable(),
  outcomeUp: z.boolean().nullable(),
  hit: z.boolean().nullable(),
  brier: z.number().nullable(),
  naiveBrier: z.number().nullable(),
  logLoss: z.number().nullable(),
  pointError: z.number().nullable(),
  evaluatedAt: z.string().nullable(),
  reviewStatus: z.string().nullable(),
  failureCause: z.string().nullable(),
  alternativeExplanation: z.string().nullable(),
  lesson: z.string().nullable(),
  reviewedAt: z.string().nullable(),
});

type RecordRow = typeof schema.forecastRecords.$inferSelect;

function toRecord(row: RecordRow): z.infer<typeof recordSchema> {
  return {
    id: row.id, origin: row.origin, ruleId: row.ruleId,
    targetKind: row.targetKind, targetKey: row.targetKey,
    targetLabel: row.targetLabel, unit: row.unit,
    issuedAt: row.issuedAt.toISOString(),
    referenceDate: row.referenceDate, referenceValue: row.referenceValue,
    horizonDays: row.horizonDays, horizonDate: row.horizonDate,
    probabilityUp: row.probabilityUp,
    naiveProbabilityUp: row.naiveProbabilityUp,
    naiveCiLow: row.naiveCiLow, naiveCiHigh: row.naiveCiHigh,
    predQ10: row.predQ10, predQ50: row.predQ50, predQ90: row.predQ90,
    predProbUp: row.predProbUp, predWindows: row.predWindows,
    intervalHit: row.intervalHit, intervalScore: row.intervalScore,
    predictedValue: row.predictedValue, basis: row.basis,
    invalidation: row.invalidation, status: row.status,
    actualDate: row.actualDate, actualValue: row.actualValue,
    outcomeUp: row.outcomeUp, hit: row.hit, brier: row.brier,
    naiveBrier: row.naiveBrier, logLoss: row.logLoss,
    pointError: row.pointError,
    evaluatedAt: row.evaluatedAt?.toISOString() ?? null,
    reviewStatus: row.reviewStatus, failureCause: row.failureCause,
    alternativeExplanation: row.alternativeExplanation,
    lesson: row.lesson, reviewedAt: row.reviewedAt?.toISOString() ?? null,
  };
}

function summarize(rows: RecordRow[]) {
  const evaluated = rows.filter((r) => r.status === "evaluated");
  const briers = evaluated.map((r) => r.brier).filter((v): v is number => v !== null);
  const naiveBriers = evaluated.map((r) => r.naiveBrier).filter((v): v is number => v !== null);
  const meanBrier = mean(briers);
  const meanNaiveBrier = mean(naiveBriers);
  return {
    total: rows.length,
    open: rows.filter((r) => r.status === "open").length,
    evaluated: evaluated.length,
    hits: evaluated.filter((r) => r.hit).length,
    hitRate: evaluated.length
      ? evaluated.filter((r) => r.hit).length / evaluated.length : null,
    meanBrier,
    meanNaiveBrier,
    skill: meanBrier !== null && meanNaiveBrier !== null && meanNaiveBrier > 0
      ? 1 - meanBrier / meanNaiveBrier : null,
    meanLogLoss: mean(evaluated.map((r) => r.logLoss).filter((v): v is number => v !== null)),
    reviewPending: evaluated.filter((r) => r.reviewStatus === "pending").length,
    reviewed: evaluated.filter((r) => r.reviewStatus === "reviewed").length,
    nextHorizonDate: rows.filter((r) => r.status === "open")
      .map((r) => r.horizonDate).sort()[0] ?? null,
  };
}

const posteriorSchema = z.object({
  successes: z.number(), failures: z.number(),
  mean: z.number(), ci90Low: z.number(), ci90High: z.number(),
  probAboveHalf: z.number(),
});

function toPosterior(post: BetaPosterior): z.infer<typeof posteriorSchema> {
  return {
    successes: post.successes, failures: post.failures,
    mean: post.mean, ci90Low: post.ci90Low, ci90High: post.ci90High,
    probAboveHalf: post.probAboveHalf,
  };
}

/** Hit-rate posterior from evaluated rows: each evaluation is one
 * Bernoulli observation; with none, this is the Beta(2,2) prior. */
function hitPosterior(rows: RecordRow[]): BetaPosterior {
  const evaluated = rows.filter((r) => r.status === "evaluated" && r.hit !== null);
  const hits = evaluated.filter((r) => r.hit).length;
  return betaPosterior(hits, evaluated.length - hits);
}

export function createForecastLoopActions() {
  return {
    getForecastLoop: defineAction({
      description:
        "Returns the forecast record/evaluation loop: loop heartbeat (last run, generated/evaluated counts), open and evaluated forecast records with frozen probability, reference value, horizon, basis, realized outcome and Brier/log-loss/hit scores against the naive base rate, aggregate skill and calibration buckets, and per-rule breakdowns. Read-only; reads stored records only.",
      request: z.object({}),
      response: z.object({
        state: z.object({
          lastRunAt: z.string().nullable(),
          lastGenerated: z.number(),
          lastEvaluated: z.number(),
          lastNote: z.string().nullable(),
          totalRuns: z.number(),
        }),
        summary: z.object({
          total: z.number(), open: z.number(), evaluated: z.number(),
          hits: z.number(), hitRate: z.number().nullable(),
          meanBrier: z.number().nullable(),
          meanNaiveBrier: z.number().nullable(),
          skill: z.number().nullable(),
          meanLogLoss: z.number().nullable(),
          reviewPending: z.number(), reviewed: z.number(),
          nextHorizonDate: z.string().nullable(),
        }),
        calibration: z.array(z.object({
          label: z.string(), count: z.number(),
          meanProbability: z.number().nullable(),
          realizedFrequency: z.number().nullable(),
          realizedCi90Low: z.number().nullable(),
          realizedCi90High: z.number().nullable(),
        })),
        byRule: z.array(z.object({
          key: z.string(), label: z.string(), total: z.number(),
          evaluated: z.number(), hitRate: z.number().nullable(),
          meanBrier: z.number().nullable(),
          meanNaiveBrier: z.number().nullable(),
          hitPosterior: posteriorSchema,
        })),
        bayesian: z.object({
          // Overall hit-rate posterior across every evaluated record.
          overallHitPosterior: posteriorSchema,
          // 80% predictive-interval coverage: nominal 80%, judged
          // with its own Beta posterior instead of a bare rate.
          coverage: z.object({
            scored: z.number(), inside: z.number(),
            posterior: posteriorSchema,
            meanIntervalScore: z.number().nullable(),
          }),
          // Current posterior predictive per rule target, computed
          // from stored history at read time. Reference only — the
          // frozen issuance interval lives on each record.
          targets: z.array(z.object({
            targetKey: z.string(), targetLabel: z.string(), unit: z.string(),
            referenceDate: z.string().nullable(),
            referenceValue: z.number().nullable(),
            horizonDays: z.number(),
            basePosterior: posteriorSchema.nullable(),
            predQ10: z.number().nullable(),
            predQ50: z.number().nullable(),
            predQ90: z.number().nullable(),
            predProbUp: z.number().nullable(),
            predWindows: z.number().nullable(),
          })),
        }),
        records: z.array(recordSchema),
        rulesKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.forecastRecords)
          .orderBy(desc(schema.forecastRecords.id)).limit(400);
        const stateRows = await db.select().from(schema.forecastLoopState)
          .where(eq(schema.forecastLoopState.id, 1)).limit(1);
        const state = stateRows[0];
        const evaluated = rows.filter(
          (r): r is RecordRow & { outcomeUp: boolean } =>
            r.status === "evaluated" && r.outcomeUp !== null,
        );
        const groups = new Map<string, RecordRow[]>();
        for (const row of rows) {
          const key = row.origin === "system" ? (row.ruleId ?? "system") : "manual";
          groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        const ruleLabel = (key: string): string =>
          key === "manual" ? "수동 판단 예측"
          : RULE_TARGETS.find((t) => t.ruleId === key)?.ruleLabelKo ?? key;
        return {
          state: {
            lastRunAt: state?.lastRunAt?.toISOString() ?? null,
            lastGenerated: state?.lastGenerated ?? 0,
            lastEvaluated: state?.lastEvaluated ?? 0,
            lastNote: state?.lastNote ?? null,
            totalRuns: state?.totalRuns ?? 0,
          },
          summary: summarize(rows),
          calibration: calibrationBuckets(evaluated.map((r) => ({
            probabilityUp: r.probabilityUp, outcomeUp: r.outcomeUp,
          }))).map((b) => {
            const ups = b.realizedFrequency !== null
              ? Math.round(b.realizedFrequency * b.count) : 0;
            const post = b.count > 0 ? betaPosterior(ups, b.count - ups) : null;
            return {
              label: b.label, count: b.count,
              meanProbability: b.meanProbability,
              realizedFrequency: b.realizedFrequency,
              realizedCi90Low: post?.ci90Low ?? null,
              realizedCi90High: post?.ci90High ?? null,
            };
          }),
          byRule: [...groups.entries()].map(([key, group]) => {
            const s = summarize(group);
            return {
              key, label: ruleLabel(key), total: s.total,
              evaluated: s.evaluated, hitRate: s.hitRate,
              meanBrier: s.meanBrier, meanNaiveBrier: s.meanNaiveBrier,
              hitPosterior: toPosterior(hitPosterior(group)),
            };
          }),
          bayesian: await (async () => {
            const scored = rows.filter(
              (r) => r.status === "evaluated" && r.intervalHit !== null,
            );
            const inside = scored.filter((r) => r.intervalHit).length;
            const targets = [];
            for (const target of RULE_TARGETS) {
              // Same history depth as issuance, so the reference
              // distribution matches what a forecast issued now
              // would freeze.
              const history = await loadHistory(
                ctx, target.targetKind, target.targetKey,
              );
              const latest = history[history.length - 1];
              const values = history.map((pt) => pt.value);
              const changes = horizonChanges(
                values, target.stepObs, target.targetKind === "symbol",
              );
              const upWindows = changes.filter((c) => c > 0).length;
              const bayes = latest
                ? bayesianAtIssuance(
                  values, target.stepObs,
                  target.targetKind === "symbol", latest.value,
                )
                : null;
              targets.push({
                targetKey: target.targetKey,
                targetLabel: target.targetLabel,
                unit: target.unit,
                referenceDate: latest?.date ?? null,
                referenceValue: latest?.value ?? null,
                horizonDays: HORIZON_DAYS,
                basePosterior: changes.length >= 12
                  ? toPosterior(betaPosterior(upWindows, changes.length - upWindows))
                  : null,
                predQ10: bayes?.predQ10 ?? null,
                predQ50: bayes?.predQ50 ?? null,
                predQ90: bayes?.predQ90 ?? null,
                predProbUp: bayes?.predProbUp ?? null,
                predWindows: bayes?.predWindows ?? null,
              });
            }
            return {
              overallHitPosterior: toPosterior(hitPosterior(rows)),
              coverage: {
                scored: scored.length,
                inside,
                posterior: toPosterior(
                  betaPosterior(inside, scored.length - inside),
                ),
                meanIntervalScore: mean(
                  scored.map((r) => r.intervalScore)
                    .filter((v): v is number => v !== null),
                ),
              },
              targets,
            };
          })(),
          records: rows.map(toRecord),
          rulesKo: [
            "시스템 예측은 매주 규칙으로 발행됩니다: 지수 ETF 4종 추세, 10년물 금리 추세, VIX 평균회귀. 각 예측은 28일 뒤 값이 기준값보다 높을 확률(P 상승)을 말합니다.",
            "확률은 신호 z의 로지스틱 변환(k=0.6)이며 5–95%로 제한됩니다. 규칙은 강한 확신을 주장하지 않습니다.",
            "평가는 기한일 이후 첫 저장값으로 자동 수행되고, Brier·로그손실·적중 여부로 채점합니다. 기준선은 발행 시점에 고정한 과거 상승 빈도입니다.",
            "수동 예측은 기한 전에 방향·확신도·근거·무효화 조건과 함께 고정되며, 기준값은 발행 시점의 최신 저장값이라 사후에 바꿀 수 없습니다.",
            "빗나간 예측은 실패 원인·대안 설명·교훈을 기록해야 검토가 닫힙니다. 단일 실패로 규칙을 바꾸지 않고, 반복 패턴이 기록으로 쌓일 때만 규칙 변경을 검토합니다.",
            "베이지안 층: 규칙 적중률은 Beta(2,2) 사전분포(50% 중심, 가상 관측 4건)에서 출발해 평가가 쌓일수록 사후 분포가 갱신됩니다. 표본이 작을 때 신용구간이 넓은 것이 정상이며, 한 번의 실패로 규칙을 기각하지 않습니다.",
            "발행 시점에는 기준선의 사후 구간과 28일 값의 사후 예측 80% 구간(q10–q90, Student-t)이 함께 고정됩니다. 구간은 겹치지 않는 과거 구간만으로 계산합니다 — 겹친 구간을 독립 표본으로 세면 불확실성을 과소평가하기 때문입니다.",
            "예측구간은 대칭 분포 가정이라 왜도와 급변(점프)을 담지 못합니다. 실제값이 구간 안에 드는 비율(명목 80%)과 구간 점수를 추적해 이 가정의 어긋남 자체를 기록으로 검증합니다.",
          ],
        };
      },
    }),
    runForecastLoop: defineAction({
      description:
        "Runs one forecast-loop cycle from stored data only: evaluates every open forecast whose horizon has a stored actual (filling outcome and Brier/log-loss/hit scores exactly once), then issues this week's system rule forecasts if the weekly gate allows, and stamps the loop heartbeat. No external calls; safe to run repeatedly.",
      request: z.object({}),
      response: z.object({
        ok: z.literal(true),
        evaluated: z.number(),
        generated: z.number(),
        note: z.string(),
      }),
      async handler(ctx): Promise<{ ok: true; evaluated: number; generated: number; note: string }> {
        const result = await runLoop(ctx);
        return { ok: true, ...result };
      },
    }),
    addManualForecast: defineAction({
      description:
        "Records a manual judgment forecast before its horizon: target (stored symbol or indicator series), direction, confidence percent, horizon days, basis and invalidation condition. The reference value is the latest stored value at issuance and the naive base rate is frozen alongside; the record can never be edited, only evaluated and reviewed.",
      request: z.object({
        targetKind: z.enum(["symbol", "series"]),
        targetKey: z.string().trim().min(1).max(40),
        direction: z.enum(["up", "down"]),
        confidencePct: z.number().min(51).max(95),
        horizonDays: z.number().int().min(1).max(365),
        predictedValue: z.number().finite().optional(),
        basis: z.string().trim().min(1).max(1000),
        invalidation: z.string().trim().max(500).optional(),
      }),
      response: z.object({ ok: z.literal(true), id: z.number() }),
      async handler(ctx, args): Promise<{ ok: true; id: number }> {
        const db = ctx.db<typeof schema>();
        const targetKey = args.targetKind === "symbol"
          ? args.targetKey.toUpperCase() : args.targetKey;
        const history = await loadHistory(ctx, args.targetKind, targetKey);
        const latest = history[history.length - 1];
        if (!latest) {
          throw new Error(`저장된 데이터가 없는 대상입니다: ${targetKey}. 먼저 수집된 종목·지표만 예측 대상으로 쓸 수 있습니다.`);
        }
        const horizonDate = addDaysIso(todayEtIso(), args.horizonDays);
        if (horizonDate <= latest.date) {
          throw new Error("기한이 기준값 날짜보다 뒤여야 합니다. 저장 데이터가 오래됐으면 먼저 갱신하세요.");
        }
        let targetLabel = targetKey;
        let unit = args.targetKind === "symbol" ? "USD" : "";
        if (args.targetKind === "series") {
          const meta = await db.select().from(schema.indicatorSeries)
            .where(eq(schema.indicatorSeries.id, targetKey)).limit(1);
          if (meta[0]) { targetLabel = meta[0].titleKo; unit = meta[0].unit; }
        } else {
          const preset = RULE_TARGETS.find((t) => t.targetKey === targetKey);
          if (preset) targetLabel = preset.targetLabel;
        }
        const stepObs = Math.max(1, Math.round(args.horizonDays * 5 / 7));
        const base = baseRateUp(history.map((p) => p.value), stepObs);
        const probabilityUp = clipProbability(
          args.direction === "up" ? args.confidencePct / 100 : 1 - args.confidencePct / 100,
        );
        const bayes = bayesianAtIssuance(
          history.map((pt) => pt.value), stepObs,
          args.targetKind === "symbol", latest.value,
        );
        const inserted = await db.insert(schema.forecastRecords).values({
          origin: "manual",
          ruleId: null,
          targetKind: args.targetKind,
          targetKey,
          targetLabel,
          unit,
          issuedAt: new Date(),
          referenceDate: latest.date,
          referenceValue: latest.value,
          horizonDays: args.horizonDays,
          horizonDate,
          probabilityUp,
          naiveProbabilityUp: clipProbability(base ?? 0.5),
          ...bayes,
          predictedValue: args.predictedValue ?? null,
          basis: args.basis
            + ` (기준값 ${latest.date} ${latest.value}`
            + ` · 기준선 ${base !== null ? `${(base * 100).toFixed(0)}%` : "이력 부족으로 50%"})`,
          invalidation: args.invalidation || null,
        }).returning({ id: schema.forecastRecords.id });
        invalidate(ctx, "forecast");
        return { ok: true, id: inserted[0]?.id ?? 0 };
      },
    }),
    reviewForecast: defineAction({
      description:
        "Closes the review of an evaluated forecast by recording the failure cause (or why it worked), an alternative explanation that was tested, and the lesson. The forecast and its score stay immutable; only the review fields are written, once.",
      request: z.object({
        id: z.number().int().positive(),
        failureCause: z.string().trim().min(1).max(1000),
        alternativeExplanation: z.string().trim().min(1).max(1000),
        lesson: z.string().trim().min(1).max(1000),
      }),
      response: z.object({ ok: z.literal(true) }),
      async handler(ctx, args): Promise<{ ok: true }> {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.forecastRecords)
          .where(eq(schema.forecastRecords.id, args.id)).limit(1);
        const row = rows[0];
        if (!row) throw new Error("예측 기록을 찾지 못했습니다.");
        if (row.status !== "evaluated") {
          throw new Error("아직 평가되지 않은 예측은 검토할 수 없습니다. 기한 뒤 실제값이 확정돼야 합니다.");
        }
        if (row.reviewStatus === "reviewed") {
          throw new Error("이미 검토가 닫힌 예측입니다. 검토 기록은 사후 수정하지 않습니다.");
        }
        const updated = await db.update(schema.forecastRecords).set({
          reviewStatus: "reviewed",
          failureCause: args.failureCause,
          alternativeExplanation: args.alternativeExplanation,
          lesson: args.lesson,
          reviewedAt: new Date(),
        }).where(and(
          eq(schema.forecastRecords.id, args.id),
          eq(schema.forecastRecords.reviewStatus, "pending"),
        )).returning({ id: schema.forecastRecords.id });
        if (updated.length === 0) {
          throw new Error("이미 검토가 닫힌 예측입니다. 검토 기록은 사후 수정하지 않습니다.");
        }
        invalidate(ctx, "forecast");
        return { ok: true };
      },
    }),
  };
}

// Referenced by empty-loops so the operations screen counts the
// operating loop, not only the frozen research ledger.
export async function forecastLoopCounts(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select({
    total: sql<number>`count(*)`,
    evaluated: sql<number>`sum(case when ${schema.forecastRecords.status} = 'evaluated' then 1 else 0 end)`,
    open: sql<number>`sum(case when ${schema.forecastRecords.status} = 'open' then 1 else 0 end)`,
    reviewPending: sql<number>`sum(case when ${schema.forecastRecords.reviewStatus} = 'pending' then 1 else 0 end)`,
    latestIssuedAt: sql<number | null>`max(${schema.forecastRecords.issuedAt})`,
    latestEvaluatedAt: sql<number | null>`max(${schema.forecastRecords.evaluatedAt})`,
  }).from(schema.forecastRecords);
  const state = await db.select().from(schema.forecastLoopState)
    .where(eq(schema.forecastLoopState.id, 1)).limit(1);
  return {
    total: Number(rows[0]?.total ?? 0),
    evaluated: Number(rows[0]?.evaluated ?? 0),
    open: Number(rows[0]?.open ?? 0),
    reviewPending: Number(rows[0]?.reviewPending ?? 0),
    latestIssuedAt: rows[0]?.latestIssuedAt ?? null,
    latestEvaluatedAt: rows[0]?.latestEvaluatedAt ?? null,
    lastRunAt: state[0]?.lastRunAt?.getTime() ?? null,
    totalRuns: state[0]?.totalRuns ?? 0,
  };
}
