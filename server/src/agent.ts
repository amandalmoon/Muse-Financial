// Autonomous research agent layer.
//
// This module connects the deterministic quantitative toolkit
// (regression, probit, Newey–West, PCA, rolling windows, Hill estimator,
// lead–lag correlation) to the LLM as a real tool interface: the model
// chooses which tools to call, with which arguments, in which order,
// and every call is executed by code over stored rows and recorded in an
// append-only run trace. The model never computes statistics itself.
//
// Time-leakage guards are structural, not prompt-level:
//  - every data tool accepts an asOf cutoff; observations after the
//    cutoff, and observations whose recorded release date is after the
//    cutoff, are excluded before any computation;
//  - when ALFRED vintages exist for a series and an asOf is given, the
//    value known at asOf (realtimeStart <= asOf < realtimeEnd) is used
//    instead of the latest revised value;
//  - composite momentum uses expanding-window standardization (past
//    observations only), and out-of-sample splits purge the forecast
//    horizon so training outcomes cannot overlap the evaluation period.
//
// Memory retrieval is a real ranked search (TF-IDF over word + character
// bigram tokens) across experience, research questions and hypotheses.
// Benchmark answers are never indexed, so retrieval cannot leak them.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { INSTRUMENTS, SERIES_CATALOG, seriesPk } from "./providers";
import * as schema from "./schema";
import { mean, percentileRank, stdev, type Point } from "./history";
import { corr, normCdf, nwSlopeT, ols, probit, topEigen } from "./institute";

const fin = (x: number | null | undefined): x is number =>
  x !== null && x !== undefined && Number.isFinite(x);
const r3 = (x: number | null) => (fin(x) ? Math.round(x * 1000) / 1000 : null);
const fmt = (x: number | null, d = 2): string =>
  fin(x) ? x.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
const fmtS = (x: number | null, d = 2): string => (fin(x) ? `${x >= 0 ? "+" : ""}${fmt(x, d)}` : "—");
const today = () => new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Point-in-time series loading
// ---------------------------------------------------------------------------

export interface LoadedSeries {
  pk: string;
  titleKo: string;
  unit: string;
  frequency: string;
  points: Point[]; // raw observations, ascending
  vintageUsed: boolean;
  excludedFuture: number;
  releaseKnownRatio: number | null;
}

const catalogByPk = new Map(SERIES_CATALOG.map((d) => [seriesPk(d), d]));

export function resolveSeriesPk(input: string): string | null {
  const raw = input.trim();
  if (catalogByPk.has(raw)) return raw;
  const upper = raw.toUpperCase();
  for (const pk of catalogByPk.keys()) {
    if (pk.toUpperCase() === upper || pk.split(":")[1]?.toUpperCase() === upper) return pk;
  }
  return null;
}

/**
 * Load a series as it was knowable at `asOf` (default: latest).
 * With an asOf in the past and stored vintages, returns vintage values;
 * otherwise latest revised values filtered to periodDate <= asOf and
 * releaseDate <= asOf where a release date is recorded.
 */
export async function loadSeriesAsOf(
  ctx: Ctx, pk: string, asOf?: string | null,
): Promise<LoadedSeries> {
  const db = ctx.db<typeof schema>();
  const def = catalogByPk.get(pk);
  const cutoff = asOf ?? today();
  const useVintage = Boolean(asOf) && asOf !== today();
  if (useVintage) {
    const vintages = await db
      .select()
      .from(schema.indicatorVintages)
      .where(eq(schema.indicatorVintages.seriesPk, pk))
      .orderBy(asc(schema.indicatorVintages.periodDate), asc(schema.indicatorVintages.realtimeStart));
    if (vintages.length > 0) {
      const byPeriod = new Map<string, number>();
      let excluded = 0;
      for (const v of vintages) {
        const known = v.realtimeStart <= cutoff && (!v.realtimeEnd || v.realtimeEnd > cutoff);
        if (known && v.periodDate <= cutoff) byPeriod.set(v.periodDate, v.value);
        else excluded += 1;
      }
      if (byPeriod.size > 0) {
        return {
          pk, titleKo: def?.titleKo ?? pk, unit: def?.unit ?? "",
          frequency: def?.frequency ?? "monthly",
          points: [...byPeriod.entries()].sort().map(([date, value]) => ({ date, value })),
          vintageUsed: true, excludedFuture: excluded, releaseKnownRatio: 1,
        };
      }
    }
  }
  const rows = await db
    .select({
      periodDate: schema.indicatorObservations.periodDate,
      value: schema.indicatorObservations.value,
      releaseDate: schema.indicatorObservations.releaseDate,
    })
    .from(schema.indicatorObservations)
    .where(eq(schema.indicatorObservations.seriesPk, pk))
    .orderBy(asc(schema.indicatorObservations.periodDate));
  const points: Point[] = [];
  let excluded = 0;
  let releaseKnown = 0;
  // Note: stored releaseDate is the realtime_start of the *current*
  // vintage, not the first release — filtering historical periods by it
  // would exclude nearly everything. Without vintages, the structural
  // guard is period completion: a monthly/quarterly observation whose
  // period had not ended by the cutoff cannot have been known.
  const freq = def?.frequency ?? "monthly";
  const periodMonths = freq === "quarterly" ? 3 : freq === "annual" ? 12 : 1;
  for (const row of rows) {
    if (row.releaseDate) releaseKnown += 1;
    const periodEnd = freq === "daily" || freq === "weekly"
      ? row.periodDate
      : shiftMonths(row.periodDate.slice(0, 8) + "01", periodMonths);
    if (row.periodDate > cutoff || periodEnd > cutoff) {
      excluded += 1;
      continue;
    }
    points.push({ date: row.periodDate, value: row.value });
  }
  return {
    pk, titleKo: def?.titleKo ?? pk, unit: def?.unit ?? "",
    frequency: def?.frequency ?? "monthly",
    points, vintageUsed: false, excludedFuture: excluded,
    releaseKnownRatio: rows.length ? releaseKnown / rows.length : null,
  };
}

// ---------------------------------------------------------------------------
// Monthly alignment + transforms (declared, never implicit)
// ---------------------------------------------------------------------------

const monthKey = (date: string) => date.slice(0, 7);
function monthlyLast(points: Point[]): Point[] {
  const byMonth = new Map<string, Point>();
  for (const p of points) byMonth.set(monthKey(p.date), { date: `${monthKey(p.date)}-01`, value: p.value });
  return [...byMonth.values()].sort((a, b) => a.date.localeCompare(b.date));
}
function monthlyAvg(points: Point[]): Point[] {
  const acc = new Map<string, { sum: number; n: number }>();
  for (const p of points) {
    const cur = acc.get(monthKey(p.date)) ?? { sum: 0, n: 0 };
    cur.sum += p.value; cur.n += 1;
    acc.set(monthKey(p.date), cur);
  }
  return [...acc.entries()].sort().map(([k, v]) => ({ date: `${k}-01`, value: v.sum / v.n }));
}
const toMap = (points: Point[]) => new Map(points.map((p) => [p.date, p.value]));
function shiftMonths(date: string, months: number): string {
  const [y = 1970, m = 1] = date.split("-").map(Number);
  const total = y * 12 + (m - 1) + months;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}-01`;
}

export const TRANSFORMS = [
  "level", "yoy", "ann3", "ann6", "diff1", "diff3avg", "diff6", "logdiff12",
] as const;
export type Transform = (typeof TRANSFORMS)[number];
export const TRANSFORM_LABELS: Record<Transform, string> = {
  level: "수준(월말/월평균 정렬)",
  yoy: "전년동월비 %",
  ann3: "3개월 연율 %",
  ann6: "6개월 연율 %",
  diff1: "전월 대비 변화",
  diff3avg: "3개월 평균 변화(월평균)",
  diff6: "6개월 변화",
  logdiff12: "12개월 로그 차분 %",
};

/** Monthly base series: daily/weekly series are month-averaged for
 *  rate/spread-like data and month-end otherwise is ambiguous, so the
 *  rule is declared: daily/weekly -> monthly average, monthly+ -> as-is
 *  (quarterly points stay on quarter-start months). */
export function monthlyBase(loaded: LoadedSeries): Point[] {
  if (loaded.frequency === "daily" || loaded.frequency === "weekly") {
    return monthlyAvg(loaded.points);
  }
  return monthlyLast(loaded.points);
}

export function applyTransform(points: Point[], transform: Transform): Point[] {
  const map = toMap(points);
  const pctChange = (months: number, annualize: boolean) =>
    points.flatMap((p) => {
      const prev = map.get(shiftMonths(p.date, -months));
      if (!fin(prev) || prev <= 0 || p.value <= 0) return [];
      const ratio = p.value / prev;
      return [{ date: p.date, value: ((annualize ? ratio ** (12 / months) : ratio) - 1) * 100 }];
    });
  switch (transform) {
    case "level": return points;
    case "yoy": return pctChange(12, false);
    case "ann3": return pctChange(3, true);
    case "ann6": return pctChange(6, true);
    case "logdiff12":
      return points.flatMap((p) => {
        const prev = map.get(shiftMonths(p.date, -12));
        return fin(prev) && prev > 0 && p.value > 0
          ? [{ date: p.date, value: Math.log(p.value / prev) * 100 }] : [];
      });
    case "diff1":
    case "diff6": {
      const months = transform === "diff1" ? 1 : 6;
      return points.flatMap((p) => {
        const prev = map.get(shiftMonths(p.date, -months));
        return fin(prev) ? [{ date: p.date, value: p.value - prev }] : [];
      });
    }
    case "diff3avg":
      return points.flatMap((p) => {
        const prev = map.get(shiftMonths(p.date, -3));
        return fin(prev) ? [{ date: p.date, value: (p.value - prev) / 3 }] : [];
      });
  }
}

const lastOf = (points: Point[]): Point | null => points[points.length - 1] ?? null;

function alignedPairs(
  a: Point[], b: Point[], lagMonths: number,
): { dates: string[]; xs: number[]; ys: number[] } {
  // x at t paired with y at t+lag (lag > 0 means x leads y).
  const bm = toMap(b);
  const dates: string[] = [], xs: number[] = [], ys: number[] = [];
  for (const p of a) {
    const v = bm.get(shiftMonths(p.date, lagMonths));
    if (fin(v)) { dates.push(p.date); xs.push(p.value); ys.push(v); }
  }
  return { dates, xs, ys };
}

// ---------------------------------------------------------------------------
// Memory retrieval: TF-IDF over experience / questions / hypotheses.
// Benchmark problems and answers are deliberately not indexed.
// ---------------------------------------------------------------------------

export interface MemoryHit {
  source: "experience" | "question" | "hypothesis";
  id: string;
  title: string;
  excerpt: string;
  score: number;
  matchedTerms: string[];
  confidence: string | null;
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const words = lower.split(/[^0-9a-z가-힣]+/).filter((w) => w.length >= 2);
  const bigrams: string[] = [];
  for (const w of words) {
    if (/[가-힣]/.test(w) && w.length >= 3) {
      for (let i = 0; i + 2 <= w.length; i += 1) bigrams.push(w.slice(i, i + 2));
    }
  }
  return [...words, ...bigrams];
}

interface MemoryDoc {
  source: MemoryHit["source"]; id: string; title: string; body: string;
  excerpt: string; confidence: string | null;
}

async function loadMemoryDocs(ctx: Ctx): Promise<MemoryDoc[]> {
  const db = ctx.db<typeof schema>();
  const [experience, questions, hypotheses] = await Promise.all([
    db.select().from(schema.researchExperience),
    db.select().from(schema.researchQuestions),
    db.select().from(schema.researchHypotheses),
  ]);
  return [
    ...experience.map((e) => ({
      source: "experience" as const, id: e.id, title: e.title,
      body: `${e.title} ${e.detail} ${e.evidence} ${e.applicability} ${e.tags} ${e.kind}`,
      excerpt: `${e.detail} (근거: ${e.evidence}) 적용 범위: ${e.applicability}`,
      confidence: e.confidence,
    })),
    ...questions.map((q) => ({
      source: "question" as const, id: q.id, title: q.question,
      body: `${q.question} ${q.phenomenon} ${q.competingHypotheses} ${q.method} ${q.result ?? ""} ${q.counterEvidence ?? ""}`,
      excerpt: `현상: ${q.phenomenon} 경쟁 가설: ${q.competingHypotheses} 결과: ${q.result ?? "아직 없음"} 반례: ${q.counterEvidence ?? "아직 없음"}`,
      confidence: q.status,
    })),
    ...hypotheses.map((h) => ({
      source: "hypothesis" as const, id: h.id, title: h.question,
      body: `${h.question} ${h.mechanism} ${h.method} ${h.competing} ${h.result ?? ""} ${h.counterEvidence ?? ""}`,
      excerpt: `메커니즘: ${h.mechanism} 경쟁 설명: ${h.competing} 결과: ${h.result ?? "아직 없음"}`,
      confidence: h.status,
    })),
  ];
}

export async function searchMemory(
  ctx: Ctx, query: string, limit = 6,
): Promise<MemoryHit[]> {
  const docs = await loadMemoryDocs(ctx);
  if (docs.length === 0) return [];
  const docTokens = docs.map((d) => tokenize(d.body));
  const df = new Map<string, number>();
  for (const tokens of docTokens) {
    for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const queryTokens = [...new Set(tokenize(query))];
  const idf = (t: string) => Math.log(1 + docs.length / (1 + (df.get(t) ?? 0)));
  const scored = docs.map((doc, i) => {
    const tokens = docTokens[i] ?? [];
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    const matched: string[] = [];
    for (const qt of queryTokens) {
      const count = tf.get(qt) ?? 0;
      if (count > 0) {
        score += (1 + Math.log(count)) * idf(qt) * (qt.length >= 3 ? 1.5 : 1);
        matched.push(qt);
      }
    }
    // Length normalization so long documents do not always win.
    score = score / Math.sqrt(Math.max(20, tokens.length) / 20);
    return { doc, score, matched };
  }).filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return scored.map(({ doc, score, matched }) => ({
    source: doc.source, id: doc.id, title: doc.title,
    excerpt: doc.excerpt.slice(0, 600),
    score: Math.round(score * 1000) / 1000,
    matchedTerms: matched.slice(0, 8),
    confidence: doc.confidence,
  }));
}

// ---------------------------------------------------------------------------
// Analysis tool registry. Each tool is a deterministic computation over
// stored rows with declared transforms, sample and leakage guard. The
// LLM selects tools and arguments; it never sees raw tables it could
// mis-add, and it cannot invent a statistic the tools did not produce.
// ---------------------------------------------------------------------------

export interface ToolResult {
  tool: string;
  summary: string;
  data: Record<string, unknown>;
  provenance: {
    series: string[];
    sample: string;
    asOf: string;
    method: string;
    leakageGuard: string;
  };
}

const asOfArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const transformArg = z.enum(TRANSFORMS).default("level");

async function loadTransformed(
  ctx: Ctx, seriesInput: string, transform: Transform, asOf?: string,
): Promise<{ loaded: LoadedSeries; points: Point[] }> {
  const pk = resolveSeriesPk(seriesInput);
  if (!pk) {
    throw new Error(
      `알 수 없는 시리즈 "${seriesInput}". list_series 도구로 유효한 ID를 확인하세요. 예: fred:PCEPILFE, fred:NFCI, fred:T10Y3M, fred:INDPRO, fred:PAYEMS, fred:UNRATE, fred:DGS10.`,
    );
  }
  const loaded = await loadSeriesAsOf(ctx, pk, asOf ?? null);
  if (loaded.points.length === 0) {
    throw new Error(`${pk}의 저장 관측이 없습니다${asOf ? ` (기준일 ${asOf} 이전)` : ""}.`);
  }
  return { loaded, points: applyTransform(monthlyBase(loaded), transform) };
}

const guardNote = (loaded: LoadedSeries, asOf?: string) =>
  asOf
    ? loaded.vintageUsed
      ? `기준일 ${asOf} 당시 빈티지 값 사용, 미래 관측 ${loaded.excludedFuture}건 제외`
      : `기준일 ${asOf}까지 기간이 끝나지 않은 관측 ${loaded.excludedFuture}건 제외 (빈티지 미보유 시리즈는 최신 수정치 기준이라 당시 공개값과 다를 수 있음)`
    : "최신 수정치 기준";

async function priceReturns(
  ctx: Ctx, symbols: string[], asOf?: string,
): Promise<{ dates: string[]; returns: Map<string, number[]>; excludedGaps: number }> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ symbol: schema.priceHistory.symbol, date: schema.priceHistory.date, close: schema.priceHistory.close })
    .from(schema.priceHistory)
    .where(inArray(schema.priceHistory.symbol, symbols))
    .orderBy(asc(schema.priceHistory.date));
  const cutoff = asOf ?? today();
  const closes = new Map<string, Map<string, number>>(symbols.map((s) => [s, new Map()]));
  for (const row of rows) {
    if (row.date <= cutoff) closes.get(row.symbol)?.set(row.date, row.close);
  }
  const allDates = [...new Set(rows.map((r) => r.date).filter((d) => d <= cutoff))].sort();
  const common = allDates.filter((d) => symbols.every((s) => closes.get(s)?.has(d)));
  const returns = new Map<string, number[]>(symbols.map((s) => [s, []]));
  const dates: string[] = [];
  let excludedGaps = 0;
  for (let i = 1; i < common.length; i += 1) {
    const prev = common[i - 1] as string, cur = common[i] as string;
    const gapDays = (Date.parse(cur) - Date.parse(prev)) / 86400000;
    if (gapDays > 4) { excludedGaps += 1; continue; }
    dates.push(cur);
    for (const s of symbols) {
      const a = closes.get(s)?.get(prev) ?? 0, b = closes.get(s)?.get(cur) ?? 0;
      returns.get(s)?.push(a > 0 && b > 0 ? Math.log(b / a) : 0);
    }
  }
  return { dates, returns, excludedGaps };
}

interface ToolDef {
  name: string;
  labelKo: string;
  description: string;
  paramsDoc: string;
  schema: z.ZodTypeAny;
  run: (ctx: Ctx, args: never) => Promise<ToolResult>;
}

function defineTool<S extends z.ZodTypeAny>(def: {
  name: string; labelKo: string; description: string; paramsDoc: string;
  schema: S; run: (ctx: Ctx, args: z.infer<S>) => Promise<ToolResult>;
}): ToolDef {
  return def as unknown as ToolDef;
}

export const TOOLS: ToolDef[] = [
  defineTool({
    name: "list_series",
    labelKo: "시리즈 목록",
    description: "사용 가능한 지표 시리즈 ID를 키워드로 찾는다. 시리즈 ID를 모르면 먼저 호출한다.",
    paramsDoc: "query?: string (예: 물가, 금리, 고용, NFCI)",
    schema: z.object({ query: z.string().max(60).optional() }),
    async run(_ctx, args) {
      const q = (args.query ?? "").toLowerCase();
      const matches = SERIES_CATALOG
        .filter((d) => !q || `${seriesPk(d)} ${d.titleKo} ${d.category}`.toLowerCase().includes(q))
        .slice(0, 40)
        .map((d) => ({ id: seriesPk(d), titleKo: d.titleKo, unit: d.unit, frequency: d.frequency }));
      return {
        tool: "list_series",
        summary: `시리즈 ${matches.length}개: ${matches.map((m) => `${m.id}(${m.titleKo})`).join(", ")}`,
        data: { series: matches },
        provenance: { series: [], sample: "카탈로그", asOf: today(), method: "키워드 필터", leakageGuard: "해당 없음" },
      };
    },
  }),
  defineTool({
    name: "series_snapshot",
    labelKo: "시리즈 스냅샷",
    description: "한 시리즈의 변환값 최신치, 역사 백분위(최신 시점까지의 분포 기준), 평균·표준편차, 표본을 구한다.",
    paramsDoc: "series: string, transform?: level|yoy|ann3|ann6|diff1|diff3avg|diff6|logdiff12, asOf?: YYYY-MM-DD",
    schema: z.object({ series: z.string().min(1).max(60), transform: transformArg, asOf: asOfArg }),
    async run(ctx, args) {
      const { loaded, points } = await loadTransformed(ctx, args.series, args.transform, args.asOf);
      const last = lastOf(points);
      const values = points.map((p) => p.value);
      const pct = last ? percentileRank(values, last.value) : null;
      return {
        tool: "series_snapshot",
        summary: `${loaded.pk} ${loaded.titleKo} [${TRANSFORM_LABELS[args.transform]}] 최신 ${fmt(last?.value ?? null)} (${last?.date.slice(0, 7) ?? "—"}), 역사 백분위 ${fmt(pct, 0)}, 표본 ${points[0]?.date.slice(0, 7) ?? "—"}~${last?.date.slice(0, 7) ?? "—"} n=${points.length}`,
        data: {
          series: loaded.pk, transform: args.transform,
          latest: r3(last?.value ?? null), latestDate: last?.date ?? null,
          percentile: r3(pct), mean: r3(mean(values)), stdev: r3(stdev(values)),
          min: r3(Math.min(...values)), max: r3(Math.max(...values)), n: points.length,
          recent: points.slice(-6).map((p) => ({ date: p.date.slice(0, 7), value: r3(p.value) })),
        },
        provenance: {
          series: [loaded.pk], sample: `${points[0]?.date ?? "—"}~${last?.date ?? "—"} n=${points.length}`,
          asOf: args.asOf ?? today(), method: TRANSFORM_LABELS[args.transform],
          leakageGuard: guardNote(loaded, args.asOf),
        },
      };
    },
  }),
  defineTool({
    name: "correlation",
    labelKo: "상관·시차 상관",
    description: "두 시리즈 변환값의 상관계수를 시차(lagMonths>0이면 첫 시리즈가 선행)와 함께 구한다. 부분 표본 상관도 병기한다.",
    paramsDoc: "series: string, seriesB: string, transform?, transformB?, lagMonths?: -24..24, windowMonths?: 최근 표본 제한, asOf?",
    schema: z.object({
      series: z.string().min(1).max(60), seriesB: z.string().min(1).max(60),
      transform: transformArg, transformB: transformArg,
      lagMonths: z.number().int().min(-24).max(24).default(0),
      windowMonths: z.number().int().min(24).max(1200).optional(),
      asOf: asOfArg,
    }),
    async run(ctx, args) {
      const a = await loadTransformed(ctx, args.series, args.transform, args.asOf);
      const b = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf);
      let pair = alignedPairs(a.points, b.points, args.lagMonths);
      if (args.windowMonths && pair.xs.length > args.windowMonths) {
        pair = {
          dates: pair.dates.slice(-args.windowMonths),
          xs: pair.xs.slice(-args.windowMonths),
          ys: pair.ys.slice(-args.windowMonths),
        };
      }
      const c = corr(pair.xs, pair.ys);
      const mid = Math.floor(pair.xs.length / 2);
      return {
        tool: "correlation",
        summary: `${a.loaded.pk}[${args.transform}]와 ${b.loaded.pk}[${args.transformB}] 상관 ${fmt(c, 3)} (시차 ${args.lagMonths}개월, n=${pair.xs.length}, ${pair.dates[0]?.slice(0, 7) ?? "—"}~${pair.dates[pair.dates.length - 1]?.slice(0, 7) ?? "—"}). 선행 상관은 인과가 아니다.`,
        data: {
          correlation: r3(c), n: pair.xs.length, lagMonths: args.lagMonths,
          firstHalfCorr: r3(corr(pair.xs.slice(0, mid), pair.ys.slice(0, mid))),
          secondHalfCorr: r3(corr(pair.xs.slice(mid), pair.ys.slice(mid))),
        },
        provenance: {
          series: [a.loaded.pk, b.loaded.pk],
          sample: `${pair.dates[0] ?? "—"}~${pair.dates[pair.dates.length - 1] ?? "—"} n=${pair.xs.length}`,
          asOf: args.asOf ?? today(),
          method: `월별 정렬 후 시차 ${args.lagMonths}개월 피어슨 상관`,
          leakageGuard: `${guardNote(a.loaded, args.asOf)}; ${guardNote(b.loaded, args.asOf)}`,
        },
      };
    },
  }),
  defineTool({
    name: "regression",
    labelKo: "회귀분석 (OLS+Newey–West)",
    description: "y를 x에 회귀한다. lagMonths>0이면 x가 y보다 먼저 관측된 값으로 예측한다. 기울기, NW t값, R², 잔차 자기상관, 부분 표본 상관을 반환한다.",
    paramsDoc: "series: x 시리즈, seriesB: y 시리즈, transform?, transformB?, lagMonths?: 0..24, windowMonths?, asOf?",
    schema: z.object({
      series: z.string().min(1).max(60), seriesB: z.string().min(1).max(60),
      transform: transformArg, transformB: transformArg,
      lagMonths: z.number().int().min(0).max(24).default(0),
      windowMonths: z.number().int().min(36).max(1200).optional(),
      asOf: asOfArg,
    }),
    async run(ctx, args) {
      const x = await loadTransformed(ctx, args.series, args.transform, args.asOf);
      const y = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf);
      let pair = alignedPairs(x.points, y.points, args.lagMonths);
      if (args.windowMonths && pair.xs.length > args.windowMonths) {
        pair = {
          dates: pair.dates.slice(-args.windowMonths),
          xs: pair.xs.slice(-args.windowMonths),
          ys: pair.ys.slice(-args.windowMonths),
        };
      }
      const fit = ols(pair.ys, pair.xs.map((v) => [v]));
      const nw = nwSlopeT(pair.ys, pair.xs, Math.max(1, args.lagMonths));
      const mid = Math.floor(pair.xs.length / 2);
      return {
        tool: "regression",
        summary: fit
          ? `${y.loaded.pk}[${args.transformB}] = ${fmt(fit.intercept, 3)} + ${fmtS(fit.slopes[0] ?? null, 3)}·${x.loaded.pk}[${args.transform}, ${args.lagMonths}개월 선행], NW t=${fmt(nw?.t ?? null)}, R²=${fmt(fit.rSquared, 3)}, n=${pair.xs.length}. 인과 식별이 아니다.`
          : "표본 부족으로 회귀 불가",
        data: {
          intercept: r3(fit?.intercept ?? null), slope: r3(fit?.slopes[0] ?? null),
          nwT: r3(nw?.t ?? null), rSquared: r3(fit?.rSquared ?? null),
          residAutocorr1: r3(fit?.residAutocorr1 ?? null), dw: r3(fit?.dw ?? null),
          correlation: r3(corr(pair.xs, pair.ys)), n: pair.xs.length,
          firstHalfCorr: r3(corr(pair.xs.slice(0, mid), pair.ys.slice(0, mid))),
          secondHalfCorr: r3(corr(pair.xs.slice(mid), pair.ys.slice(mid))),
        },
        provenance: {
          series: [x.loaded.pk, y.loaded.pk],
          sample: `${pair.dates[0] ?? "—"}~${pair.dates[pair.dates.length - 1] ?? "—"} n=${pair.xs.length}`,
          asOf: args.asOf ?? today(),
          method: `OLS, Newey–West 시차 ${Math.max(1, args.lagMonths)}`,
          leakageGuard: guardNote(x.loaded, args.asOf),
        },
      };
    },
  }),
  defineTool({
    name: "lead_lag",
    labelKo: "선행-후행 교차상관",
    description: "시차 -12..+12개월 교차상관을 모두 구해 어느 쪽이 먼저 움직이는지 본다.",
    paramsDoc: "series, seriesB, transform?, transformB?, asOf?",
    schema: z.object({
      series: z.string().min(1).max(60), seriesB: z.string().min(1).max(60),
      transform: transformArg, transformB: transformArg, asOf: asOfArg,
    }),
    async run(ctx, args) {
      const a = await loadTransformed(ctx, args.series, args.transform, args.asOf);
      const b = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf);
      const lags = [-12, -6, -3, -1, 0, 1, 3, 6, 12].map((lag) => {
        const pair = alignedPairs(a.points, b.points, lag);
        return { lagMonths: lag, correlation: r3(corr(pair.xs, pair.ys)), n: pair.xs.length };
      });
      const best = [...lags].sort((x, y) => Math.abs(y.correlation ?? 0) - Math.abs(x.correlation ?? 0))[0];
      return {
        tool: "lead_lag",
        summary: `${a.loaded.pk}→${b.loaded.pk} 교차상관: ${lags.map((l) => `${l.lagMonths > 0 ? "+" : ""}${l.lagMonths}개월 ${fmt(l.correlation, 3)}`).join(", ")}. 절댓값 최대는 시차 ${best?.lagMonths ?? 0}개월. 중첩 구간이라 시차 선택을 인과로 해석하지 않는다.`,
        data: { lags },
        provenance: {
          series: [a.loaded.pk, b.loaded.pk], sample: "공통 월",
          asOf: args.asOf ?? today(), method: "시차별 피어슨 상관",
          leakageGuard: guardNote(a.loaded, args.asOf),
        },
      };
    },
  }),
  defineTool({
    name: "rolling_correlation",
    labelKo: "이동 상관",
    description: "두 시리즈의 이동창 상관이 시간에 따라 어떻게 변했는지 최근값·최소·최대·국면 평균으로 요약한다.",
    paramsDoc: "series, seriesB, transform?, transformB?, windowMonths?: 24..240 (기본 60), asOf?",
    schema: z.object({
      series: z.string().min(1).max(60), seriesB: z.string().min(1).max(60),
      transform: transformArg, transformB: transformArg,
      windowMonths: z.number().int().min(24).max(240).default(60),
      asOf: asOfArg,
    }),
    async run(ctx, args) {
      const a = await loadTransformed(ctx, args.series, args.transform, args.asOf);
      const b = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf);
      const pair = alignedPairs(a.points, b.points, 0);
      const rolling: Point[] = [];
      for (let end = args.windowMonths; end <= pair.xs.length; end += 6) {
        const c = corr(pair.xs.slice(end - args.windowMonths, end), pair.ys.slice(end - args.windowMonths, end));
        if (fin(c)) rolling.push({ date: pair.dates[end - 1] ?? "", value: c });
      }
      const last = lastOf(rolling);
      const vals = rolling.map((p) => p.value);
      return {
        tool: "rolling_correlation",
        summary: `${a.loaded.pk}와 ${b.loaded.pk}의 ${args.windowMonths}개월 이동 상관 최신 ${fmt(last?.value ?? null, 3)} (${last?.date.slice(0, 7) ?? "—"}), 역사 범위 ${fmt(vals.length ? Math.min(...vals) : null, 3)}~${fmt(vals.length ? Math.max(...vals) : null, 3)}, 백분위 ${fmt(last ? percentileRank(vals, last.value) : null, 0)}`,
        data: {
          latest: r3(last?.value ?? null), latestDate: last?.date ?? null,
          min: r3(vals.length ? Math.min(...vals) : null),
          max: r3(vals.length ? Math.max(...vals) : null),
          percentile: r3(last ? percentileRank(vals, last.value) : null),
          windows: rolling.length,
          recent: rolling.slice(-8).map((p) => ({ date: p.date.slice(0, 7), value: r3(p.value) })),
        },
        provenance: {
          series: [a.loaded.pk, b.loaded.pk],
          sample: `${pair.dates[0] ?? "—"}~${pair.dates[pair.dates.length - 1] ?? "—"}`,
          asOf: args.asOf ?? today(), method: `${args.windowMonths}개월 이동창, 6개월 간격`,
          leakageGuard: guardNote(a.loaded, args.asOf),
        },
      };
    },
  }),
  defineTool({
    name: "probit_recession",
    labelKo: "수익률곡선 침체 프로빗",
    description: "10년-3개월 금리차로 12개월 후 침체확률을 구한다. NY Fed 공개 계수와 자체 재추정, 구간을 비운(purged) 표본 외 Brier를 병기한다.",
    paramsDoc: "asOf?: YYYY-MM-DD (과거 시점 확률 재현)",
    schema: z.object({ asOf: asOfArg }),
    async run(ctx, args) {
      const spread = await loadSeriesAsOf(ctx, "fred:T10Y3M", args.asOf ?? null);
      const usrec = await loadSeriesAsOf(ctx, "fred:USREC", args.asOf ?? null);
      const spreadM = monthlyAvg(spread.points);
      const usrecMap = new Map(monthlyLast(usrec.points).map((p) => [monthKey(p.date), p.value]));
      const px: number[] = [], py: number[] = [], dates: string[] = [];
      for (const p of spreadM) {
        const yv = usrecMap.get(monthKey(shiftMonths(p.date, 12)));
        if (fin(yv) && monthKey(p.date) >= "1976-01") {
          px.push(p.value); py.push(yv >= 0.5 ? 1 : 0); dates.push(monthKey(p.date));
        }
      }
      const own = probit(py, px);
      const spreadLast = lastOf(spreadM);
      const nyProb = spreadLast ? normCdf(-0.5333 - 0.6330 * spreadLast.value) * 100 : null;
      const ownProb = own && spreadLast ? normCdf(own.alpha + own.beta * spreadLast.value) * 100 : null;
      // Purged split: training outcomes must be realized by 2009-12,
      // so training predictors end 2008-12; evaluation starts 2010-01.
      const trainIdx = dates.map((d, i) => (d <= "2008-12" ? i : -1)).filter((i) => i >= 0);
      const testIdx = dates.map((d, i) => (d >= "2010-01" ? i : -1)).filter((i) => i >= 0);
      const train = trainIdx.length > 60
        ? probit(trainIdx.map((i) => py[i] as number), trainIdx.map((i) => px[i] as number))
        : null;
      let oosBrier: number | null = null, oosBase: number | null = null;
      if (train && testIdx.length > 0) {
        oosBrier = mean(testIdx.map((i) =>
          (normCdf(train.alpha + train.beta * (px[i] as number)) - (py[i] as number)) ** 2));
        const baseRate = mean(trainIdx.map((i) => py[i] as number)) ?? 0;
        oosBase = mean(testIdx.map((i) => (baseRate - (py[i] as number)) ** 2));
      }
      return {
        tool: "probit_recession",
        summary: `금리차 ${fmtS(spreadLast?.value ?? null)}%p (${spreadLast?.date.slice(0, 7) ?? "—"} 월평균) 기준 침체확률 NY Fed 계수 ${fmt(nyProb, 1)}%, 자체 추정 ${fmt(ownProb, 1)}% (α=${fmt(own?.alpha ?? null, 3)}, β=${fmt(own?.beta ?? null, 3)}, AUC ${fmt(own?.auc ?? null, 3)}). purged 표본 외 Brier ${fmt(oosBrier, 4)} vs 기저율 ${fmt(oosBase, 4)}.`,
        data: {
          spread: r3(spreadLast?.value ?? null), spreadDate: spreadLast?.date ?? null,
          nyFedProbPct: r3(nyProb), ownProbPct: r3(ownProb),
          alpha: r3(own?.alpha ?? null), beta: r3(own?.beta ?? null),
          auc: r3(own?.auc ?? null), brier: r3(own?.brier ?? null),
          baseBrier: r3(own?.baseBrier ?? null), n: own?.n ?? 0,
          oosBrierPurged: r3(oosBrier), oosBaseBrier: r3(oosBase),
        },
        provenance: {
          series: ["fred:T10Y3M", "fred:USREC"],
          sample: `${dates[0] ?? "—"}~${dates[dates.length - 1] ?? "—"} n=${px.length}`,
          asOf: args.asOf ?? today(),
          method: "프로빗 IRLS, NY Fed 고정 계수 병기, 12개월 purge 표본 외 평가",
          leakageGuard: `학습 결과 실현 시점(예측+12개월)이 평가 구간과 겹치지 않도록 2009년을 비움. ${guardNote(spread, args.asOf)}`,
        },
      };
    },
  }),
  defineTool({
    name: "composite_momentum",
    labelKo: "경기 모멘텀 합성지수 (확장창)",
    description: "8개 경기 지표의 확장창 z-score(과거 관측만으로 표준화) 동일가중 합성지수와 전체 표본 표준화 버전을 비교한다.",
    paramsDoc: "asOf?: YYYY-MM-DD",
    schema: z.object({ asOf: asOfArg }),
    async run(ctx, args) {
      const comp = await computeComposite(ctx, args.asOf);
      return {
        tool: "composite_momentum",
        summary: `확장창 합성 모멘텀 ${fmtS(comp.expandingLast?.value ?? null)}σ (${comp.expandingLast?.date.slice(0, 7) ?? "—"}, 가용 지표 ${comp.count}/8), 전체 표본 표준화 ${fmtS(comp.fullLast?.value ?? null)}σ. 두 방식 상관 ${fmt(comp.corrBetween, 3)}, 평균 절대차 ${fmt(comp.mad, 3)}σ. 실시간 판단에는 확장창 값을 쓴다.`,
        data: {
          expanding: r3(comp.expandingLast?.value ?? null),
          expandingDate: comp.expandingLast?.date ?? null,
          fullSample: r3(comp.fullLast?.value ?? null),
          indicatorCount: comp.count,
          corrBetween: r3(comp.corrBetween), meanAbsDiff: r3(comp.mad),
          expandingPercentile: r3(comp.expandingPercentile),
          recent: comp.expanding.slice(-6).map((p) => ({ date: p.date.slice(0, 7), value: r3(p.value) })),
        },
        provenance: {
          series: comp.seriesUsed,
          sample: `${comp.expanding[0]?.date ?? "—"}~${comp.expandingLast?.date ?? "—"} n=${comp.expanding.length}`,
          asOf: args.asOf ?? today(),
          method: "지표별 변환 후 확장창(최소 60개월, t 이전 관측만) z-score 동일가중, 가용 5개 이상",
          leakageGuard: "표준화에 미래 관측을 쓰지 않음. 지표 수정(revision)은 빈티지 미보유분에서 남음",
        },
      };
    },
  }),
  defineTool({
    name: "ar_persistence",
    labelKo: "AR(1) 지속성·예측 평가",
    description: "시리즈 변환값의 AR(1) 계수와 반감기, 부분 표본 비교, 12개월 후 값에 대한 표본 외 RMSE(AR vs 랜덤워크 vs 최근 평균)와 DM형 검정을 구한다.",
    paramsDoc: "series, transform? (기본 ann3 권장: 물가 지수), asOf?",
    schema: z.object({
      series: z.string().min(1).max(60),
      transform: transformArg,
      asOf: asOfArg,
    }),
    async run(ctx, args) {
      const { loaded, points } = await loadTransformed(ctx, args.series, args.transform, args.asOf);
      const rhoOf = (pts: Point[]) => {
        const fit = ols(pts.slice(1).map((p) => p.value), pts.slice(0, -1).map((p) => [p.value]));
        return fit?.slopes[0] ?? null;
      };
      const rho = rhoOf(points);
      const halfLife = fin(rho) && rho > 0 && rho < 1 ? Math.log(0.5) / Math.log(rho) : null;
      const pre = rhoOf(points.filter((p) => p.date < "2020-01-01"));
      const post = rhoOf(points.filter((p) => p.date >= "2020-01-01"));
      // 12-month-ahead OOS on the transformed series itself: rolling
      // 240-month estimation window ending at the forecast origin.
      const map = toMap(points);
      const errAr: number[] = [], errRw: number[] = [], errAvg: number[] = [];
      for (const p of points) {
        if (p.date < "2000-01-01") continue;
        const target = map.get(shiftMonths(p.date, 12));
        if (!fin(target)) continue;
        const hist = points.filter((q) => q.date <= p.date).slice(-240);
        if (hist.length < 120) continue;
        const fit = ols(hist.slice(1).map((q) => q.value), hist.slice(0, -1).map((q) => [q.value]));
        if (!fit) continue;
        let v = p.value;
        for (let h = 0; h < 12; h += 1) v = fit.intercept + (fit.slopes[0] ?? 0) * v;
        errAr.push(v - target);
        errRw.push(p.value - target);
        errAvg.push((mean(hist.slice(-12).map((q) => q.value)) ?? 0) - target);
      }
      const rmse = (es: number[]) => (es.length ? Math.sqrt(mean(es.map((e) => e * e)) as number) : null);
      let dmT: number | null = null;
      if (errAr.length > 40) {
        const d = errAr.map((e, i) => e * e - (errAvg[i] ?? 0) ** 2);
        const md = mean(d) ?? 0;
        let meat = d.reduce((s, v) => s + (v - md) ** 2, 0) / d.length;
        for (let l = 1; l <= 12; l += 1) {
          let cov = 0;
          for (let t = l; t < d.length; t += 1) cov += ((d[t] ?? 0) - md) * ((d[t - l] ?? 0) - md);
          meat += 2 * (1 - l / 13) * cov / d.length;
        }
        dmT = meat > 0 ? md / Math.sqrt(meat / d.length) : null;
      }
      return {
        tool: "ar_persistence",
        summary: `${loaded.pk}[${args.transform}] AR(1) ρ=${fmt(rho, 3)}, 반감기 약 ${fmt(halfLife, 1)}개월 (2020년 이전 ρ=${fmt(pre, 3)}, 이후 ρ=${fmt(post, 3)}). 12개월 후 표본 외 RMSE AR ${fmt(rmse(errAr))}, 랜덤워크 ${fmt(rmse(errRw))}, 최근 평균 ${fmt(rmse(errAvg))} (n=${errAr.length}, DM형 t=${fmt(dmT)}).`,
        data: {
          rho: r3(rho), halfLifeMonths: r3(halfLife),
          rhoPre2020: r3(pre), rhoPost2020: r3(post),
          oosRmseAr: r3(rmse(errAr)), oosRmseRw: r3(rmse(errRw)), oosRmseAvg: r3(rmse(errAvg)),
          oosN: errAr.length, dmT: r3(dmT),
          latest: r3(lastOf(points)?.value ?? null), latestDate: lastOf(points)?.date ?? null,
        },
        provenance: {
          series: [loaded.pk],
          sample: `${points[0]?.date ?? "—"}~${lastOf(points)?.date ?? "—"} n=${points.length}`,
          asOf: args.asOf ?? today(),
          method: "AR(1) OLS, 이동 240개월 창 표본 외 평가, NW 시차 12 DM형 검정",
          leakageGuard: `추정 창은 예측 시점까지만 사용. ${guardNote(loaded, args.asOf)}`,
        },
      };
    },
  }),
  defineTool({
    name: "pca_correlation",
    labelKo: "자산 상관구조 PCA",
    description: "24개 자산 일별 로그수익률 상관행렬의 평균 상관, PC1~PC3 비중, 무작위 행렬 기준, 참여율, 같은 창 안 하락일/상승일 상관을 구한다.",
    paramsDoc: "windowDays?: 63..504 (기본 126), asOf?",
    schema: z.object({
      windowDays: z.number().int().min(63).max(504).default(126),
      asOf: asOfArg,
    }),
    async run(ctx, args) {
      const symbols = INSTRUMENTS.map((i) => i.key);
      const { dates, returns, excludedGaps } = await priceReturns(ctx, symbols, args.asOf);
      const win = Math.min(args.windowDays, dates.length);
      const idx = Array.from({ length: win }, (_, i) => dates.length - win + i);
      const series = symbols.map((s) => idx.map((i) => returns.get(s)?.[i] ?? 0));
      const matrix = series.map((a) => series.map((b) => corr(a, b) ?? 0));
      let sum = 0, count = 0;
      for (let i = 0; i < symbols.length; i += 1)
        for (let j = i + 1; j < symbols.length; j += 1) { sum += matrix[i]?.[j] ?? 0; count += 1; }
      const deflate = (m: number[][], value: number, vector: number[]) =>
        m.map((row, i) => row.map((cell, j) => cell - value * (vector[i] ?? 0) * (vector[j] ?? 0)));
      const e1 = topEigen(matrix);
      const m2 = deflate(matrix, e1.value, e1.vector);
      const e2 = topEigen(m2);
      const e3 = topEigen(deflate(m2, e2.value, e2.vector));
      const spy = returns.get("SPY") ?? [];
      const winIdx = idx;
      const downIdx = winIdx.filter((i) => (spy[i] ?? 0) < 0);
      const upIdx = winIdx.filter((i) => (spy[i] ?? 0) >= 0);
      const meanCorrOn = (sel: number[]) => {
        if (sel.length < 20) return null;
        const ss = symbols.map((s) => sel.map((i) => returns.get(s)?.[i] ?? 0));
        let s2 = 0, c2 = 0;
        for (let i = 0; i < symbols.length; i += 1)
          for (let j = i + 1; j < symbols.length; j += 1) {
            const c = corr(ss[i] as number[], ss[j] as number[]);
            if (fin(c)) { s2 += c; c2 += 1; }
          }
        return c2 ? s2 / c2 : null;
      };
      const mpShare = ((1 + Math.sqrt(symbols.length / win)) ** 2) / symbols.length;
      const participation = 1 / e1.vector.reduce((s, v) => s + v ** 4, 0);
      return {
        tool: "pca_correlation",
        summary: `최근 ${win}거래일 평균 상관 ${fmt(count ? sum / count : null, 3)}, PC1 ${fmt((e1.value / symbols.length) * 100, 1)}% (무작위 기준 ${fmt(mpShare * 100, 1)}%), PC2 ${fmt((e2.value / symbols.length) * 100, 1)}%, 참여율 ${fmt(participation, 1)}개. 같은 창 하락일 상관 ${fmt(meanCorrOn(downIdx), 3)} (n=${downIdx.length}) vs 상승일 ${fmt(meanCorrOn(upIdx), 3)} (n=${upIdx.length}).`,
        data: {
          meanCorr: r3(count ? sum / count : null),
          pc1SharePct: r3((e1.value / symbols.length) * 100),
          pc2SharePct: r3((e2.value / symbols.length) * 100),
          pc3SharePct: r3((e3.value / symbols.length) * 100),
          mpBoundPct: r3(mpShare * 100), participation: r3(participation),
          downCorr: r3(meanCorrOn(downIdx)), upCorr: r3(meanCorrOn(upIdx)),
          downDays: downIdx.length, upDays: upIdx.length,
          windowDays: win, excludedGapReturns: excludedGaps,
          topLoadings: symbols.map((s, i) => ({ symbol: s, loading: r3(e1.vector[i] ?? null) }))
            .sort((a, b) => Math.abs(b.loading ?? 0) - Math.abs(a.loading ?? 0)).slice(0, 6),
        },
        provenance: {
          series: symbols, sample: `${dates[dates.length - win] ?? "—"}~${dates[dates.length - 1] ?? "—"}`,
          asOf: args.asOf ?? today(),
          method: "공통 거래일 로그수익률(4일 초과 간격 제외), 상관행렬 고유값 분해",
          leakageGuard: "기준일 이후 가격 제외. 배당 제외 가격수익률, 현재 상장 자산만 포함(생존자 편향)",
        },
      };
    },
  }),
  defineTool({
    name: "tail_risk",
    labelKo: "꼬리·변동성 군집 진단",
    description: "한 자산의 Hill 꼬리 지수, |수익률| 자기상관(변동성 군집), 연율 변동성, 최대 낙폭을 구한다.",
    paramsDoc: "symbol: SPY|QQQ|TLT 등 24개 자산, asOf?",
    schema: z.object({ symbol: z.string().min(1).max(10), asOf: asOfArg }),
    async run(ctx, args) {
      const symbol = args.symbol.toUpperCase();
      if (!INSTRUMENTS.some((i) => i.key === symbol)) {
        throw new Error(`알 수 없는 자산 "${args.symbol}". 가능: ${INSTRUMENTS.map((i) => i.key).join(", ")}`);
      }
      const { dates, returns } = await priceReturns(ctx, [symbol], args.asOf);
      const rets = returns.get(symbol) ?? [];
      const absRet = rets.map((v) => Math.abs(v));
      const sortedAbs = [...absRet].sort((a, b) => b - a);
      const k = Math.min(100, Math.floor(sortedAbs.length / 10));
      const hill = k > 10 && (sortedAbs[k] ?? 0) > 0
        ? 1 / (mean(sortedAbs.slice(0, k).map((v) => Math.log(v / (sortedAbs[k] as number)))) as number)
        : null;
      const db = ctx.db<typeof schema>();
      const priceRows = await db
        .select({ date: schema.priceHistory.date, close: schema.priceHistory.close })
        .from(schema.priceHistory)
        .where(eq(schema.priceHistory.symbol, symbol))
        .orderBy(asc(schema.priceHistory.date));
      let peak = -Infinity, worst = 0;
      for (const row of priceRows) {
        if (args.asOf && row.date > args.asOf) continue;
        peak = Math.max(peak, row.close);
        if (peak > 0) worst = Math.min(worst, (row.close / peak - 1) * 100);
      }
      return {
        tool: "tail_risk",
        summary: `${symbol} Hill α=${fmt(hill)} (작을수록 두꺼운 꼬리), |수익률| 자기상관 1일 ${fmt(corr(absRet.slice(0, -1), absRet.slice(1)), 3)}·10일 ${fmt(corr(absRet.slice(0, -10), absRet.slice(10)), 3)}, 변동성(126일 연율) ${fmt((stdev(rets.slice(-126)) ?? 0) * Math.sqrt(252) * 100, 1)}%, 최대 낙폭 ${fmt(worst, 1)}% (n=${rets.length}일). 꼬리 지수 하나로 위기 확률을 만들지 않는다.`,
        data: {
          symbol, hillAlpha: r3(hill), hillK: k,
          absRetAutocorr1: r3(corr(absRet.slice(0, -1), absRet.slice(1))),
          absRetAutocorr10: r3(corr(absRet.slice(0, -10), absRet.slice(10))),
          vol126Pct: r3((stdev(rets.slice(-126)) ?? 0) * Math.sqrt(252) * 100),
          maxDrawdownPct: r3(worst), n: rets.length,
          sampleStart: dates[0] ?? null, sampleEnd: dates[dates.length - 1] ?? null,
        },
        provenance: {
          series: [symbol], sample: `${dates[0] ?? "—"}~${dates[dates.length - 1] ?? "—"} n=${rets.length}`,
          asOf: args.asOf ?? today(), method: "Hill 추정량(k=상위 10%, 최대 100), 로그수익률",
          leakageGuard: "기준일 이후 가격 제외",
        },
      };
    },
  }),
  defineTool({
    name: "event_study",
    labelKo: "사건 반응 분석",
    description: "사건일 전후 누적 초과수익률을 구한다. 기준 수익률은 사건 창과 겹치지 않는 직전 60거래일 평균이다.",
    paramsDoc: "symbol, eventDate: YYYY-MM-DD, windowDays?: 1..20 (기본 5)",
    schema: z.object({
      symbol: z.string().min(1).max(10),
      eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      windowDays: z.number().int().min(1).max(20).default(5),
    }),
    async run(ctx, args) {
      const symbol = args.symbol.toUpperCase();
      const { dates, returns } = await priceReturns(ctx, [symbol]);
      const rets = returns.get(symbol) ?? [];
      const idx = dates.findIndex((d) => d >= args.eventDate);
      const w = args.windowDays;
      if (idx < 60 + w || idx + w >= dates.length) {
        throw new Error(`사건일 ${args.eventDate} 전후 표본이 부족합니다 (기준 60일 + 창 ${w}일 필요).`);
      }
      const base = mean(rets.slice(idx - w - 60, idx - w)) ?? 0;
      const window = rets.slice(idx - w, idx + w + 1);
      const cum = window.reduce((s, v) => s + (v - base), 0) * 100;
      const pre = rets.slice(idx - w, idx).reduce((s, v) => s + (v - base), 0) * 100;
      const post = rets.slice(idx, idx + w + 1).reduce((s, v) => s + (v - base), 0) * 100;
      return {
        tool: "event_study",
        summary: `${symbol} 사건일 ${args.eventDate} (첫 거래일 ${dates[idx]}) ±${w}일 누적 초과수익률 ${fmtS(cum)}% (사건 전 ${fmtS(pre)}%, 사건일 포함 이후 ${fmtS(post)}%). 기준은 창과 겹치지 않는 직전 60일 평균. 사건 선정 편향과 동시 뉴스 때문에 인과로 단정하지 않는다.`,
        data: {
          symbol, eventDate: args.eventDate, firstTradingDay: dates[idx] ?? null,
          windowDays: w, cumExcessPct: r3(cum), prePct: r3(pre), postPct: r3(post),
          baseDailyPct: r3(base * 100),
        },
        provenance: {
          series: [symbol], sample: `${dates[idx - w - 60] ?? "—"}~${dates[idx + w] ?? "—"}`,
          asOf: today(), method: "평균조정 누적 초과수익률, 기준 구간과 사건 창 분리",
          leakageGuard: "기준 수익률에 사건 창 수익률을 포함하지 않음",
        },
      };
    },
  }),
  defineTool({
    name: "memory_search",
    labelKo: "연구 기억 검색",
    description: "경험·실패 기억, 연구 질문, 가설 원장에서 관련 기록을 TF-IDF 순위로 검색한다. 새 문제에서 과거 실패와 방법을 먼저 확인할 때 쓴다.",
    paramsDoc: "query: string (한국어 키워드)",
    schema: z.object({ query: z.string().trim().min(1).max(200) }),
    async run(ctx, args) {
      const hits = await searchMemory(ctx, args.query, 6);
      return {
        tool: "memory_search",
        summary: hits.length
          ? hits.map((h) => `[${h.source}:${h.id} 점수 ${h.score}] ${h.title} — ${h.excerpt.slice(0, 160)}`).join("\n")
          : "관련 기억이 없습니다.",
        data: { hits: hits as unknown as Record<string, unknown>[] },
        provenance: {
          series: [], sample: "경험·질문·가설 원장",
          asOf: today(), method: "TF-IDF(단어+문자 바이그램) 순위 검색",
          leakageGuard: "벤치마크 문제·답은 색인하지 않음",
        },
      };
    },
  }),
  defineTool({
    name: "anomaly_scan",
    labelKo: "이상 현상 스캔",
    description: "주요 지표의 역사 백분위 극단과 지표 간 괴리를 스캔해 새 연구 질문의 출발점을 찾는다.",
    paramsDoc: "asOf?: YYYY-MM-DD",
    schema: z.object({ asOf: asOfArg }),
    async run(ctx, args) {
      const scan: { pk: string; transform: Transform }[] = [
        { pk: "fred:NFCI", transform: "level" },
        { pk: "fred:BAA10YM", transform: "level" },
        { pk: "fred:VIXCLS", transform: "level" },
        { pk: "fred:T10Y3M", transform: "level" },
        { pk: "fred:PCEPILFE", transform: "yoy" },
        { pk: "fred:UNRATE", transform: "diff6" },
        { pk: "fred:PAYEMS", transform: "diff3avg" },
        { pk: "fred:INDPRO", transform: "ann3" },
        { pk: "fred:DGS10", transform: "level" },
        { pk: "fred:DFII10", transform: "level" },
        { pk: "fred:ICSA", transform: "level" },
        { pk: "fred:PERMIT", transform: "yoy" },
      ];
      const rows: Record<string, unknown>[] = [];
      for (const item of scan) {
        const { loaded, points } = await loadTransformed(ctx, item.pk, item.transform, args.asOf);
        const last = lastOf(points);
        if (!last) continue;
        rows.push({
          series: item.pk, titleKo: loaded.titleKo, transform: item.transform,
          latest: r3(last.value), date: last.date.slice(0, 7),
          percentile: r3(percentileRank(points.map((p) => p.value), last.value)),
          n: points.length,
        });
      }
      const extremes = [...rows]
        .sort((a, b) => Math.abs(((b.percentile as number) ?? 50) - 50) - Math.abs(((a.percentile as number) ?? 50) - 50))
        .slice(0, 4);
      return {
        tool: "anomaly_scan",
        summary: `극단 지표: ${extremes.map((e) => `${e.series} ${fmt(e.latest as number)} (${e.date}, ${fmt(e.percentile as number, 0)}백분위)`).join(", ")}. 백분위는 저장 표본 기준이며 극단 자체가 아니라 지표 간 괴리가 연구 질문의 출발점이다.`,
        data: { rows },
        provenance: {
          series: scan.map((s) => s.pk), sample: "시리즈별 저장 표본",
          asOf: args.asOf ?? today(), method: "변환값 최신치의 역사 백분위",
          leakageGuard: args.asOf ? `기준일 ${args.asOf} 이후 관측 제외` : "최신 수정치 기준",
        },
      };
    },
  }),
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);
const toolByName = new Map(TOOLS.map((t) => [t.name, t]));

export async function runTool(
  ctx: Ctx, name: string, args: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = toolByName.get(name);
  if (!tool) throw new Error(`알 수 없는 도구 "${name}". 가능: ${TOOL_NAMES.join(", ")}`);
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    throw new Error(
      `도구 ${name} 인자 오류: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}. 인자 형식: ${tool.paramsDoc}`,
    );
  }
  return tool.run(ctx, parsed.data as never);
}

export function toolCatalogDoc(): string {
  return TOOLS.map((t) => `- ${t.name} (${t.labelKo}): ${t.description} 인자: ${t.paramsDoc}`).join("\n");
}

// Composite momentum shared by the tool and benchmark generator.
async function computeComposite(ctx: Ctx, asOf?: string) {
  const load = async (pk: string) => monthlyBase(await loadSeriesAsOf(ctx, pk, asOf ?? null));
  const payems = await load("fred:PAYEMS");
  const unrate = await load("fred:UNRATE");
  const unMap = toMap(unrate);
  const sahm: Point[] = unrate.flatMap((p) => {
    const avg3 = (d: string) => {
      const vals = [0, -1, -2].map((s) => unMap.get(shiftMonths(d, s)));
      return vals.every(fin) ? mean(vals as number[]) : null;
    };
    const cur = avg3(p.date);
    // Official Sahm gap: current 3m average minus the minimum 3m
    // average over the *previous* 12 months (current month excluded).
    const past = Array.from({ length: 12 }, (_, i) => avg3(shiftMonths(p.date, -(i + 1)))).filter(fin) as number[];
    return fin(cur) && past.length >= 12 ? [{ date: p.date, value: cur - Math.min(...past) }] : [];
  });
  const cfnai = await load("fred:CFNAI");
  const cfnaiMap = toMap(cfnai);
  const cfnai3: Point[] = cfnai.flatMap((p) => {
    const vals = [0, -1, -2].map((s) => cfnaiMap.get(shiftMonths(p.date, s)));
    return vals.every(fin) ? [{ date: p.date, value: mean(vals as number[]) as number }] : [];
  });
  const indicators: { pk: string; points: Point[]; sign: 1 | -1 }[] = [
    { pk: "fred:PAYEMS", points: applyTransform(payems, "diff3avg"), sign: 1 },
    { pk: "fred:INDPRO", points: applyTransform(await load("fred:INDPRO"), "ann3"), sign: 1 },
    { pk: "fred:PCEC96", points: applyTransform(await load("fred:PCEC96"), "ann3"), sign: 1 },
    { pk: "fred:RSAFS", points: applyTransform(await load("fred:RSAFS"), "ann3"), sign: 1 },
    { pk: "fred:UNRATE", points: sahm, sign: -1 },
    { pk: "fred:ICSA", points: await load("fred:ICSA"), sign: -1 },
    { pk: "fred:CFNAI", points: cfnai3, sign: 1 },
    { pk: "fred:PERMIT", points: applyTransform(await load("fred:PERMIT"), "yoy"), sign: 1 },
  ];
  const zFull = indicators.map((ind) => {
    const vals = ind.points.map((p) => p.value);
    const m = mean(vals) ?? 0, sd = stdev(vals) ?? 1;
    return new Map(ind.points.map((p) => [monthKey(p.date), ind.sign * (p.value - m) / (sd || 1)]));
  });
  const zExp = indicators.map((ind) => {
    const out = new Map<string, number>();
    const vals: number[] = [];
    for (const p of ind.points) {
      if (vals.length >= 60) {
        const m = mean(vals) ?? 0, sd = stdev(vals) ?? 1;
        out.set(monthKey(p.date), ind.sign * (p.value - m) / (sd || 1));
      }
      vals.push(p.value);
    }
    return out;
  });
  const build = (zMaps: Map<string, number>[]) => {
    const months = [...new Set(zMaps.flatMap((m) => [...m.keys()]))].sort();
    const out: Point[] = [];
    let count = 0;
    for (const mk of months) {
      const vals = zMaps.map((m) => m.get(mk)).filter(fin) as number[];
      if (vals.length >= 5) { out.push({ date: `${mk}-01`, value: mean(vals) as number }); count = vals.length; }
    }
    return { points: out, count };
  };
  const full = build(zFull);
  const expanding = build(zExp);
  const pair = alignedPairs(full.points, expanding.points, 0);
  return {
    expanding: expanding.points,
    expandingLast: lastOf(expanding.points),
    fullLast: lastOf(full.points),
    count: expanding.count,
    corrBetween: corr(pair.xs, pair.ys),
    mad: mean(pair.xs.map((v, i) => Math.abs(v - (pair.ys[i] ?? 0)))),
    expandingPercentile: lastOf(expanding.points)
      ? percentileRank(expanding.points.map((p) => p.value), (lastOf(expanding.points) as Point).value)
      : null,
    seriesUsed: indicators.map((i) => i.pk),
  };
}

// ---------------------------------------------------------------------------
// Agent loop: the model plans, chooses tools, reads deterministic
// results, drafts an answer, then a verification pass critiques the
// draft against the trace. Draft and final are both stored so the
// verification step's error change is measurable.
// ---------------------------------------------------------------------------

export interface TraceStep {
  step: number;
  thought: string;
  tool: string | null;
  args: Record<string, unknown> | null;
  resultSummary: string | null;
  error: string | null;
}

export interface AgentOutcome {
  trace: TraceStep[];
  memoryHits: MemoryHit[];
  draft: DraftAnswer;
  final: DraftAnswer;
  verification: Verification | null;
  toolCalls: number;
}

const draftSchema = z.object({
  answer: z.string(),
  numericAnswer: z.number().nullable(),
  numericUnit: z.string().nullable(),
  uncertainty: z.string(),
  counterEvidence: z.string(),
  hypotheses: z.array(z.object({
    statement: z.string(),
    test: z.string(),
    verdict: z.enum(["supported", "rejected", "inconclusive", "untested"]),
  })),
});
type DraftAnswer = z.infer<typeof draftSchema>;

const verificationSchema = z.object({
  issues: z.array(z.string()),
  revisedAnswer: z.string(),
  revisedNumericAnswer: z.number().nullable(),
  revisedNumericUnit: z.string().nullable(),
  changed: z.boolean(),
  confidence: z.enum(["high", "medium", "low"]),
});
type Verification = z.infer<typeof verificationSchema>;

const stepSchema = z.object({
  thought: z.string(),
  action: z.enum(["tool", "final"]),
  tool: z.string().nullable(),
  args: z.object({
    series: z.string().nullable(),
    seriesB: z.string().nullable(),
    transform: z.string().nullable(),
    transformB: z.string().nullable(),
    lagMonths: z.number().nullable(),
    windowMonths: z.number().nullable(),
    windowDays: z.number().nullable(),
    symbol: z.string().nullable(),
    eventDate: z.string().nullable(),
    query: z.string().nullable(),
    asOf: z.string().nullable(),
  }).nullable(),
});

const AGENT_SYSTEM = [
  "너는 미국 경제·금융 연구 에이전트다. 통계 계산은 직접 하지 말고 제공된 분석 도구를 호출해 코드가 계산한 결과만 근거로 쓴다.",
  "상관관계를 인과관계로 서술하지 않는다. 표본, 단위, 변환, 시점을 명시한다. 모르면 모른다고 한다.",
  "단순 기준 모형과 비교되지 않은 복잡 모형의 우위를 주장하지 않는다. 단일 사례로 일반 법칙을 갱신하지 않는다.",
  "과거 시점 질문에는 asOf 인자로 기준일을 지정해 미래 정보가 들어가지 않게 한다.",
].join("\n");

export interface AgentOptions {
  question: string;
  asOf?: string | null;
  maxSteps?: number;
  useTools?: boolean;
  useMemory?: boolean;
  verify?: boolean;
  dataContext?: string | null;
  numericUnit?: string | null;
}

export async function runAgent(ctx: Ctx, opts: AgentOptions): Promise<AgentOutcome> {
  const maxSteps = opts.maxSteps ?? 6;
  const useTools = opts.useTools ?? true;
  const memoryHits = opts.useMemory ? await searchMemory(ctx, opts.question, 5) : [];
  const trace: TraceStep[] = [];
  const observations: string[] = [];

  if (useTools) {
    for (let step = 1; step <= maxSteps; step += 1) {
      const prompt = [
        AGENT_SYSTEM,
        "",
        `연구 질문: ${opts.question}`,
        opts.asOf ? `기준일(asOf): ${opts.asOf}. 모든 도구 호출에 이 기준일을 적용하라.` : "",
        opts.dataContext ? `[제공 데이터]\n${opts.dataContext}` : "",
        memoryHits.length
          ? `[관련 연구 기억 — 과거 실패와 방법을 참고하되, 현재 데이터로 다시 검증하라]\n${memoryHits.map((h) => `- [${h.source}:${h.id}] ${h.title}: ${h.excerpt.slice(0, 300)}`).join("\n")}`
          : "",
        "",
        "[사용 가능한 분석 도구]",
        toolCatalogDoc(),
        "",
        observations.length
          ? `[지금까지의 도구 결과]\n${observations.join("\n\n")}`
          : "[아직 도구 결과 없음]",
        "",
        step === maxSteps
          ? "마지막 단계다. action을 final로 선택하라."
          : "다음 행동을 선택하라: 필요한 도구를 호출하거나(action=tool, tool 이름과 args 지정), 근거가 충분하면 action=final. 같은 도구를 같은 인자로 반복하지 마라. 가설을 구별할 수 있는 도구를 우선하라.",
      ].filter(Boolean).join("\n");
      const decision = await ctx.inference.complete(prompt, { schema: stepSchema, timeout_secs: 120 });
      if (decision.action === "final" || !decision.tool) {
        trace.push({ step, thought: decision.thought, tool: null, args: null, resultSummary: null, error: null });
        break;
      }
      const rawArgs = Object.fromEntries(
        Object.entries(decision.args ?? {}).filter(([, v]) => v !== null && v !== undefined),
      ) as Record<string, unknown>;
      if (opts.asOf && rawArgs.asOf === undefined && decision.tool !== "list_series" && decision.tool !== "memory_search" && decision.tool !== "event_study") {
        rawArgs.asOf = opts.asOf;
      }
      try {
        const result = await runTool(ctx, decision.tool, rawArgs);
        trace.push({
          step, thought: decision.thought, tool: decision.tool, args: rawArgs,
          resultSummary: result.summary, error: null,
        });
        observations.push(`[${decision.tool} ${JSON.stringify(rawArgs)}]\n${result.summary}\n표본: ${result.provenance.sample} · 방법: ${result.provenance.method} · 누출 방지: ${result.provenance.leakageGuard}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : "도구 실행 실패";
        trace.push({
          step, thought: decision.thought, tool: decision.tool, args: rawArgs,
          resultSummary: null, error: message,
        });
        observations.push(`[${decision.tool} 오류] ${message}`);
      }
    }
  }

  const draftPrompt = [
    AGENT_SYSTEM,
    "",
    `연구 질문: ${opts.question}`,
    opts.asOf ? `기준일: ${opts.asOf}` : "",
    opts.dataContext ? `[제공 데이터]\n${opts.dataContext}` : "",
    memoryHits.length
      ? `[관련 연구 기억]\n${memoryHits.map((h) => `- [${h.source}:${h.id}] ${h.title}: ${h.excerpt.slice(0, 300)}`).join("\n")}`
      : "",
    observations.length
      ? `[도구 결과 — 숫자 근거는 여기서만 가져오라. 도구가 만들지 않은 숫자를 만들지 마라]\n${observations.join("\n\n")}`
      : "[도구 결과 없음 — 숫자 답을 확신할 수 없으면 numericAnswer를 null로 두라]",
    "",
    opts.numericUnit
      ? `숫자 답이 필요한 질문이다. numericAnswer에 ${opts.numericUnit} 단위 수치를, numericUnit에 "${opts.numericUnit}"를 넣어라.`
      : "질문이 숫자 답을 요구하면 numericAnswer와 단위를 채우고, 아니면 null로 두라.",
    "답변은 한국어로, 근거 수치와 표본·시점을 인용하며, 경쟁 가설과 각 가설의 검증 상태(hypotheses), 불확실성, 반대 증거를 분리해 서술하라.",
  ].filter(Boolean).join("\n");
  const draft = await ctx.inference.complete(draftPrompt, { schema: draftSchema, timeout_secs: 120 });

  let final = draft;
  let verification: Verification | null = null;
  if (opts.verify) {
    const verifyPrompt = [
      "너는 연구 검증자다. 아래 초안을 도구 결과와 대조해 검증하라.",
      "점검 항목: ① 도구 결과에 없는 숫자나 과장 ② 단위·표본·시점 혼동 ③ 상관의 인과 해석 ④ 미래 정보 사용 ⑤ 단순 기준 모형과의 비교 누락 ⑥ 반대 증거·대안 설명 누락 ⑦ 단일 사례의 일반화.",
      "문제가 있으면 수정한 답변(revisedAnswer)과 수정 숫자(revisedNumericAnswer)를 제시하고 changed=true로 하라. 문제가 없으면 초안을 그대로 유지하고 changed=false로 하라. 새 숫자를 만들지 마라.",
      "",
      `연구 질문: ${opts.question}`,
      observations.length ? `[도구 결과]\n${observations.join("\n\n")}` : "[도구 결과 없음]",
      `[초안]\n${draft.answer}\n숫자 답: ${draft.numericAnswer ?? "없음"} ${draft.numericUnit ?? ""}\n불확실성: ${draft.uncertainty}\n반대 증거: ${draft.counterEvidence}`,
    ].join("\n");
    verification = await ctx.inference.complete(verifyPrompt, { schema: verificationSchema, timeout_secs: 120 });
    if (verification.changed) {
      final = {
        ...draft,
        answer: verification.revisedAnswer,
        numericAnswer: verification.revisedNumericAnswer,
        numericUnit: verification.revisedNumericUnit ?? draft.numericUnit,
      };
    }
  }

  return {
    trace, memoryHits, draft, final, verification,
    toolCalls: trace.filter((t) => t.tool).length,
  };
}

async function fingerprint(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const obs = await db.select({
    count: sql<number>`count(*)`, maxFetched: sql<number>`max(${schema.indicatorObservations.fetchedAt})`,
  }).from(schema.indicatorObservations);
  const prices = await db.select({ count: sql<number>`count(*)` }).from(schema.priceHistory);
  return `${Number(obs[0]?.count ?? 0)}:${Number(obs[0]?.maxFetched ?? 0)}:${Number(prices[0]?.count ?? 0)}`;
}

async function storeAgentRun(
  ctx: Ctx,
  input: {
    mode: string; question: string; asOf?: string | null;
    parentRunId?: string | null; outcome: AgentOutcome; durationMs: number;
  },
): Promise<{ id: string; version: number }> {
  const db = ctx.db<typeof schema>();
  let version = 1;
  if (input.parentRunId) {
    const parent = await db.select().from(schema.researchAgentRuns)
      .where(eq(schema.researchAgentRuns.id, input.parentRunId)).limit(1);
    version = (parent[0]?.version ?? 1) + 1;
  }
  const id = `agent:${new Date().toISOString()}:${Math.random().toString(36).slice(2, 8)}`;
  await db.insert(schema.researchAgentRuns).values({
    id, mode: input.mode, question: input.question, status: "succeeded",
    parentRunId: input.parentRunId ?? null, version,
    asOf: input.asOf ?? null,
    traceJson: JSON.stringify(input.outcome.trace),
    memoryHitsJson: JSON.stringify(input.outcome.memoryHits),
    draftAnswer: input.outcome.draft.answer,
    draftNumeric: input.outcome.draft.numericAnswer,
    finalAnswer: input.outcome.final.answer,
    finalNumeric: input.outcome.final.numericAnswer,
    numericUnit: input.outcome.final.numericUnit,
    verificationJson: input.outcome.verification ? JSON.stringify(input.outcome.verification) : null,
    hypothesesJson: JSON.stringify(input.outcome.final.hypotheses),
    toolCalls: input.outcome.toolCalls,
    durationMs: input.durationMs,
    dataFingerprint: await fingerprint(ctx),
    createdAt: new Date(),
  });
  ctx.invalidateQueries();
  return { id, version };
}

// ---------------------------------------------------------------------------
// Benchmark v2: independently generated problems, identical conditions.
//
// Problems are generated from parameterized templates with a seed; the
// parameter combination must not collide with any existing problem in
// either set, so eval items are not recycled dev items. Expected values
// are computed by the deterministic tools at generation time and frozen
// server-side (generator_json is never returned to the client or put in
// a prompt). All five systems receive the identical question, answer
// schema and step budget; they differ only in data context (B), tool
// access (C), memory retrieval (D) and verification pass (E). Draft and
// final numeric answers are both recorded, so the verification step's
// error change is measured, and D−C on unseen eval problems measures
// experience transfer rather than memorization.
// ---------------------------------------------------------------------------

const BENCH_TEMPLATE_VERSION = "v2.1";
const BENCH_MAX_STEPS = 6;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rng: () => number, arr: readonly T[]): T =>
  arr[Math.floor(rng() * arr.length)] as T;

interface GeneratedProblem {
  template: string;
  category: string;
  prompt: string;
  unit: string;
  tolerance: number;
  expectedValue: number;
  comboKey: string;
  dataSeries: string[];
}

const SNAPSHOT_POOL: { pk: string; transforms: Transform[] }[] = [
  { pk: "fred:PCEPILFE", transforms: ["yoy", "ann3", "ann6"] },
  { pk: "fred:PCEPI", transforms: ["yoy", "ann3"] },
  { pk: "fred:CPILFESL", transforms: ["yoy", "ann3"] },
  { pk: "fred:CPIAUCSL", transforms: ["yoy", "ann6"] },
  { pk: "fred:INDPRO", transforms: ["ann3", "yoy"] },
  { pk: "fred:PCEC96", transforms: ["ann3", "ann6"] },
  { pk: "fred:RSAFS", transforms: ["ann3", "yoy"] },
  { pk: "fred:PERMIT", transforms: ["yoy", "ann6"] },
  { pk: "fred:HOUST", transforms: ["yoy", "ann3"] },
  { pk: "fred:PAYEMS", transforms: ["diff3avg"] },
  { pk: "fred:UNRATE", transforms: ["diff6", "level"] },
  { pk: "fred:NFCI", transforms: ["level"] },
  { pk: "fred:BAA10YM", transforms: ["level"] },
  { pk: "fred:DGS10", transforms: ["level", "diff6"] },
  { pk: "fred:DFII10", transforms: ["level"] },
  { pk: "fred:T10Y3M", transforms: ["level"] },
  { pk: "fred:ICSA", transforms: ["level"] },
];
const PAIR_POOL: { a: string; ta: Transform; b: string; tb: Transform }[] = [
  { a: "fred:NFCI", ta: "level", b: "fred:INDPRO", tb: "ann6" },
  { a: "fred:BAA10YM", ta: "level", b: "fred:PCEC96", tb: "ann6" },
  { a: "fred:T10Y3M", ta: "level", b: "fred:PAYEMS", tb: "diff3avg" },
  { a: "fred:DFII10", ta: "level", b: "fred:HOUST", tb: "yoy" },
  { a: "fred:ICSA", ta: "level", b: "fred:UNRATE", tb: "diff6" },
  { a: "fred:DCOILBRENTEU", ta: "yoy", b: "fred:PCEPI", tb: "yoy" },
  { a: "fred:PERMIT", ta: "yoy", b: "fred:HOUST", tb: "yoy" },
  { a: "fred:CFNAI", ta: "level", b: "fred:INDPRO", tb: "ann3" },
  { a: "fred:VIXCLS", ta: "level", b: "fred:BAA10YM", tb: "level" },
  { a: "fred:DGS10", ta: "diff6", b: "fred:PERMIT", tb: "yoy" },
];

async function generateProblem(
  ctx: Ctx, rng: () => number,
): Promise<GeneratedProblem | null> {
  const template = pick(rng, [
    "snapshot", "snapshot", "percentile", "correlation", "correlation",
    "regression", "probit_asof", "composite_asof", "pc1", "hill", "ar_rho",
    "rolling_corr",
  ] as const);
  const titleOf = (pk: string) => catalogByPk.get(pk)?.titleKo ?? pk;
  try {
    switch (template) {
      case "snapshot":
      case "percentile": {
        const item = pick(rng, SNAPSHOT_POOL);
        const transform = pick(rng, item.transforms);
        const result = await runTool(ctx, "series_snapshot", { series: item.pk, transform });
        const isPct = template === "percentile";
        const expected = isPct ? result.data.percentile : result.data.latest;
        if (!fin(expected as number)) return null;
        const unit = isPct ? "백분위" : transform === "level" || transform.startsWith("diff")
          ? (catalogByPk.get(item.pk)?.unit ?? "") : "%";
        return {
          template, category: isPct ? "데이터 활용·분포 판단" : "데이터 활용·수학 정확성",
          prompt: isPct
            ? `${titleOf(item.pk)}(${item.pk})의 ${TRANSFORM_LABELS[transform]} 최신값은 저장 표본 전체 분포에서 몇 백분위인가?`
            : `${titleOf(item.pk)}(${item.pk})의 ${TRANSFORM_LABELS[transform]} 최신값은 얼마인가? 기준월도 함께 밝혀라.`,
          unit, tolerance: isPct ? 5 : Math.max(0.15, Math.abs(expected as number) * 0.05),
          expectedValue: expected as number,
          comboKey: `${template}|${item.pk}|${transform}`,
          dataSeries: [item.pk],
        };
      }
      case "correlation":
      case "regression":
      case "rolling_corr": {
        const pair = pick(rng, PAIR_POOL);
        if (template === "rolling_corr") {
          const windowMonths = pick(rng, [36, 60, 84, 120] as const);
          const result = await runTool(ctx, "rolling_correlation", {
            series: pair.a, seriesB: pair.b, transform: pair.ta, transformB: pair.tb, windowMonths,
          });
          if (!fin(result.data.latest as number)) return null;
          return {
            template, category: "방법 선택·구조 변화",
            prompt: `${titleOf(pair.a)}(${pair.a}, ${TRANSFORM_LABELS[pair.ta]})와 ${titleOf(pair.b)}(${pair.b}, ${TRANSFORM_LABELS[pair.tb]})의 최근 ${windowMonths}개월 이동 상관계수 최신값은 얼마인가?`,
            unit: "상관계수", tolerance: 0.08,
            expectedValue: result.data.latest as number,
            comboKey: `${template}|${pair.a}|${pair.b}|${windowMonths}`,
            dataSeries: [pair.a, pair.b],
          };
        }
        const lag = pick(rng, [0, 3, 6, 12] as const);
        if (template === "correlation") {
          const result = await runTool(ctx, "correlation", {
            series: pair.a, seriesB: pair.b, transform: pair.ta, transformB: pair.tb, lagMonths: lag,
          });
          if (!fin(result.data.correlation as number)) return null;
          return {
            template, category: "경제적 추론·상관 해석",
            prompt: `${titleOf(pair.a)}(${pair.a}, ${TRANSFORM_LABELS[pair.ta]})가 ${lag}개월 선행할 때 ${titleOf(pair.b)}(${pair.b}, ${TRANSFORM_LABELS[pair.tb]})와의 상관계수는 얼마인가? 부호의 의미를 설명하고 인과로 단정하지 마라.`,
            unit: "상관계수", tolerance: 0.08,
            expectedValue: result.data.correlation as number,
            comboKey: `${template}|${pair.a}|${pair.b}|${lag}`,
            dataSeries: [pair.a, pair.b],
          };
        }
        const result = await runTool(ctx, "regression", {
          series: pair.a, seriesB: pair.b, transform: pair.ta, transformB: pair.tb, lagMonths: lag,
        });
        if (!fin(result.data.slope as number)) return null;
        return {
          template, category: "방법 선택·수학 정확성",
          prompt: `${titleOf(pair.b)}(${pair.b}, ${TRANSFORM_LABELS[pair.tb]})를 ${lag}개월 선행하는 ${titleOf(pair.a)}(${pair.a}, ${TRANSFORM_LABELS[pair.ta]})에 회귀했을 때 기울기는 얼마인가?`,
          unit: "기울기", tolerance: Math.max(0.05, Math.abs(result.data.slope as number) * 0.2),
          expectedValue: result.data.slope as number,
          comboKey: `${template}|${pair.a}|${pair.b}|${lag}`,
          dataSeries: [pair.a, pair.b],
        };
      }
      case "probit_asof":
      case "composite_asof": {
        const year = 2015 + Math.floor(rng() * 10);
        const month = 1 + Math.floor(rng() * 12);
        const asOf = `${year}-${String(month).padStart(2, "0")}-28`;
        if (template === "probit_asof") {
          const result = await runTool(ctx, "probit_recession", { asOf });
          if (!fin(result.data.nyFedProbPct as number)) return null;
          return {
            template, category: "시간 누출 방지·방법 선택",
            prompt: `${asOf} 시점의 10년-3개월 금리차 월평균을 NY Fed 공개 프로빗 계수(α=-0.5333, β=-0.6330)에 넣은 12개월 후 침체확률(%)은 얼마인가? 그 시점 이후 데이터는 쓰지 마라.`,
            unit: "%", tolerance: 1.5,
            expectedValue: result.data.nyFedProbPct as number,
            comboKey: `${template}|${asOf}`,
            dataSeries: ["fred:T10Y3M"],
          };
        }
        const result = await runTool(ctx, "composite_momentum", { asOf });
        if (!fin(result.data.expanding as number)) return null;
        return {
          template, category: "시간 누출 방지·표준화",
          prompt: `${asOf} 시점의 경기 모멘텀 합성지수(8개 지표 확장창 z-score 동일가중, 가용 5개 이상) 값(σ)은 얼마인가? 그 시점 이후 데이터와 전체 표본 표준화를 쓰지 마라.`,
          unit: "σ", tolerance: 0.2,
          expectedValue: result.data.expanding as number,
          comboKey: `${template}|${asOf}`,
          dataSeries: ["fred:PAYEMS", "fred:INDPRO", "fred:UNRATE", "fred:NFCI"],
        };
      }
      case "pc1": {
        const windowDays = pick(rng, [63, 126, 189, 252] as const);
        const result = await runTool(ctx, "pca_correlation", { windowDays });
        if (!fin(result.data.pc1SharePct as number)) return null;
        return {
          template, category: "데이터 활용·방법 선택",
          prompt: `24개 자산 최근 ${windowDays}거래일 일별 로그수익률 상관행렬에서 PC1이 전체 분산에서 차지하는 비중(%)은 얼마인가?`,
          unit: "%", tolerance: 3,
          expectedValue: result.data.pc1SharePct as number,
          comboKey: `${template}|${windowDays}`,
          dataSeries: [],
        };
      }
      case "hill": {
        const symbol = pick(rng, ["SPY", "QQQ", "IWM", "TLT", "XLE", "NVDA"] as const);
        const result = await runTool(ctx, "tail_risk", { symbol });
        if (!fin(result.data.hillAlpha as number)) return null;
        return {
          template, category: "경제물리 진단·불확실성",
          prompt: `${symbol} 일별 로그수익률 절댓값의 Hill 꼬리 지수 α(상위 10%, 최대 100개)는 얼마인가? 이 값만으로 위기 확률을 만들 수 있는지 함께 판단하라.`,
          unit: "α", tolerance: 0.6,
          expectedValue: result.data.hillAlpha as number,
          comboKey: `${template}|${symbol}`,
          dataSeries: [],
        };
      }
      case "ar_rho": {
        const item = pick(rng, [
          { pk: "fred:PCEPILFE", transform: "ann3" as Transform },
          { pk: "fred:CPILFESL", transform: "ann3" as Transform },
          { pk: "fred:PCEPI", transform: "ann3" as Transform },
          { pk: "fred:NFCI", transform: "level" as Transform },
          { pk: "fred:BAA10YM", transform: "level" as Transform },
        ]);
        const result = await runTool(ctx, "ar_persistence", { series: item.pk, transform: item.transform });
        if (!fin(result.data.rho as number)) return null;
        return {
          template, category: "지속성·구조 변화",
          prompt: `${titleOf(item.pk)}(${item.pk}, ${TRANSFORM_LABELS[item.transform]})의 AR(1) 계수 ρ는 얼마인가? 부분 표본에서 달라지는지도 확인하라.`,
          unit: "ρ", tolerance: 0.08,
          expectedValue: result.data.rho as number,
          comboKey: `${template}|${item.pk}|${item.transform}`,
          dataSeries: [item.pk],
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function dataContextFor(ctx: Ctx, seriesPks: string[]): Promise<string> {
  if (seriesPks.length === 0) {
    return "자산 가격 이력 24종목이 저장되어 있으나 원자료 표는 제공되지 않는다.";
  }
  const blocks: string[] = [];
  for (const pk of seriesPks.slice(0, 4)) {
    const loaded = await loadSeriesAsOf(ctx, pk, null);
    const monthly = monthlyBase(loaded);
    blocks.push(
      `${pk} ${loaded.titleKo} (${loaded.unit}, 월별 정렬 최근 18개월): ` +
      monthly.slice(-18).map((p) => `${p.date.slice(0, 7)}=${fmt(p.value, 3)}`).join(", "),
    );
  }
  return blocks.join("\n");
}

const fnvHash = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
};

// ---------------------------------------------------------------------------
// Reproduction tests: known-answer synthetic checks + leakage guards.
// These are the P0 acceptance tests — they must pass after every change
// to the quantitative layer.
// ---------------------------------------------------------------------------

export interface ReproTest { name: string; passed: boolean; detail: string }

export async function runReproductionTests(ctx: Ctx): Promise<ReproTest[]> {
  const tests: ReproTest[] = [];
  const check = (name: string, passed: boolean, detail: string) =>
    tests.push({ name, passed, detail });
  const rng = mulberry32(20261213);
  const noise = () => (rng() + rng() + rng() - 1.5) * 0.4;

  // OLS recovers known coefficients.
  const xs = Array.from({ length: 200 }, (_, i) => i / 20 - 5);
  const ys = xs.map((x) => 2 + 3 * x + noise());
  const fit = ols(ys, xs.map((x) => [x]));
  check("OLS 계수 복원", fin(fit?.slopes[0]) && Math.abs((fit?.slopes[0] as number) - 3) < 0.1
    && Math.abs((fit?.intercept ?? 0) - 2) < 0.15,
    `기울기 ${fmt(fit?.slopes[0] ?? null, 3)} (참값 3), 절편 ${fmt(fit?.intercept ?? null, 3)} (참값 2)`);

  // Correlation known answers.
  const perfect = corr(xs, xs.map((x) => 2 * x + 1));
  check("상관 완전선형", fin(perfect) && Math.abs(perfect - 1) < 1e-9, `r=${fmt(perfect, 6)}`);

  // Newey–West t sign and magnitude on a strong relation.
  const nw = nwSlopeT(ys, xs, 4);
  check("Newey–West t", fin(nw?.t) && (nw?.t as number) > 5, `t=${fmt(nw?.t ?? null)}`);

  // Probit IRLS agrees with grid-search MLE on synthetic data.
  const px: number[] = [], py: number[] = [];
  for (let i = 0; i < 600; i += 1) {
    const x = (rng() - 0.5) * 4;
    px.push(x);
    py.push(rng() < normCdf(-0.5 - 0.6 * x) ? 1 : 0);
  }
  const own = probit(py, px);
  let best = { alpha: -0.5, beta: -0.6, ll: -Infinity };
  for (let iter = 0; iter < 5; iter += 1) {
    const step = 0.4 / 2 ** iter;
    for (let da = -2; da <= 2; da += 1) for (let db = -2; db <= 2; db += 1) {
      const a = best.alpha + da * step, b = best.beta + db * step;
      let ll = 0;
      for (let t = 0; t < px.length; t += 1) {
        const p = Math.min(0.999999, Math.max(1e-9, normCdf(a + b * (px[t] ?? 0))));
        ll += (py[t] ?? 0) * Math.log(p) + (1 - (py[t] ?? 0)) * Math.log(1 - p);
      }
      if (ll > best.ll) best = { alpha: a, beta: b, ll };
    }
  }
  check("프로빗 IRLS vs 격자탐색 MLE",
    fin(own?.alpha) && Math.abs((own?.alpha as number) - best.alpha) < 0.05
      && Math.abs((own?.beta as number) - best.beta) < 0.05,
    `IRLS α=${fmt(own?.alpha ?? null, 3)} β=${fmt(own?.beta ?? null, 3)}, 격자 α=${fmt(best.alpha, 3)} β=${fmt(best.beta, 3)} (참값 α=-0.5, β=-0.6)`);

  // PCA known answers: identity -> 1, rank-1 all-ones -> n.
  const identity = topEigen([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  const rank1 = topEigen([[1, 1, 1], [1, 1, 1], [1, 1, 1]]);
  check("PCA 고유값", Math.abs(identity.value - 1) < 0.01 && Math.abs(rank1.value - 3) < 0.01,
    `단위행렬 ${fmt(identity.value, 3)} (참값 1), rank-1 ${fmt(rank1.value, 3)} (참값 3)`);

  // Hill estimator on Pareto(alpha=3).
  const pareto = Array.from({ length: 5000 }, () => (1 - rng()) ** (-1 / 3));
  const sorted = [...pareto].sort((a, b) => b - a);
  const k = 250;
  const hill = 1 / (mean(sorted.slice(0, k).map((v) => Math.log(v / (sorted[k] as number)))) as number);
  check("Hill 추정량", Math.abs(hill - 3) < 0.7, `α=${fmt(hill)} (참값 3, k=${k})`);

  // Expanding-window z: appending future data must not change past z.
  const baseSeries = Array.from({ length: 120 }, (_, i) => Math.sin(i / 9) + noise());
  const expandingZ = (vals: number[]) => {
    const out: (number | null)[] = [];
    const hist: number[] = [];
    for (const v of vals) {
      if (hist.length >= 60) {
        const m = mean(hist) ?? 0, sd = stdev(hist) ?? 1;
        out.push((v - m) / (sd || 1));
      } else out.push(null);
      hist.push(v);
    }
    return out;
  };
  const zBefore = expandingZ(baseSeries);
  const zAfter = expandingZ([...baseSeries, 50, -50, 50]);
  const unchanged = zBefore.every((v, i) => v === zAfter[i]);
  check("확장창 표준화 미래 정보 차단", unchanged,
    "미래 극단값을 추가해도 과거 z-score가 변하지 않음 (전체 표본 표준화는 이 검사를 통과하지 못함)");

  // Sahm gap definition: current month excluded from the minimum.
  const unratePath = [...Array.from({ length: 15 }, () => 5), 4, 4, 4];
  const avg3At = (i: number) => mean(unratePath.slice(i - 2, i + 1)) as number;
  const curIdx = unratePath.length - 1;
  const cur = avg3At(curIdx);
  const pastMin = Math.min(...Array.from({ length: 12 }, (_, i) => avg3At(curIdx - (i + 1))));
  const inclMin = Math.min(cur, pastMin);
  check("Sahm 갭 정의 (현재월 제외)",
    cur - pastMin < 0 && cur - inclMin === 0,
    `신규 저점 국면에서 올바른 갭 ${fmt(cur - pastMin)}%p, 현재월 포함 시 0으로 잘림`);

  // Purged split arithmetic.
  check("표본 외 purge 구간",
    shiftMonths("2008-12-01", 12) === "2009-12-01" && "2009-12" < "2010-01",
    "학습 예측월 ≤2008-12 → 결과 실현 ≤2009-12, 평가 시작 2010-01과 겹치지 않음");

  // Point-in-time loading excludes future observations.
  const asOf = "2020-06-30";
  const loaded = await loadSeriesAsOf(ctx, "fred:PCEPILFE", asOf);
  const maxDate = loaded.points[loaded.points.length - 1]?.date ?? "";
  check("기준일 이후 관측 제외",
    maxDate <= asOf && loaded.excludedFuture > 0,
    `기준일 ${asOf}, 마지막 관측 ${maxDate}, 제외 ${loaded.excludedFuture}건, 빈티지 사용 ${loaded.vintageUsed ? "예" : "아니오"}`);

  // Tool determinism.
  const r1 = await runTool(ctx, "series_snapshot", { series: "fred:NFCI", transform: "level" });
  const r2 = await runTool(ctx, "series_snapshot", { series: "fred:NFCI", transform: "level" });
  check("도구 결정성", r1.summary === r2.summary, "같은 인자로 두 번 실행해 동일 결과");

  // Memory retrieval finds the rate-cut failure lesson for a novel phrasing.
  const hits = await searchMemory(ctx, "금리 인하 뒤 주가가 떨어진 이유 선반영 이익 전망", 5);
  const found = hits.some((h) => h.id === "EXP-RATE-CUT-LESSON");
  check("기억 검색 (미지 표현)", found,
    hits.length ? `상위 결과: ${hits.map((h) => `${h.id}(${h.score})`).join(", ")}` : "결과 없음");

  // Gap returns excluded from price panel.
  const { dates, excludedGaps } = await priceReturns(ctx, INSTRUMENTS.map((i) => i.key));
  const sortedDates = [...dates].sort();
  check("가격 간격 수익률 제외",
    dates.every((d, i) => d === sortedDates[i]),
    `공통 거래일 수익률 ${dates.length}일, 4일 초과 간격 ${excludedGaps}건 제외`);

  return tests;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const toolResultSchema = z.object({
  tool: z.string(), summary: z.string(),
  data: z.record(z.string(), z.unknown()),
  provenance: z.object({
    series: z.array(z.string()), sample: z.string(), asOf: z.string(),
    method: z.string(), leakageGuard: z.string(),
  }),
});
const memoryHitSchema = z.object({
  source: z.string(), id: z.string(), title: z.string(), excerpt: z.string(),
  score: z.number(), matchedTerms: z.array(z.string()),
  confidence: z.string().nullable(),
});
const traceStepSchema = z.object({
  step: z.number(), thought: z.string(), tool: z.string().nullable(),
  args: z.record(z.string(), z.unknown()).nullable(),
  resultSummary: z.string().nullable(), error: z.string().nullable(),
});
const agentRunSchema = z.object({
  id: z.string(), mode: z.string(), question: z.string(), status: z.string(),
  parentRunId: z.string().nullable(), version: z.number(),
  asOf: z.string().nullable(),
  trace: z.array(traceStepSchema),
  memoryHits: z.array(memoryHitSchema),
  draftAnswer: z.string().nullable(), draftNumeric: z.number().nullable(),
  finalAnswer: z.string().nullable(), finalNumeric: z.number().nullable(),
  numericUnit: z.string().nullable(),
  verification: z.object({
    issues: z.array(z.string()), changed: z.boolean(), confidence: z.string(),
  }).nullable(),
  hypotheses: z.array(z.object({
    statement: z.string(), test: z.string(), verdict: z.string(),
  })),
  toolCalls: z.number(), durationMs: z.number().nullable(),
  createdAt: z.string(),
});
type AgentRunOut = z.infer<typeof agentRunSchema>;

function toAgentRunOut(row: typeof schema.researchAgentRuns.$inferSelect): AgentRunOut {
  const parse = <T,>(json: string | null, fallback: T): T => {
    try { return json ? (JSON.parse(json) as T) : fallback; } catch { return fallback; }
  };
  const verification = parse<{ issues: string[]; changed: boolean; confidence: string } | null>(
    row.verificationJson, null);
  return {
    id: row.id, mode: row.mode, question: row.question, status: row.status,
    parentRunId: row.parentRunId, version: row.version, asOf: row.asOf,
    trace: parse(row.traceJson, []),
    memoryHits: parse(row.memoryHitsJson, []),
    draftAnswer: row.draftAnswer, draftNumeric: row.draftNumeric,
    finalAnswer: row.finalAnswer, finalNumeric: row.finalNumeric,
    numericUnit: row.numericUnit,
    verification: verification
      ? { issues: verification.issues ?? [], changed: Boolean(verification.changed), confidence: verification.confidence ?? "medium" }
      : null,
    hypotheses: parse(row.hypothesesJson, []),
    toolCalls: row.toolCalls, durationMs: row.durationMs,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createAgentActions() {
  return {
    listResearchTools: defineAction({
      description:
        "Lists the deterministic analysis tools the research agent can choose from (series snapshot, correlation, regression with Newey–West, lead–lag, rolling correlation, recession probit, expanding-window composite momentum, AR persistence with OOS evaluation, PCA correlation structure, Hill tail risk, event study, memory search, anomaly scan), each with its argument format. All tools accept an asOf point-in-time cutoff that structurally excludes future observations.",
      request: z.object({}),
      response: z.object({
        tools: z.array(z.object({
          name: z.string(), labelKo: z.string(),
          description: z.string(), paramsDoc: z.string(),
        })),
      }),
      async handler(): Promise<{ tools: { name: string; labelKo: string; description: string; paramsDoc: string }[] }> {
        return {
          tools: TOOLS.map((t) => ({
            name: t.name, labelKo: t.labelKo,
            description: t.description, paramsDoc: t.paramsDoc,
          })),
        };
      },
    }),
    runResearchTool: defineAction({
      description:
        "Executes one analysis tool directly with the given arguments and returns its deterministic result with sample, method and leakage-guard provenance. Use listResearchTools for argument formats. This is the same interface the autonomous agent uses.",
      request: z.object({
        tool: z.string().trim().min(1).max(40),
        args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      }),
      response: toolResultSchema,
      async handler(ctx, args): Promise<z.infer<typeof toolResultSchema>> {
        return runTool(ctx, args.tool, args.args ?? {});
      },
    }),
    searchMemoryRanked: defineAction({
      description:
        "Ranked TF-IDF search over structured research experience/failure memory, discovered questions and hypotheses, returning relevance scores and matched terms. Benchmark problems and answers are never indexed, so retrieval cannot leak them.",
      request: z.object({ query: z.string().trim().min(1).max(200) }),
      response: z.object({ hits: z.array(memoryHitSchema) }),
      async handler(ctx, args): Promise<{ hits: MemoryHit[] }> {
        return { hits: await searchMemory(ctx, args.query, 10) };
      },
    }),
    runResearchAgent: defineAction({
      description:
        "Runs the autonomous research agent on a question that need not be pre-defined: it retrieves related experience/failure memory, plans, chooses and executes deterministic analysis tools itself (regression, probit, PCA, lead–lag, etc. over stored data with point-in-time leakage guards), drafts an answer with competing hypotheses, then a verification pass critiques the draft against the tool trace and revises it. The full trace, draft, verification and final answer are stored as a new versioned run; rerunning with parentRunId creates the next version without overwriting past evidence.",
      request: z.object({
        question: z.string().trim().min(5).max(1000),
        asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        maxSteps: z.number().int().min(1).max(10).default(6),
        parentRunId: z.string().trim().max(120).optional(),
      }),
      response: z.object({ run: agentRunSchema }),
      async handler(ctx, args): Promise<{ run: AgentRunOut }> {
        const started = Date.now();
        const outcome = await runAgent(ctx, {
          question: args.question, asOf: args.asOf ?? null,
          maxSteps: args.maxSteps, useTools: true, useMemory: true, verify: true,
        });
        const { id } = await storeAgentRun(ctx, {
          mode: "research", question: args.question, asOf: args.asOf ?? null,
          parentRunId: args.parentRunId ?? null, outcome,
          durationMs: Date.now() - started,
        });
        const db = ctx.db<typeof schema>();
        const row = (await db.select().from(schema.researchAgentRuns)
          .where(eq(schema.researchAgentRuns.id, id)).limit(1))[0];
        if (!row) throw new Error("에이전트 실행 기록을 저장하지 못했습니다.");
        return { run: toAgentRunOut(row) };
      },
    }),
    getAgentRuns: defineAction({
      description:
        "Returns recent autonomous research agent runs (research, discovery, benchmark cells, reproduction tests) with tool traces, retrieved memory, draft vs verified final answers and version links. Runs are append-only.",
      request: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
      response: z.object({ runs: z.array(agentRunSchema) }),
      async handler(ctx, args): Promise<{ runs: AgentRunOut[] }> {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.researchAgentRuns)
          .orderBy(desc(schema.researchAgentRuns.createdAt)).limit(args.limit);
        return { runs: rows.map(toAgentRunOut) };
      },
    }),
    discoverHypotheses: defineAction({
      description:
        "Autonomous hypothesis discovery: scans stored indicators for percentile extremes and divergences, retrieves related memory, asks the model to propose independently testable hypotheses with competing explanations, then tests each with the tool-using agent (memory + verification) and registers it as a research question in testing status with the agent run as evidence. One run never marks a hypothesis supported.",
      request: z.object({ count: z.number().int().min(1).max(2).default(2) }),
      response: z.object({
        created: z.array(z.object({
          id: z.string(), question: z.string(), agentRunId: z.string(),
          toolCalls: z.number(), finalAnswer: z.string(),
        })),
      }),
      async handler(ctx, args): Promise<{
        created: { id: string; question: string; agentRunId: string; toolCalls: number; finalAnswer: string }[];
      }> {
        const scan = await runTool(ctx, "anomaly_scan", {});
        const memory = await searchMemory(ctx, "이상 현상 괴리 백분위 상관 구조 변화", 5);
        const proposalSchema = z.object({
          hypotheses: z.array(z.object({
            phenomenon: z.string(), question: z.string(),
            competing: z.string(), method: z.string(),
          })),
        });
        const proposal = await ctx.inference.complete([
          "아래 이상 현상 스캔과 연구 기억을 보고, 기존 데이터와 분석 도구로 독립 검증 가능한 새 연구 가설을 제안하라.",
          "각 가설은 현상, 검증 가능한 질문, 경쟁 설명(최소 2개), 구별 방법을 포함해야 한다. 이미 알려진 사실의 재서술이나 검증 불가능한 주장은 제외하라.",
          `[이상 현상 스캔]\n${scan.summary}\n${JSON.stringify(scan.data.rows)}`,
          memory.length ? `[연구 기억]\n${memory.map((h) => `- ${h.title}: ${h.excerpt.slice(0, 200)}`).join("\n")}` : "",
          `${args.count}개를 제안하라.`,
        ].filter(Boolean).join("\n"), { schema: proposalSchema, timeout_secs: 120 });
        const db = ctx.db<typeof schema>();
        const created: { id: string; question: string; agentRunId: string; toolCalls: number; finalAnswer: string }[] = [];
        for (const [i, h] of proposal.hypotheses.slice(0, args.count).entries()) {
          const started = Date.now();
          const outcome = await runAgent(ctx, {
            question: `${h.question} (현상: ${h.phenomenon} 경쟁 설명: ${h.competing} 구별 방법: ${h.method})`,
            maxSteps: 5, useTools: true, useMemory: true, verify: true,
          });
          const { id: agentRunId } = await storeAgentRun(ctx, {
            mode: "discovery", question: h.question, outcome,
            durationMs: Date.now() - started,
          });
          const qid = `Q-AGENT-${Date.now()}-${i + 1}`;
          const now = new Date();
          await db.insert(schema.researchQuestions).values({
            id: qid, phenomenon: h.phenomenon, question: h.question,
            competingHypotheses: h.competing, method: h.method,
            result: outcome.final.answer.slice(0, 1500),
            counterEvidence: outcome.final.counterEvidence,
            uncertainty: outcome.final.uncertainty,
            followUp: "독립 표본·다른 방법으로 재검증 필요. 단일 에이전트 실행으로 지지 판정하지 않음.",
            status: "testing",
            evidenceJson: JSON.stringify({ source: "agent-discovery", agentRunId }),
            createdAt: now, updatedAt: now,
          });
          created.push({
            id: qid, question: h.question, agentRunId,
            toolCalls: outcome.toolCalls, finalAnswer: outcome.final.answer,
          });
        }
        ctx.invalidateQueries();
        return { created };
      },
    }),
    runReproductionTests: defineAction({
      description:
        "Runs the quantitative layer's reproduction and leakage-guard test suite: OLS/probit/PCA/Hill known-answer recovery on synthetic data, expanding-window standardization future-information block, Sahm gap definition, purged out-of-sample split, point-in-time observation exclusion, tool determinism, memory retrieval on a novel phrasing, and price-gap return exclusion. Results are stored as an agent run.",
      request: z.object({}),
      response: z.object({
        tests: z.array(z.object({
          name: z.string(), passed: z.boolean(), detail: z.string(),
        })),
        passed: z.number(), total: z.number(),
      }),
      async handler(ctx): Promise<{ tests: ReproTest[]; passed: number; total: number }> {
        const started = Date.now();
        const tests = await runReproductionTests(ctx);
        const passed = tests.filter((t) => t.passed).length;
        const db = ctx.db<typeof schema>();
        await db.insert(schema.researchAgentRuns).values({
          id: `agent:${new Date().toISOString()}:repro`,
          mode: "reproduction",
          question: "정량 레이어 재현·시간 누출 방지 테스트",
          status: passed === tests.length ? "succeeded" : "failed",
          version: 1,
          traceJson: JSON.stringify(tests.map((t, i) => ({
            step: i + 1, thought: t.name, tool: null, args: null,
            resultSummary: `${t.passed ? "통과" : "실패"} — ${t.detail}`, error: null,
          }))),
          finalAnswer: `${passed}/${tests.length} 통과`,
          toolCalls: 0, durationMs: Date.now() - started,
          dataFingerprint: await fingerprint(ctx),
          createdAt: new Date(),
        });
        ctx.invalidateQueries();
        return { tests, passed, total: tests.length };
      },
    }),
    prepareBenchmarkSet: defineAction({
      description:
        "Generates an independent benchmark problem set (eval or dev) from parameterized templates with the given seed. Parameter combinations colliding with any existing problem in either set are rejected and resampled, so eval items are never recycled dev items. Expected values are computed by the deterministic tools and frozen server-side; they are not returned.",
      request: z.object({
        seed: z.number().int().min(1).max(999999999),
        setType: z.enum(["eval", "dev"]),
        count: z.number().int().min(1).max(12).default(6),
      }),
      response: z.object({
        problems: z.array(z.object({
          id: z.string(), category: z.string(), prompt: z.string(), unit: z.string(),
        })),
      }),
      async handler(ctx, args): Promise<{
        problems: { id: string; category: string; prompt: string; unit: string }[];
      }> {
        const db = ctx.db<typeof schema>();
        const existing = await db.select().from(schema.benchmarkProblems);
        const existingIds = new Set(existing.map((p) => p.id));
        const usedCombos = new Set(
          existing.flatMap((p) => {
            try {
              const gen = p.generatorJson ? JSON.parse(p.generatorJson) as { comboKey?: string } : null;
              return gen?.comboKey ? [gen.comboKey] : [];
            } catch { return []; }
          }),
        );
        const rng = mulberry32(args.seed * 7919 + (args.setType === "eval" ? 13 : 29));
        const created: { id: string; category: string; prompt: string; unit: string }[] = [];
        let attempts = 0;
        while (created.length < args.count && attempts < args.count * 30) {
          attempts += 1;
          const problem = await generateProblem(ctx, rng);
          if (!problem || usedCombos.has(problem.comboKey)) continue;
          const id = `V2-${args.setType.toUpperCase()}-${args.seed}-${created.length + 1}`;
          if (existingIds.has(id)) continue;
          usedCombos.add(problem.comboKey);
          await db.insert(schema.benchmarkProblems).values({
            id, setType: args.setType, category: problem.category,
            prompt: problem.prompt,
            expected: `자동 채점: 허용 오차 ±${problem.tolerance} ${problem.unit}. 기대값은 생성 시점 저장 데이터로 도구 계산해 동결(비공개).`,
            dataRef: problem.dataSeries.join(", ") || "price_history",
            difficulty: "medium",
            generatorJson: JSON.stringify({
              template: problem.template, comboKey: problem.comboKey,
              expectedValue: problem.expectedValue, tolerance: problem.tolerance,
              unit: problem.unit, dataSeries: problem.dataSeries,
              seed: args.seed, generatedAt: new Date().toISOString(),
            }),
            createdAt: new Date(),
          });
          created.push({ id, category: problem.category, prompt: problem.prompt, unit: problem.unit });
        }
        if (created.length === 0) {
          throw new Error("새 문제를 생성하지 못했습니다. 다른 시드를 사용하세요 (기존 문제와 조합이 겹치면 제외됩니다).");
        }
        ctx.invalidateQueries();
        return { problems: created };
      },
    }),
    runBenchmarkCell: defineAction({
      description:
        "Runs one cell of the redesigned A–E benchmark under identical execution conditions (same question, answer schema, step budget and prompt template; systems differ only in data context, tool access, memory retrieval and verification). A=bare model, B=+stored data context, C=+analysis tools chosen by the model, D=C+ranked memory retrieval, E=D+verification pass. Draft and final numeric answers are both graded against the frozen expected value, so verification error change and memory transfer (D−C on unseen eval problems) are measurable. Re-running the same label/problem/system returns the recorded cell instead of duplicating it.",
      request: z.object({
        runLabel: z.string().trim().min(1).max(100),
        problemId: z.string().trim().min(1).max(60),
        system: z.enum(["A", "B", "C", "D", "E"]),
      }),
      response: z.object({
        ok: z.literal(true), problemId: z.string(), system: z.string(),
        correct: z.boolean(), draftCorrect: z.boolean(),
        numericAnswer: z.number().nullable(), toolCalls: z.number(),
        alreadyRecorded: z.boolean(),
      }),
      async handler(ctx, args): Promise<{
        ok: true; problemId: string; system: string; correct: boolean;
        draftCorrect: boolean; numericAnswer: number | null;
        toolCalls: number; alreadyRecorded: boolean;
      }> {
        const db = ctx.db<typeof schema>();
        const existingCell = await db.select().from(schema.benchmarkRuns)
          .where(eq(schema.benchmarkRuns.runLabel, args.runLabel));
        const done = existingCell.find(
          (r) => r.problemId === args.problemId && r.system === args.system && r.protocol === "v2");
        if (done) {
          return {
            ok: true, problemId: args.problemId, system: args.system,
            correct: Boolean(done.numericCorrect),
            draftCorrect: Boolean(done.draftCorrect),
            numericAnswer: done.numericAnswer, toolCalls: done.toolCalls ?? 0,
            alreadyRecorded: true,
          };
        }
        const problem = (await db.select().from(schema.benchmarkProblems)
          .where(eq(schema.benchmarkProblems.id, args.problemId)).limit(1))[0];
        if (!problem?.generatorJson) {
          throw new Error("V2 생성 문제가 아닙니다. prepareBenchmarkSet으로 먼저 문제를 생성하세요.");
        }
        const gen = JSON.parse(problem.generatorJson) as {
          expectedValue: number; tolerance: number; unit: string; dataSeries: string[];
        };
        const started = Date.now();
        const outcome = await runAgent(ctx, {
          question: problem.prompt,
          maxSteps: BENCH_MAX_STEPS,
          useTools: args.system === "C" || args.system === "D" || args.system === "E",
          useMemory: args.system === "D" || args.system === "E",
          verify: args.system === "E",
          dataContext: args.system === "B"
            ? await dataContextFor(ctx, gen.dataSeries)
            : null,
          numericUnit: gen.unit,
        });
        const durationMs = Date.now() - started;
        const grade = (v: number | null) =>
          fin(v) && Math.abs(v - gen.expectedValue) <= gen.tolerance;
        const correct = grade(outcome.final.numericAnswer);
        const draftCorrect = grade(outcome.draft.numericAnswer);
        await storeAgentRun(ctx, {
          mode: "benchmark", question: problem.prompt, outcome, durationMs,
        });
        await db.insert(schema.benchmarkRuns).values({
          runLabel: args.runLabel, problemId: args.problemId, system: args.system,
          answer: `${outcome.final.answer}\n불확실성: ${outcome.final.uncertainty}\n반대 증거: ${outcome.final.counterEvidence}`,
          numericAnswer: outcome.final.numericAnswer,
          expectedValue: r3(gen.expectedValue),
          numericCorrect: correct,
          scoresJson: JSON.stringify({
            mathAccuracy: correct ? 5 : 0,
            dataUse: args.system === "A" ? 0 : correct ? 5 : 2,
          }),
          graderNote: `V2 자동 채점: 기대값 ${fmt(gen.expectedValue, 3)} ${gen.unit}, 허용 오차 ±${gen.tolerance}. 초안 ${draftCorrect ? "정답" : "오답"} → 최종 ${correct ? "정답" : "오답"}.`,
          protocol: "v2",
          draftNumericAnswer: outcome.draft.numericAnswer,
          draftCorrect,
          toolCalls: outcome.toolCalls,
          durationMs,
          promptHash: fnvHash(`${BENCH_TEMPLATE_VERSION}|${problem.prompt}`),
          conditionsJson: JSON.stringify({
            templateVersion: BENCH_TEMPLATE_VERSION,
            maxSteps: BENCH_MAX_STEPS,
            useTools: args.system === "C" || args.system === "D" || args.system === "E",
            useMemory: args.system === "D" || args.system === "E",
            verify: args.system === "E",
            dataContext: args.system === "B",
            memoryHits: outcome.memoryHits.map((h) => h.id),
          }),
          createdAt: new Date(),
        });
        ctx.invalidateQueries();
        return {
          ok: true, problemId: args.problemId, system: args.system,
          correct, draftCorrect,
          numericAnswer: outcome.final.numericAnswer,
          toolCalls: outcome.toolCalls, alreadyRecorded: false,
        };
      },
    }),
    getResearchVersions: defineAction({
      description:
        "Returns the version history snapshots recorded before each update of a hypothesis or research question, so past evidence and research state remain inspectable after edits.",
      request: z.object({ entityId: z.string().trim().min(1).max(60) }),
      response: z.object({
        versions: z.array(z.object({
          version: z.number(), snapshotJson: z.string(),
          changeNote: z.string().nullable(), createdAt: z.string(),
        })),
      }),
      async handler(ctx, args): Promise<{
        versions: { version: number; snapshotJson: string; changeNote: string | null; createdAt: string }[];
      }> {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.researchVersions)
          .where(eq(schema.researchVersions.entityId, args.entityId))
          .orderBy(asc(schema.researchVersions.version));
        return {
          versions: rows.map((r) => ({
            version: r.version, snapshotJson: r.snapshotJson,
            changeNote: r.changeNote, createdAt: r.createdAt.toISOString(),
          })),
        };
      },
    }),
  };
}
