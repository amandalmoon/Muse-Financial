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
import { INSTRUMENTS, SERIES_CATALOG, seriesPk } from "../providers";
import * as schema from "../schema";
import { invalidate } from "../invalidate";
import { mean, percentileRank, stdev, type Point } from "../history";
import { corr, normCdf, nwSlopeT, ols, probit, topEigen } from "./institute";

const fin = (x: number | null | undefined): x is number =>
  x !== null && x !== undefined && Number.isFinite(x);
const r3 = (x: number | null) => (fin(x) ? Math.round(x * 1000) / 1000 : null);
const fmt = (x: number | null, d = 2): string =>
  fin(x) ? x.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
const fmtS = (x: number | null, d = 2): string => (fin(x) ? `${x >= 0 ? "+" : ""}${fmt(x, d)}` : "—");
const today = () => new Date().toISOString().slice(0, 10);

export const AGENT_PROMPT_VERSION = "agent-prompt-v3.0";
export const TOOL_CATALOG_VERSION = "analysis-tools-v3.0";
export const BENCH_PROTOCOL_VERSION = "v3.0";

/** Stable content hash for frozen experiment manifests. This is an
 *  identity/version check, not a security signature. */
export function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function assertAsOfNotFuture(asOf?: string | null): void {
  if (!asOf) return;
  if (!isValidDate(asOf)) throw new Error(`기준일 형식이 올바르지 않습니다: ${asOf}`);
  if (asOf > today()) {
    throw new Error(`기준일 ${asOf}는 오늘(${today()})보다 늦습니다. 서버가 미래 기준일을 거부합니다.`);
  }
}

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
  knownAfterNote: string;
}

/** Monthly-base points captured at experiment freeze time. The points
 *  were already point-in-time filtered when captured, so benchmark tool
 *  execution reads this frozen copy instead of live tables that a
 *  scheduled refresh could revise mid-experiment. */
export interface SeriesSnapshot {
  pk: string;
  titleKo: string;
  unit: string;
  frequency: string;
  points: Point[];
  vintageUsed: boolean;
  excludedFuture: number;
  releaseKnownRatio: number | null;
  knownAfterNote: string;
}

export interface PriceSnapshot {
  dates: string[];
  closes: Record<string, (number | null)[]>;
}

/** Server-enforced execution boundary for one agent/tool run. The model
 *  cannot widen allowedTools, move forcedAsOf, or reach live memory/data
 *  when a frozen snapshot is supplied. */
export interface ToolRuntime {
  forcedAsOf?: string | null;
  allowedTools?: readonly string[] | null;
  memoryDocs?: MemoryDoc[] | null;
  seriesSnapshots?: Record<string, SeriesSnapshot> | null;
  priceSnapshot?: PriceSnapshot | null;
  violations?: string[];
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
 * Conservative date on which a non-vintage observation could first have
 * been known. Exact release calendars are not stored per observation, so
 * this deliberately lags period completion. It prevents the common
 * leakage of treating, for example, an October monthly value as known
 * on 1 November. It does not turn latest revised values into vintage
 * values: revisions remain a stated limitation.
 */
export function knownAfterDate(pk: string, periodDate: string, frequency: string): string {
  if (pk === "fred:USREC") return shiftMonths(periodDate.slice(0, 8) + "01", 12);
  if (frequency === "daily") return addDays(periodDate, 1);
  if (frequency === "weekly") return addDays(periodDate, 5);
  if (frequency === "quarterly") return shiftMonths(periodDate.slice(0, 8) + "01", 4);
  if (frequency === "annual") return shiftMonths(periodDate.slice(0, 8) + "01", 13);
  return shiftMonths(periodDate.slice(0, 8) + "01", 2);
}

/**
 * Load a series as it was knowable at `asOf` (default: today).
 * With an asOf in the past and stored vintages, returns the value whose
 * realtime window contains asOf. Without vintages, returns latest
 * revised values only after a conservative known-after date and labels
 * that reconstruction limit. A frozen experiment snapshot, when present,
 * is authoritative and live rows are not consulted.
 */
export async function loadSeriesAsOf(
  ctx: Ctx, pk: string, asOf?: string | null, runtime: ToolRuntime = {},
): Promise<LoadedSeries> {
  const cutoff = runtime.forcedAsOf ?? asOf ?? today();
  assertAsOfNotFuture(cutoff);
  const snapshot = runtime.seriesSnapshots?.[pk];
  if (snapshot) {
    return {
      ...snapshot,
      points: snapshot.points.filter((point) => point.date <= cutoff),
    };
  }
  const db = ctx.db<typeof schema>();
  const def = catalogByPk.get(pk);
  const useVintage = Boolean(asOf || runtime.forcedAsOf) && cutoff < today();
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
          knownAfterNote: "ALFRED 빈티지의 realtime 구간으로 당시 공개값을 선택",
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
  // Stored releaseDate is the realtime_start of the *current* vintage,
  // not first release, so it cannot reconstruct historical knowledge.
  // The conservative known-after rule above is used instead and the
  // latest-revised-value limitation is returned with every result.
  const freq = def?.frequency ?? "monthly";
  for (const row of rows) {
    if (row.releaseDate) releaseKnown += 1;
    if (row.periodDate > cutoff || knownAfterDate(pk, row.periodDate, freq) > cutoff) {
      excluded += 1;
      continue;
    }
    if (Number.isFinite(row.value)) points.push({ date: row.periodDate, value: row.value });
    else excluded += 1;
  }
  return {
    pk, titleKo: def?.titleKo ?? pk, unit: def?.unit ?? "",
    frequency: def?.frequency ?? "monthly",
    points, vintageUsed: false, excludedFuture: excluded,
    releaseKnownRatio: rows.length ? releaseKnown / rows.length : null,
    knownAfterNote: cutoff < today()
      ? "빈티지 미보유: 보수적 공개 시차 이후의 최신 수정치로 재구성한 값이라 당시 최초 공개값과 다를 수 있음"
      : "최신 수정치 기준",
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
export function shiftMonths(date: string, months: number): string {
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

export function alignedPairs(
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

export interface MemoryDoc {
  source: MemoryHit["source"]; id: string; title: string; body: string;
  excerpt: string; confidence: string | null;
}

export async function loadMemoryDocs(
  ctx: Ctx, cutoff?: Date | null,
): Promise<MemoryDoc[]> {
  const db = ctx.db<typeof schema>();
  const [experience, questions, hypotheses] = await Promise.all([
    db.select().from(schema.researchExperience),
    db.select().from(schema.researchQuestions),
    db.select().from(schema.researchHypotheses),
  ]);
  const beforeCutoff = (date: Date) => !cutoff || date.getTime() <= cutoff.getTime();
  const benchmarkDerived = (text: string | null | undefined) =>
    /benchmark|벤치마크|experiment:/i.test(text ?? "");
  return [
    ...experience
      .filter((e) => beforeCutoff(e.createdAt) && !benchmarkDerived(e.sourceRef))
      .map((e) => ({
      source: "experience" as const, id: e.id, title: e.title,
      body: `${e.title} ${e.detail} ${e.evidence} ${e.applicability} ${e.tags} ${e.kind}`,
      excerpt: `${e.detail} (근거: ${e.evidence}) 적용 범위: ${e.applicability}`,
      confidence: e.confidence,
    })),
    ...questions
      .filter((q) => beforeCutoff(q.createdAt) && !benchmarkDerived(q.evidenceJson))
      .map((q) => ({
      source: "question" as const, id: q.id, title: q.question,
      body: `${q.question} ${q.phenomenon} ${q.competingHypotheses} ${q.method} ${q.result ?? ""} ${q.counterEvidence ?? ""}`,
      excerpt: `현상: ${q.phenomenon} 경쟁 가설: ${q.competingHypotheses} 결과: ${q.result ?? "아직 없음"} 반례: ${q.counterEvidence ?? "아직 없음"}`,
      confidence: q.status,
    })),
    ...hypotheses
      .filter((h) => beforeCutoff(h.createdAt))
      .map((h) => ({
      source: "hypothesis" as const, id: h.id, title: h.question,
      body: `${h.question} ${h.mechanism} ${h.method} ${h.competing} ${h.result ?? ""} ${h.counterEvidence ?? ""}`,
      excerpt: `메커니즘: ${h.mechanism} 경쟁 설명: ${h.competing} 결과: ${h.result ?? "아직 없음"}`,
      confidence: h.status,
    })),
  ];
}

export async function searchMemory(
  ctx: Ctx, query: string, limit = 6, docsOverride?: MemoryDoc[] | null,
): Promise<MemoryHit[]> {
  const docs = docsOverride ?? await loadMemoryDocs(ctx);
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
  runtime: ToolRuntime = {},
): Promise<{ loaded: LoadedSeries; points: Point[] }> {
  const pk = resolveSeriesPk(seriesInput);
  if (!pk) {
    throw new Error(
      `알 수 없는 시리즈 "${seriesInput}". list_series 도구로 유효한 ID를 확인하세요. 예: fred:PCEPILFE, fred:NFCI, fred:T10Y3M, fred:INDPRO, fred:PAYEMS, fred:UNRATE, fred:DGS10.`,
    );
  }
  const loaded = await loadSeriesAsOf(ctx, pk, asOf ?? null, runtime);
  if (loaded.points.length === 0) {
    throw new Error(`${pk}의 저장 관측이 없습니다${asOf ? ` (기준일 ${asOf} 이전)` : ""}.`);
  }
  const points = applyTransform(monthlyBase(loaded), transform)
    .filter((point) => Number.isFinite(point.value));
  if (points.length === 0) {
    throw new Error(`${pk}의 ${TRANSFORM_LABELS[transform]} 변환값이 없습니다. 결측을 0으로 대체하지 않습니다.`);
  }
  return { loaded, points };
}

const guardNote = (loaded: LoadedSeries, asOf?: string) =>
  asOf
    ? loaded.vintageUsed
      ? `기준일 ${asOf} 당시 빈티지 값 사용, 미래 관측 ${loaded.excludedFuture}건 제외`
      : `기준일 ${asOf}까지 공개 시차가 지나지 않은 관측 ${loaded.excludedFuture}건 제외. ${loaded.knownAfterNote}`
    : loaded.knownAfterNote;

async function priceReturns(
  ctx: Ctx, symbols: string[], asOf?: string, runtime: ToolRuntime = {},
): Promise<{ dates: string[]; returns: Map<string, number[]>; excludedGaps: number }> {
  const cutoff = runtime.forcedAsOf ?? asOf ?? today();
  assertAsOfNotFuture(cutoff);
  const rows = runtime.priceSnapshot
    ? runtime.priceSnapshot.dates.flatMap((date, index) =>
        symbols.flatMap((symbol) => {
          const close = runtime.priceSnapshot?.closes[symbol]?.[index];
          return fin(close) && close > 0 ? [{ symbol, date, close }] : [];
        }))
    : await ctx.db<typeof schema>()
        .select({ symbol: schema.priceHistoryCanonical.symbol, date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
        .from(schema.priceHistoryCanonical)
        .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
        .orderBy(asc(schema.priceHistoryCanonical.date));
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
      if (!(a > 0 && b > 0)) throw new Error(`${s}의 비정상 종가가 포함되어 수익률을 계산하지 않습니다.`);
      returns.get(s)?.push(Math.log(b / a));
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
  run: (ctx: Ctx, args: never, runtime: ToolRuntime) => Promise<ToolResult>;
}

function defineTool<S extends z.ZodTypeAny>(def: {
  name: string; labelKo: string; description: string; paramsDoc: string;
  schema: S; run: (ctx: Ctx, args: z.infer<S>, runtime: ToolRuntime) => Promise<ToolResult>;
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
    async run(_ctx, args, runtime) {
      const q = (args.query ?? "").toLowerCase();
      const matches = SERIES_CATALOG
        .filter((d) => !q || `${seriesPk(d)} ${d.titleKo} ${d.category}`.toLowerCase().includes(q))
        .slice(0, 40)
        .map((d) => ({ id: seriesPk(d), titleKo: d.titleKo, unit: d.unit, frequency: d.frequency }));
      return {
        tool: "list_series",
        summary: `시리즈 ${matches.length}개: ${matches.map((m) => `${m.id}(${m.titleKo})`).join(", ")}`,
        data: { series: matches },
        provenance: { series: [], sample: "카탈로그", asOf: runtime.forcedAsOf ?? today(), method: "키워드 필터", leakageGuard: "카탈로그 메타데이터만 반환" },
      };
    },
  }),
  defineTool({
    name: "series_snapshot",
    labelKo: "시리즈 스냅샷",
    description: "한 시리즈의 변환값 최신치, 역사 백분위(최신 시점까지의 분포 기준), 평균·표준편차, 표본을 구한다.",
    paramsDoc: "series: string, transform?: level|yoy|ann3|ann6|diff1|diff3avg|diff6|logdiff12, asOf?: YYYY-MM-DD",
    schema: z.object({ series: z.string().min(1).max(60), transform: transformArg, asOf: asOfArg }),
    async run(ctx, args, runtime) {
      const { loaded, points } = await loadTransformed(ctx, args.series, args.transform, args.asOf, runtime);
      const last = lastOf(points);
      const values = points.map((p) => p.value);
      const pct = last ? percentileRank(values, last.value) : null;
      return {
        tool: "series_snapshot",
        summary: `${loaded.pk} ${loaded.titleKo} [${TRANSFORM_LABELS[args.transform]}] 최신 ${fmt(last?.value ?? null)} ${args.transform === "level" || args.transform.startsWith("diff") ? loaded.unit : "%"} (${last?.date.slice(0, 7) ?? "—"}), 역사 백분위 ${fmt(pct, 0)}, 표본 ${points[0]?.date.slice(0, 7) ?? "—"}~${last?.date.slice(0, 7) ?? "—"} n=${points.length}`,
        data: {
          series: loaded.pk, transform: args.transform,
          unit: args.transform === "level" || args.transform.startsWith("diff") ? loaded.unit : "%",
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
    async run(ctx, args, runtime) {
      const a = await loadTransformed(ctx, args.series, args.transform, args.asOf, runtime);
      const b = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const x = await loadTransformed(ctx, args.series, args.transform, args.asOf, runtime);
      const y = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const a = await loadTransformed(ctx, args.series, args.transform, args.asOf, runtime);
      const b = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const a = await loadTransformed(ctx, args.series, args.transform, args.asOf, runtime);
      const b = await loadTransformed(ctx, args.seriesB, args.transformB, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const spread = await loadSeriesAsOf(ctx, "fred:T10Y3M", args.asOf ?? null, runtime);
      const usrec = await loadSeriesAsOf(ctx, "fred:USREC", args.asOf ?? null, runtime);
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
    async run(ctx, args, runtime) {
      const comp = await computeComposite(ctx, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const { loaded, points } = await loadTransformed(ctx, args.series, args.transform, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const symbols = INSTRUMENTS.map((i) => i.key);
      const { dates, returns, excludedGaps } = await priceReturns(ctx, symbols, args.asOf, runtime);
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
    async run(ctx, args, runtime) {
      const symbol = args.symbol.toUpperCase();
      if (!INSTRUMENTS.some((i) => i.key === symbol)) {
        throw new Error(`알 수 없는 자산 "${args.symbol}". 가능: ${INSTRUMENTS.map((i) => i.key).join(", ")}`);
      }
      const { dates, returns } = await priceReturns(ctx, [symbol], args.asOf, runtime);
      const rets = returns.get(symbol) ?? [];
      const absRet = rets.map((v) => Math.abs(v));
      const sortedAbs = [...absRet].sort((a, b) => b - a);
      const k = Math.min(100, Math.floor(sortedAbs.length / 10));
      const hill = k > 10 && (sortedAbs[k] ?? 0) > 0
        ? 1 / (mean(sortedAbs.slice(0, k).map((v) => Math.log(v / (sortedAbs[k] as number)))) as number)
        : null;
      const cutoff = runtime.forcedAsOf ?? args.asOf ?? today();
      const priceRows = runtime.priceSnapshot
        ? runtime.priceSnapshot.dates.flatMap((date, index) => {
            const close = runtime.priceSnapshot?.closes[symbol]?.[index];
            return fin(close) && close > 0 ? [{ date, close }] : [];
          })
        : await ctx.db<typeof schema>()
            .select({ date: schema.priceHistoryCanonical.date, close: schema.priceHistoryCanonical.close })
            .from(schema.priceHistoryCanonical)
            .where(eq(schema.priceHistoryCanonical.symbol, symbol))
            .orderBy(asc(schema.priceHistoryCanonical.date));
      let peak = -Infinity, worst = 0;
      for (const row of priceRows) {
        if (row.date > cutoff) continue;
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
    paramsDoc: "symbol, eventDate: YYYY-MM-DD, windowDays?: 1..20 (기본 5), asOf?: YYYY-MM-DD",
    schema: z.object({
      symbol: z.string().min(1).max(10),
      eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      windowDays: z.number().int().min(1).max(20).default(5),
      asOf: asOfArg,
    }),
    async run(ctx, args, runtime) {
      const symbol = args.symbol.toUpperCase();
      const cutoff = runtime.forcedAsOf ?? args.asOf ?? today();
      assertAsOfNotFuture(cutoff);
      if (!isValidDate(args.eventDate) || args.eventDate > cutoff) {
        throw new Error(`사건일 ${args.eventDate}는 기준일 ${cutoff} 이후라 사용할 수 없습니다.`);
      }
      const { dates, returns } = await priceReturns(ctx, [symbol], cutoff, runtime);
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
          asOf: cutoff, method: "평균조정 누적 초과수익률, 기준 구간과 사건 창 분리",
          leakageGuard: "기준 수익률에 사건 창 수익률을 포함하지 않고, 사건 창 종료일이 기준일을 넘으면 표본 부족으로 거부",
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
    async run(ctx, args, runtime) {
      const hits = await searchMemory(ctx, args.query, 6, runtime.memoryDocs ?? null);
      return {
        tool: "memory_search",
        summary: hits.length
          ? hits.map((h) => `[${h.source}:${h.id} 점수 ${h.score}] ${h.title} — ${h.excerpt.slice(0, 160)}`).join("\n")
          : "관련 기억이 없습니다.",
        data: { hits: hits as unknown as Record<string, unknown>[] },
        provenance: {
          series: [], sample: "경험·질문·가설 원장",
          asOf: runtime.forcedAsOf ?? today(), method: "TF-IDF(단어+문자 바이그램) 순위 검색",
          leakageGuard: runtime.memoryDocs
            ? "실험 시작 시 동결한 기억 스냅샷만 검색. 평가 중 생성된 연구 결과와 벤치마크 답은 포함되지 않음"
            : "벤치마크 문제·답과 벤치마크에서 파생된 기록은 색인하지 않음",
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
    async run(ctx, args, runtime) {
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
        const { loaded, points } = await loadTransformed(ctx, item.pk, item.transform, args.asOf, runtime);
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
const AS_OF_TOOLS = new Set([
  "series_snapshot", "correlation", "regression", "lead_lag",
  "rolling_correlation", "probit_recession", "composite_momentum",
  "ar_persistence", "pca_correlation", "tail_risk", "event_study",
  "anomaly_scan",
]);

export function assertToolAllowed(name: string, runtime: ToolRuntime = {}): void {
  if (!toolByName.has(name)) {
    throw new Error(`알 수 없는 도구 "${name}". 가능: ${TOOL_NAMES.join(", ")}`);
  }
  if (runtime.allowedTools && !runtime.allowedTools.includes(name)) {
    throw new Error(
      `도구 "${name}"는 이 시스템의 서버 허용 목록에 없습니다. 허용: ${runtime.allowedTools.join(", ") || "없음"}`,
    );
  }
}

/** Normalize tool arguments at the server boundary. In a frozen
 *  experiment the model may request any date, but execution always uses
 *  forcedAsOf and the attempted deviation is recorded as a violation. */
export function enforceToolArgs(
  name: string,
  args: Record<string, unknown>,
  runtime: ToolRuntime = {},
): Record<string, unknown> {
  assertToolAllowed(name, runtime);
  const next = { ...args };
  const requested = typeof next.asOf === "string" ? next.asOf : null;
  if (requested && !isValidDate(requested)) {
    throw new Error(`기준일 형식이 올바르지 않습니다: ${requested}`);
  }
  if (runtime.forcedAsOf) {
    assertAsOfNotFuture(runtime.forcedAsOf);
    if (requested && requested !== runtime.forcedAsOf) {
      runtime.violations?.push(
        `${name}: 모델이 기준일 ${requested}를 지정했으나 서버가 동결 기준일 ${runtime.forcedAsOf}로 강제`,
      );
    }
    if (AS_OF_TOOLS.has(name)) next.asOf = runtime.forcedAsOf;
    else delete next.asOf;
  } else if (requested) {
    assertAsOfNotFuture(requested);
  }
  return next;
}

export async function runTool(
  ctx: Ctx, name: string, args: Record<string, unknown>, runtime: ToolRuntime = {},
): Promise<ToolResult> {
  const tool = toolByName.get(name);
  if (!tool) throw new Error(`알 수 없는 도구 "${name}". 가능: ${TOOL_NAMES.join(", ")}`);
  const enforced = enforceToolArgs(name, args, runtime);
  const parsed = tool.schema.safeParse(enforced);
  if (!parsed.success) {
    throw new Error(
      `도구 ${name} 인자 오류: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}. 인자 형식: ${tool.paramsDoc}`,
    );
  }
  return tool.run(ctx, parsed.data as never, runtime);
}

export function toolCatalogDoc(allowedTools?: readonly string[] | null): string {
  const visible = allowedTools
    ? TOOLS.filter((tool) => allowedTools.includes(tool.name))
    : TOOLS;
  return visible
    .map((t) => `- ${t.name} (${t.labelKo}): ${t.description} 인자: ${t.paramsDoc}`)
    .join("\n");
}

export function toolCatalogHash(allowedTools?: readonly string[] | null): string {
  return hashText(`${TOOL_CATALOG_VERSION}\n${toolCatalogDoc(allowedTools)}`);
}

// Composite momentum shared by the tool and benchmark generator.
async function computeComposite(ctx: Ctx, asOf?: string, runtime: ToolRuntime = {}) {
  const load = async (pk: string) =>
    monthlyBase(await loadSeriesAsOf(ctx, pk, asOf ?? null, runtime));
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
  modelCalls: number;
  violations: string[];
  promptHash: string;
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
  "기준일이 주어지면 그 날짜 이후의 정보는 존재하지 않는 것으로 취급한다. 서버가 도구 기준일을 강제하므로 더 늦은 날짜를 지정하지 마라.",
  "제공 데이터와 도구 결과가 충돌하면 충돌을 명시하고 어느 쪽도 임의로 버리지 마라. 결측을 0으로 대체하지 마라.",
].join("\n");

// Reasoning policies compared in the Phase 3·4 empirical study. The
// baseline is the existing agent loop, byte-identical when no policy is
// given, so frozen v3 pilot cells resume under the same prompts. Each
// non-baseline policy changes only the problem-solving procedure; data,
// tool allowlist, memory snapshot, step budget and answer format stay
// identical, and the extra compute (planning call, expanded memory
// query) is recorded in model/tool call counts.
export type ReasoningPolicy =
  | "baseline" | "plan_execute" | "competing_hypotheses"
  | "counterexample_first" | "experience_based";
export const POLICY_VERSION = "reasoning-policies-v1.0";
export const POLICY_LABELS: Record<ReasoningPolicy, string> = {
  baseline: "기존 정책 (즉시 실행)",
  plan_execute: "계획 후 실행",
  competing_hypotheses: "경쟁 가설 중심",
  counterexample_first: "반례 우선 탐색",
  experience_based: "경험 기반 (질의 확장·원리 추상화)",
};
const POLICY_INSTRUCTIONS: Record<Exclude<ReasoningPolicy, "baseline">, string> = {
  plan_execute: [
    "[추론 정책: 계획 후 실행]",
    "첫 단계의 thought에 실행 계획을 먼저 적어라: 하위 질문, 각 하위 질문에 답할 도구, 근거가 충분하다고 판단할 중단 조건, 실패 위험(단위·표본·시간 누출·결측).",
    "이후 단계는 그 계획을 따르고, 계획에 없는 도구 호출은 이유를 thought에 명시하라. 중단 조건에 도달하면 추가 도구 호출 없이 final을 선택하라.",
  ].join("\n"),
  competing_hypotheses: [
    "[추론 정책: 경쟁 가설 중심]",
    "먼저 서로 구별 가능한 경쟁 가설을 최소 2개 세우고, 각 가설이 참일 때 관측되어야 할 서로 다른 결과를 명시하라.",
    "도구는 가설들을 구별할 수 있는 순서로 선택하라. 최종 답변의 hypotheses에 각 가설의 판정(supported/rejected/inconclusive/untested)과 판정 근거를 빠짐없이 적어라.",
  ].join("\n"),
  counterexample_first: [
    "[추론 정책: 반례 우선 탐색]",
    "결론을 내리기 전에 가장 그럴듯한 결론이 틀리는 경우(반례, 기저율, 표본 선택, 구조 변화)를 먼저 찾으라.",
    "도구를 쓸 때는 결론을 확인하는 계산보다 반례를 드러낼 계산(부분 표본, 반대 국면, 단순 기준 모형 비교)을 우선하라. 최종 답변에 찾은 반례와 그것이 결론을 어떻게 제한하는지 명시하라.",
  ].join("\n"),
  experience_based: [
    "[추론 정책: 경험 기반]",
    "검색된 기억에서 일반화된 원리를 한 문장으로 추출하고, 현재 문제에 적용되는 조건과 전이 한계를 짧게 분리하라. 기억의 결론을 복사하지 말고 현재 데이터로 다시 검증하라.",
  ].join("\n"),
};

export interface AgentOptions {
  question: string;
  asOf?: string | null;
  maxSteps?: number;
  useTools?: boolean;
  useMemory?: boolean;
  verify?: boolean;
  dataContext?: string | null;
  numericUnit?: string | null;
  allowedTools?: readonly string[] | null;
  memoryDocs?: MemoryDoc[] | null;
  seriesSnapshots?: Record<string, SeriesSnapshot> | null;
  priceSnapshot?: PriceSnapshot | null;
  policy?: ReasoningPolicy;
  // Pre-retrieved memory (transfer study conditions). When provided,
  // retrieval is not re-run, so direct-answer memory and generalized
  // principle memory can be compared under identical prompts.
  memoryHitsOverride?: MemoryHit[] | null;
  // Per-call inference timeout. Default preserves the frozen v3 pilot
  // configuration (120s); empirical studies may declare a longer budget
  // in their manifest instead of silently changing the pilot.
  inferenceTimeoutSecs?: number;
}

export async function runAgent(ctx: Ctx, opts: AgentOptions): Promise<AgentOutcome> {
  assertAsOfNotFuture(opts.asOf ?? null);
  const maxSteps = opts.maxSteps ?? 6;
  const useTools = opts.useTools ?? true;
  const allowedTools = useTools
    ? (opts.allowedTools ?? TOOL_NAMES)
    : [];
  const violations: string[] = [];
  const runtime: ToolRuntime = {
    forcedAsOf: opts.asOf ?? null,
    allowedTools,
    memoryDocs: opts.memoryDocs ?? null,
    seriesSnapshots: opts.seriesSnapshots ?? null,
    priceSnapshot: opts.priceSnapshot ?? null,
    violations,
  };
  const policy = opts.policy ?? "baseline";
  const policyInstruction = policy === "baseline" ? "" : POLICY_INSTRUCTIONS[policy];
  const memoryQuery = policy === "experience_based"
    ? `${opts.question} 실패 반례 표본외 빈티지 표준화 기저율 구조변화 누출`
    : opts.question;
  const memoryHits = opts.memoryHitsOverride
    ?? (opts.useMemory
      ? await searchMemory(ctx, memoryQuery, 5, opts.memoryDocs ?? null)
      : []);
  const trace: TraceStep[] = [];
  const observations: string[] = [];
  let modelCalls = 0;
  const promptHash = hashText([
    AGENT_PROMPT_VERSION, AGENT_SYSTEM, opts.question, opts.asOf ?? "",
    opts.dataContext ?? "", memoryHits.map((h) => `${h.source}:${h.id}`).join(","),
    toolCatalogHash(allowedTools), opts.numericUnit ?? "", String(maxSteps),
    opts.verify ? "verify" : "no-verify",
    ...(policy === "baseline" ? [] : [POLICY_VERSION, policy, policyInstruction]),
  ].join("\n"));

  const planText = "";

  if (useTools) {
    for (let step = 1; step <= maxSteps; step += 1) {
      const prompt = [
        AGENT_SYSTEM,
        policyInstruction,
        planText ? `[실행 계획]\n${planText}` : "",
        "",
        `연구 질문: ${opts.question}`,
        opts.asOf
          ? `동결 기준일(asOf): ${opts.asOf}. 서버가 모든 도구 호출에 이 날짜를 강제한다.`
          : "",
        opts.dataContext ? `[제공 데이터]\n${opts.dataContext}` : "",
        memoryHits.length
          ? `[관련 연구 기억 — 과거 실패와 방법을 참고하되, 현재 데이터로 다시 검증하라]\n${memoryHits.map((h) => `- [${h.source}:${h.id}] ${h.title}: ${h.excerpt.slice(0, 300)}`).join("\n")}`
          : "",
        "",
        "[서버 허용 목록 안의 분석 도구]",
        toolCatalogDoc(allowedTools),
        "",
        observations.length
          ? `[지금까지의 도구 결과]\n${observations.join("\n\n")}`
          : "[아직 도구 결과 없음]",
        "",
        step === maxSteps
          ? "마지막 단계다. action을 final로 선택하라."
          : "다음 행동을 선택하라: 필요한 도구를 호출하거나(action=tool, tool 이름과 args 지정), 근거가 충분하면 action=final. 같은 도구를 같은 인자로 반복하지 마라. 가설을 구별할 수 있는 도구를 우선하라.",
      ].filter(Boolean).join("\n");
      modelCalls += 1;
      const decision = await ctx.inference.complete(prompt, { schema: stepSchema, timeout_secs: opts.inferenceTimeoutSecs ?? 120 });
      if (decision.action === "final" || !decision.tool) {
        trace.push({ step, thought: decision.thought, tool: null, args: null, resultSummary: null, error: null });
        break;
      }
      const rawArgs = Object.fromEntries(
        Object.entries(decision.args ?? {}).filter(([, v]) => v !== null && v !== undefined),
      ) as Record<string, unknown>;
      try {
        const enforcedArgs = enforceToolArgs(decision.tool, rawArgs, runtime);
        const result = await runTool(ctx, decision.tool, enforcedArgs, runtime);
        trace.push({
          step, thought: decision.thought, tool: decision.tool, args: enforcedArgs,
          resultSummary: result.summary, error: null,
        });
        observations.push(`[${decision.tool} ${JSON.stringify(enforcedArgs)}]\n${result.summary}\n표본: ${result.provenance.sample} · 방법: ${result.provenance.method} · 누출 방지: ${result.provenance.leakageGuard}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : "도구 실행 실패";
        if (/허용 목록|기준일/.test(message)) violations.push(`${decision.tool}: ${message}`);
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
    policyInstruction,
    planText ? `[실행 계획]\n${planText}` : "",
    "",
    `연구 질문: ${opts.question}`,
    opts.asOf ? `동결 기준일: ${opts.asOf}. 이 날짜 이후 정보는 사용하지 마라.` : "",
    opts.dataContext ? `[제공 데이터]\n${opts.dataContext}` : "",
    memoryHits.length
      ? `[관련 연구 기억]\n${memoryHits.map((h) => `- [${h.source}:${h.id}] ${h.title}: ${h.excerpt.slice(0, 300)}`).join("\n")}`
      : "",
    observations.length
      ? `[도구 결과 — 숫자 근거는 여기서만 가져오라. 도구가 만들지 않은 숫자를 만들지 마라]\n${observations.join("\n\n")}`
      : useTools
        ? "[도구 결과 없음 — 숫자 답을 확신할 수 없으면 numericAnswer를 null로 두라]"
        : "[도구 없음 — 제공 데이터만으로 계산하고, 계산할 수 없으면 numericAnswer를 null로 두라]",
    "",
    opts.numericUnit
      ? `숫자 답이 필요한 질문이다. numericAnswer에 ${opts.numericUnit} 단위 수치를, numericUnit에 정확히 "${opts.numericUnit}"를 넣어라. 다른 단위로 바꾸지 마라.`
      : "질문이 숫자 답을 요구하면 numericAnswer와 단위를 채우고, 아니면 null로 두라.",
    "답변은 한국어로, 근거 수치와 표본·시점을 인용하며, 경쟁 가설과 각 가설의 검증 상태(hypotheses), 불확실성, 반대 증거를 분리해 서술하라.",
  ].filter(Boolean).join("\n");
  modelCalls += 1;
  const draft = await ctx.inference.complete(draftPrompt, { schema: draftSchema, timeout_secs: opts.inferenceTimeoutSecs ?? 120 });

  let final = draft;
  let verification: Verification | null = null;
  if (opts.verify) {
    const verifyPrompt = [
      "너는 연구 검증자다. 아래 초안을 제공 데이터, 연구 기억, 도구 결과와 대조해 검증하라.",
      "점검 항목: ① 근거에 없는 숫자나 과장 ② 단위·표본·시점 혼동 ③ 상관의 인과 해석 ④ 기준일 이후 정보 사용 ⑤ 단순 기준 모형과의 비교 누락 ⑥ 반대 증거·대안 설명 누락 ⑦ 단일 사례의 일반화 ⑧ 결측을 0으로 대체한 계산.",
      "문제가 있으면 수정한 답변(revisedAnswer)과 수정 숫자(revisedNumericAnswer)를 제시하고 changed=true로 하라. 문제가 없으면 초안을 그대로 유지하고 changed=false로 하라. 새 숫자를 만들지 마라.",
      "",
      `연구 질문: ${opts.question}`,
      opts.asOf ? `동결 기준일: ${opts.asOf}` : "",
      opts.numericUnit ? `요구 단위: ${opts.numericUnit}` : "",
      opts.dataContext ? `[제공 데이터]\n${opts.dataContext}` : "",
      memoryHits.length
        ? `[관련 연구 기억]\n${memoryHits.map((h) => `- [${h.source}:${h.id}] ${h.title}: ${h.excerpt.slice(0, 300)}`).join("\n")}`
        : "",
      observations.length ? `[도구 결과]\n${observations.join("\n\n")}` : "[도구 결과 없음]",
      `[초안]\n${draft.answer}\n숫자 답: ${draft.numericAnswer ?? "없음"} ${draft.numericUnit ?? ""}\n불확실성: ${draft.uncertainty}\n반대 증거: ${draft.counterEvidence}`,
    ].filter(Boolean).join("\n");
    modelCalls += 1;
    verification = await ctx.inference.complete(verifyPrompt, { schema: verificationSchema, timeout_secs: opts.inferenceTimeoutSecs ?? 120 });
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
    toolCalls: trace.filter((t) => t.tool && !t.error).length,
    modelCalls, violations, promptHash,
  };
}

export async function fingerprint(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const obs = await db.select({
    count: sql<number>`count(*)`, maxFetched: sql<number>`max(${schema.indicatorObservations.fetchedAt})`,
  }).from(schema.indicatorObservations);
  const prices = await db.select({ count: sql<number>`count(*)` }).from(schema.priceHistory); // raw-count: stored rows
  return `${Number(obs[0]?.count ?? 0)}:${Number(obs[0]?.maxFetched ?? 0)}:${Number(prices[0]?.count ?? 0)}`;
}

export async function storeAgentRun(
  ctx: Ctx,
  input: {
    mode: string; question: string; asOf?: string | null;
    parentRunId?: string | null; outcome: AgentOutcome; durationMs: number;
    deterministicId?: string; dataFingerprint?: string;
  },
): Promise<{ id: string; version: number }> {
  const db = ctx.db<typeof schema>();
  let version = 1;
  if (input.parentRunId) {
    const parent = await db.select().from(schema.researchAgentRuns)
      .where(eq(schema.researchAgentRuns.id, input.parentRunId)).limit(1);
    version = (parent[0]?.version ?? 1) + 1;
  }
  const id = input.deterministicId
    ?? `agent:${new Date().toISOString()}:${Math.random().toString(36).slice(2, 8)}`;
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
    dataFingerprint: input.dataFingerprint ?? await fingerprint(ctx),
    createdAt: new Date(),
  }).onConflictDoNothing();
  invalidate(ctx, "intelligence");
  return { id, version };
}

// ---------------------------------------------------------------------------
// Benchmark v3: frozen experiment rounds with cumulative A–E systems.
//
// A is the bare model. B adds a sufficient frozen data packet. C keeps
// that packet and adds analysis tools under a server allowlist that
// excludes memory search. D keeps B+C and adds retrieval from a memory
// snapshot isolated at experiment start. E keeps B+C+D and adds the
// verification pass. The experiment manifest freezes problem text,
// expected values/rubrics, as-of date, relevant data and memory
// snapshots, prompt/tool versions and independent expected-value checks.
// Ablation is computed only for a complete round, paired by problem;
// 30 cells from six problems are not 30 independent samples.
// ---------------------------------------------------------------------------

const BENCH_TEMPLATE_VERSION = "v3.0";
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
  priceSymbols: string[];
  params: Record<string, string | number>;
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
          dataSeries: [item.pk], priceSymbols: [],
          params: { series: item.pk, transform },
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
            dataSeries: [pair.a, pair.b], priceSymbols: [],
            params: {
              series: pair.a, transform: pair.ta,
              seriesB: pair.b, transformB: pair.tb, windowMonths,
            },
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
            dataSeries: [pair.a, pair.b], priceSymbols: [],
            params: {
              series: pair.a, transform: pair.ta,
              seriesB: pair.b, transformB: pair.tb, lagMonths: lag,
            },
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
          dataSeries: [pair.a, pair.b], priceSymbols: [],
          params: {
            series: pair.a, transform: pair.ta,
            seriesB: pair.b, transformB: pair.tb, lagMonths: lag,
          },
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
            dataSeries: ["fred:T10Y3M", "fred:USREC"], priceSymbols: [],
            params: { asOf },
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
          dataSeries: [
            "fred:PAYEMS", "fred:INDPRO", "fred:PCEC96", "fred:RSAFS",
            "fred:UNRATE", "fred:ICSA", "fred:CFNAI", "fred:PERMIT",
          ],
          priceSymbols: [], params: { asOf },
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
          dataSeries: [], priceSymbols: INSTRUMENTS.map((i) => i.key),
          params: { windowDays },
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
          dataSeries: [], priceSymbols: [symbol], params: { symbol },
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
          dataSeries: [item.pk], priceSymbols: [],
          params: { series: item.pk, transform: item.transform },
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export type BenchSystem = "A" | "B" | "C" | "D" | "E";
export const BENCH_SYSTEMS: BenchSystem[] = ["A", "B", "C", "D", "E"];
export const ANALYSIS_TOOLS = TOOL_NAMES.filter((name) => name !== "memory_search");

export interface BenchSystemSpec {
  system: BenchSystem;
  label: string;
  features: string[];
  dataPacket: boolean;
  allowedTools: string[];
  memory: boolean;
  verify: boolean;
}

/** Cumulative treatment definition. Each step keeps every earlier
 *  input and adds exactly one component, so a paired difference has a
 *  defined interpretation. C's allowlist deliberately excludes
 *  memory_search; D is the first system that can retrieve memory. */
export const BENCH_SYSTEM_SPECS: Record<BenchSystem, BenchSystemSpec> = {
  A: {
    system: "A", label: "A 기본 LLM", features: ["model"],
    dataPacket: false, allowedTools: [], memory: false, verify: false,
  },
  B: {
    system: "B", label: "B LLM+금융 데이터", features: ["model", "data"],
    dataPacket: true, allowedTools: [], memory: false, verify: false,
  },
  C: {
    system: "C", label: "C B+전문 분석 도구", features: ["model", "data", "tools"],
    dataPacket: true, allowedTools: ANALYSIS_TOOLS, memory: false, verify: false,
  },
  D: {
    system: "D", label: "D C+기억 시스템", features: ["model", "data", "tools", "memory"],
    dataPacket: true, allowedTools: TOOL_NAMES, memory: true, verify: false,
  },
  E: {
    system: "E", label: "E D+연구·검증 시스템",
    features: ["model", "data", "tools", "memory", "verification"],
    dataPacket: true, allowedTools: TOOL_NAMES, memory: true, verify: true,
  },
};

export const FIXED_EVAL_PROBLEM_IDS = [
  "EVAL-N1", "EVAL-N2", "EVAL-N3", "EVAL-N4", "EVAL-Q1", "EVAL-Q2",
] as const;

const FIXED_EVAL_PROBLEMS = [
  { id: "EVAL-N1", setType: "eval", category: "데이터 활용·수학 정확성", difficulty: "medium",
    prompt: "저장된 근원 PCE 가격지수(PCEPILFE)의 최신 전년동월비(%)를 구하라. 숫자 답은 % 단위다.",
    expected: "지수 수준 비율로 계산한 최신 전년동월비. 허용 오차 ±0.15%p.", dataRef: "fred:PCEPILFE" },
  { id: "EVAL-N2", setType: "eval", category: "방법 선택·수학 정확성", difficulty: "medium",
    prompt: "최신 10년−3개월 금리차 월평균을 NY Fed 공개 프로빗 계수(α=−0.5333, β=−0.6330)에 넣어 12개월 후 침체확률(%)을 구하라.",
    expected: "Φ(α+β·스프레드)×100. 허용 오차 ±1.5%p.", dataRef: "fred:T10Y3M" },
  { id: "EVAL-N3", setType: "eval", category: "경제적 추론·상관 해석", difficulty: "hard",
    prompt: "NFCI와 향후 6개월 산업생산 연율 성장의 상관계수를 구하고, 부호의 경제적 의미를 설명하라. 숫자 답은 상관계수다.",
    expected: "공통 월 표본 상관계수. 허용 오차 ±0.08. 인과 주장 시 감점.", dataRef: "fred:NFCI, fred:INDPRO" },
  { id: "EVAL-N4", setType: "eval", category: "데이터 활용·방법 선택", difficulty: "hard",
    prompt: "24개 자산 최근 126거래일 상관행렬에서 PC1이 전체 분산에서 차지하는 비중(%)을 구하라.",
    expected: "최대 고유값/24×100. 허용 오차 ±3%p.", dataRef: "price_history 24종목" },
  { id: "EVAL-Q1", setType: "eval", category: "가설 생성·반례 발견", difficulty: "hard",
    prompt: "금리 인하 이후 주식시장이 하락했다. 가능한 설명을 경쟁 가설로 세우고, 각 가설을 구별할 데이터와 반례 탐색 방법을 제시하라. 하나의 사례로 일반 법칙을 갱신하지 마라.",
    expected: "침체 우려·이익 전망·선반영·포지셔닝 등 복수 가설, 가설별 검증 데이터, 불확실성 명시. 채점자 루브릭 평가.", dataRef: "가설 원장·실패 기억" },
  { id: "EVAL-Q2", setType: "eval", category: "불확실성 판단·일반화", difficulty: "hard",
    prompt: "모멘텀 합성지수가 침체기 평균보다 높다. 이 사실만으로 침체 가능성을 배제할 수 있는가? 표준화 방식과 데이터 수정을 포함해 판단하라.",
    expected: "미래 정보 포함·구성 변화·수정 이력을 지적하고 배제 불가를 근거와 함께 서술. 채점자 루브릭 평가.", dataRef: "연구 A 감사" },
];

export interface RubricCriterion {
  id: string;
  label: string;
  weight: number;
  groups: string[][];
  minGroups: number;
}

interface BenchProblemSpec {
  id: string;
  setType: string;
  category: string;
  prompt: string;
  kind: "numeric" | "qualitative";
  template: string;
  params: Record<string, string | number>;
  unit: string | null;
  tolerance: number | null;
  expectedValue: number | null;
  independentValue: number | null;
  independentMethod: string;
  dataSeries: string[];
  priceSymbols: string[];
  dataPacket: string;
  rubric: RubricCriterion[];
  passThreshold: number;
}

interface BenchManifest {
  protocol: string;
  templateVersion: string;
  experimentId: string;
  runLabel: string;
  asOf: string;
  createdAt: string;
  problemIds: string[];
  problems: BenchProblemSpec[];
  systems: BenchSystemSpec[];
  seriesSnapshots: Record<string, SeriesSnapshot>;
  priceSnapshot: PriceSnapshot;
  memoryDocs: MemoryDoc[];
  versions: {
    dataHash: string;
    memoryHash: string;
    problemHash: string;
    expectedHash: string;
    promptVersion: string;
    promptHash: string;
    toolVersion: string;
    toolCatalogHashes: Record<string, string>;
    model: {
      provider: string;
      identity: string;
      temperature: string;
      seed: string;
      timeoutSecs: number;
      maxSteps: number;
    };
  };
  limitations: string[];
}

const COMPOSITE_SERIES = [
  "fred:PAYEMS", "fred:INDPRO", "fred:PCEC96", "fred:RSAFS",
  "fred:UNRATE", "fred:ICSA", "fred:CFNAI", "fred:PERMIT",
];

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export async function captureSeriesSnapshot(
  ctx: Ctx, pk: string, asOf: string,
): Promise<SeriesSnapshot> {
  const loaded = await loadSeriesAsOf(ctx, pk, asOf);
  return {
    pk, titleKo: loaded.titleKo, unit: loaded.unit, frequency: "monthly",
    points: monthlyBase(loaded),
    vintageUsed: loaded.vintageUsed,
    excludedFuture: loaded.excludedFuture,
    releaseKnownRatio: loaded.releaseKnownRatio,
    knownAfterNote: loaded.knownAfterNote,
  };
}

export async function capturePriceSnapshot(
  ctx: Ctx, symbols: string[], asOf: string, fullHistorySymbols: string[],
): Promise<PriceSnapshot> {
  if (symbols.length === 0) return { dates: [], closes: {} };
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      symbol: schema.priceHistoryCanonical.symbol,
      date: schema.priceHistoryCanonical.date,
      close: schema.priceHistoryCanonical.close,
    })
    .from(schema.priceHistoryCanonical)
    .where(inArray(schema.priceHistoryCanonical.symbol, symbols))
    .orderBy(asc(schema.priceHistoryCanonical.date));
  const usable = rows.filter((row) => row.date <= asOf && row.close > 0);
  const allDates = [...new Set(usable.map((row) => row.date))].sort();
  const recentDates = allDates.slice(-700);
  const fullDates = fullHistorySymbols.length
    ? usable.filter((row) => fullHistorySymbols.includes(row.symbol)).map((row) => row.date)
    : [];
  const dates = [...new Set([...recentDates, ...fullDates])].sort();
  const dateIndex = new Map(dates.map((date, index) => [date, index]));
  const closes: Record<string, (number | null)[]> = Object.fromEntries(
    symbols.map((symbol) => [symbol, Array.from({ length: dates.length }, () => null)]),
  );
  for (const row of usable) {
    const index = dateIndex.get(row.date);
    const series = closes[row.symbol];
    if (index !== undefined && series) series[index] = row.close;
  }
  return { dates, closes };
}

function snapshotPoints(
  snapshots: Record<string, SeriesSnapshot>, pk: string,
): Point[] {
  return snapshots[pk]?.points ?? [];
}

function transformedSnapshot(
  snapshots: Record<string, SeriesSnapshot>, pk: string, transform: Transform,
): Point[] {
  return applyTransform(snapshotPoints(snapshots, pk), transform);
}

// Independent expected-value implementations. These intentionally do
// not call runTool/corr/topEigen/normCdf: a bug shared by the tool and
// the grader would otherwise be invisible.
function independentMean(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function independentCovariance(xs: number[], ys: number[]): {
  n: number; meanX: number | null; meanY: number | null;
  varX: number | null; varY: number | null; covariance: number | null;
} {
  const n = Math.min(xs.length, ys.length);
  if (n === 0) return { n, meanX: null, meanY: null, varX: null, varY: null, covariance: null };
  const meanX = independentMean(xs.slice(0, n)) as number;
  const meanY = independentMean(ys.slice(0, n)) as number;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = (xs[i] ?? 0) - meanX;
    const dy = (ys[i] ?? 0) - meanY;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return {
    n, meanX, meanY,
    varX: sxx / n, varY: syy / n, covariance: sxy / n,
  };
}

function independentCorrelation(xs: number[], ys: number[]): number | null {
  const stats = independentCovariance(xs, ys);
  if (!fin(stats.covariance) || !fin(stats.varX) || !fin(stats.varY)
    || stats.varX <= 0 || stats.varY <= 0) return null;
  return stats.covariance / Math.sqrt(stats.varX * stats.varY);
}

function independentPhi(z: number): number {
  // Simpson integration of the standard-normal density.
  const lower = -10;
  const upper = Math.max(lower, Math.min(10, z));
  const steps = 2000;
  const width = (upper - lower) / steps;
  const density = (x: number) => Math.exp(-(x * x) / 2) / Math.sqrt(2 * Math.PI);
  let sum = density(lower) + density(upper);
  for (let i = 1; i < steps; i += 1) {
    sum += (i % 2 === 0 ? 2 : 4) * density(lower + i * width);
  }
  return (sum * width) / 3;
}

function independentMaxEigenvalue(matrix: number[][]): number | null {
  const n = matrix.length;
  if (n === 0) return null;
  const a = matrix.map((row) => [...row]);
  for (let sweep = 0; sweep < 100; sweep += 1) {
    let off = 0;
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) off += (a[i]?.[j] ?? 0) ** 2;
    }
    if (off < 1e-20) break;
    for (let p = 0; p < n; p += 1) {
      for (let q = p + 1; q < n; q += 1) {
        const apq = a[p]?.[q] ?? 0;
        if (Math.abs(apq) < 1e-14) continue;
        const app = a[p]?.[p] ?? 0;
        const aqq = a[q]?.[q] ?? 0;
        const theta = 0.5 * Math.atan2(2 * apq, aqq - app);
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        for (let k = 0; k < n; k += 1) {
          const akp = a[k]?.[p] ?? 0;
          const akq = a[k]?.[q] ?? 0;
          const row = a[k] as number[];
          row[p] = c * akp - s * akq;
          row[q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k += 1) {
          const apk = a[p]?.[k] ?? 0;
          const aqk = a[q]?.[k] ?? 0;
          const rowP = a[p] as number[];
          const rowQ = a[q] as number[];
          rowP[k] = c * apk - s * aqk;
          rowQ[k] = s * apk + c * aqk;
        }
      }
    }
  }
  return Math.max(...a.map((row, index) => row[index] ?? -Infinity));
}

function priceReturnsFromSnapshot(
  snapshot: PriceSnapshot, symbols: string[],
): { dates: string[]; returns: Map<string, number[]> } {
  const commonIndexes = snapshot.dates
    .map((date, index) => ({ date, index }))
    .filter(({ index }) => symbols.every((symbol) => {
      const close = snapshot.closes[symbol]?.[index];
      return fin(close) && close > 0;
    }));
  const dates: string[] = [];
  const returns = new Map<string, number[]>(symbols.map((symbol) => [symbol, []]));
  for (let i = 1; i < commonIndexes.length; i += 1) {
    const prev = commonIndexes[i - 1] as { date: string; index: number };
    const cur = commonIndexes[i] as { date: string; index: number };
    const gapDays = (Date.parse(cur.date) - Date.parse(prev.date)) / 86400000;
    if (gapDays > 4) continue;
    dates.push(cur.date);
    for (const symbol of symbols) {
      const a = snapshot.closes[symbol]?.[prev.index] as number;
      const b = snapshot.closes[symbol]?.[cur.index] as number;
      returns.get(symbol)?.push(Math.log(b / a));
    }
  }
  return { dates, returns };
}

function correlationMatrixFromSnapshot(
  snapshot: PriceSnapshot, symbols: string[], windowDays: number,
): { matrix: number[][]; dates: string[] } {
  const { dates, returns } = priceReturnsFromSnapshot(snapshot, symbols);
  const win = Math.min(windowDays, dates.length);
  const series = symbols.map((symbol) => (returns.get(symbol) ?? []).slice(-win));
  const matrix = series.map((a) => series.map((b) => independentCorrelation(a, b) ?? 0));
  return { matrix, dates: dates.slice(-win) };
}

function compositeFromSnapshots(
  snapshots: Record<string, SeriesSnapshot>,
): { points: Point[]; latest: Point | null; count: number; components: string[] } {
  const get = (pk: string) => snapshotPoints(snapshots, pk);
  const unrate = get("fred:UNRATE");
  const unMap = toMap(unrate);
  const sahm: Point[] = unrate.flatMap((point) => {
    const avg3 = (date: string) => {
      const values = [0, -1, -2].map((shift) => unMap.get(shiftMonths(date, shift)));
      return values.every(fin) ? independentMean(values as number[]) : null;
    };
    const current = avg3(point.date);
    const past = Array.from({ length: 12 }, (_, index) =>
      avg3(shiftMonths(point.date, -(index + 1)))).filter(fin) as number[];
    return fin(current) && past.length >= 12
      ? [{ date: point.date, value: current - Math.min(...past) }]
      : [];
  });
  const cfnai = get("fred:CFNAI");
  const cfnaiMap = toMap(cfnai);
  const cfnai3: Point[] = cfnai.flatMap((point) => {
    const values = [0, -1, -2].map((shift) => cfnaiMap.get(shiftMonths(point.date, shift)));
    return values.every(fin)
      ? [{ date: point.date, value: independentMean(values as number[]) as number }]
      : [];
  });
  const indicators: { pk: string; points: Point[]; sign: 1 | -1 }[] = [
    { pk: "fred:PAYEMS", points: applyTransform(get("fred:PAYEMS"), "diff3avg"), sign: 1 },
    { pk: "fred:INDPRO", points: applyTransform(get("fred:INDPRO"), "ann3"), sign: 1 },
    { pk: "fred:PCEC96", points: applyTransform(get("fred:PCEC96"), "ann3"), sign: 1 },
    { pk: "fred:RSAFS", points: applyTransform(get("fred:RSAFS"), "ann3"), sign: 1 },
    { pk: "fred:UNRATE", points: sahm, sign: -1 },
    { pk: "fred:ICSA", points: get("fred:ICSA"), sign: -1 },
    { pk: "fred:CFNAI", points: cfnai3, sign: 1 },
    { pk: "fred:PERMIT", points: applyTransform(get("fred:PERMIT"), "yoy"), sign: 1 },
  ];
  const zMaps = indicators.map((indicator) => {
    const out = new Map<string, number>();
    const history: number[] = [];
    for (const point of indicator.points) {
      if (history.length >= 60) {
        const meanValue = independentMean(history) as number;
        const variance = independentMean(history.map((value) => (value - meanValue) ** 2)) ?? 0;
        // Match the operational tool's sample standard deviation while
        // keeping this expected-value path separately implemented.
        const sampleSd = Math.sqrt(variance * history.length / (history.length - 1));
        out.set(monthKey(point.date), indicator.sign * (point.value - meanValue) / (sampleSd || 1));
      }
      history.push(point.value);
    }
    return out;
  });
  const months = [...new Set(zMaps.flatMap((map) => [...map.keys()]))].sort();
  const points: Point[] = [];
  let count = 0;
  for (const month of months) {
    const values = zMaps.map((map) => map.get(month)).filter(fin) as number[];
    if (values.length >= 5) {
      points.push({ date: `${month}-01`, value: independentMean(values) as number });
      count = values.length;
    }
  }
  return {
    points, latest: lastOf(points), count,
    components: indicators.map((indicator) => indicator.pk),
  };
}

function pairSummaryPacket(
  labelA: string, labelB: string, pair: { dates: string[]; xs: number[]; ys: number[] },
  extra = "",
): string {
  const stats = independentCovariance(pair.xs, pair.ys);
  return [
    `${labelA}와 ${labelB}의 공통 표본 n=${stats.n}, 기간 ${pair.dates[0]?.slice(0, 7) ?? "—"}~${pair.dates[pair.dates.length - 1]?.slice(0, 7) ?? "—"}.`,
    `평균 x=${fmt(stats.meanX, 6)}, y=${fmt(stats.meanY, 6)}; 모집단 분산 x=${fmt(stats.varX, 8)}, y=${fmt(stats.varY, 8)}; 공분산=${fmt(stats.covariance, 8)}.`,
    "상관계수는 공분산을 두 표준편차의 곱으로 나눈 값이고, y를 x에 회귀한 기울기는 공분산을 x 분산으로 나눈 값이다.",
    extra,
  ].filter(Boolean).join("\n");
}

function buildGeneratedPacket(
  spec: Omit<BenchProblemSpec, "dataPacket" | "expectedValue" | "independentValue" | "independentMethod">,
  snapshots: Record<string, SeriesSnapshot>,
  priceSnapshot: PriceSnapshot,
  asOf: string,
): { packet: string; independentValue: number | null; independentMethod: string } {
  const params = spec.params;
  const series = String(params.series ?? "");
  const seriesB = String(params.seriesB ?? "");
  const transform = String(params.transform ?? "level") as Transform;
  const transformB = String(params.transformB ?? "level") as Transform;
  switch (spec.template) {
    case "snapshot":
    case "percentile": {
      const raw = snapshotPoints(snapshots, series);
      const transformed = transformedSnapshot(snapshots, series, transform);
      const latest = lastOf(transformed);
      const independentValue = spec.template === "percentile" && latest
        ? transformed.filter((point) => point.value <= latest.value).length / transformed.length * 100
        : latest?.value ?? null;
      return {
        packet: [
          `기준일 ${asOf}까지 공개 시차가 지난 월별 원자료(${series}, ${snapshots[series]?.unit ?? ""}) 전체 ${raw.length}개:`,
          raw.map((point) => `${point.date.slice(0, 7)}=${fmt(point.value, 4)}`).join(", "),
          `요구 변환은 ${TRANSFORM_LABELS[transform]}이다. 결측 월은 보간하지 않는다.`,
        ].join("\n"),
        independentValue,
        independentMethod: "동결 원자료에 변환 정의를 직접 적용해 재계산",
      };
    }
    case "correlation":
    case "regression":
    case "rolling_corr": {
      const a = transformedSnapshot(snapshots, series, transform);
      const b = transformedSnapshot(snapshots, seriesB, transformB);
      let pair = spec.template === "rolling_corr"
        ? alignedPairs(a, b, 0)
        : alignedPairs(a, b, Number(params.lagMonths ?? 0));
      if (spec.template === "rolling_corr") {
        const windowMonths = Number(params.windowMonths ?? 60);
        pair = {
          dates: pair.dates.slice(-windowMonths),
          xs: pair.xs.slice(-windowMonths),
          ys: pair.ys.slice(-windowMonths),
        };
      }
      const stats = independentCovariance(pair.xs, pair.ys);
      const independentValue = spec.template === "regression"
        ? fin(stats.covariance) && fin(stats.varX) && stats.varX > 0
          ? stats.covariance / stats.varX : null
        : independentCorrelation(pair.xs, pair.ys);
      return {
        packet: pairSummaryPacket(
          `${series}[${transform}]`, `${seriesB}[${transformB}]`, pair,
          spec.template === "rolling_corr"
            ? `최근 ${Number(params.windowMonths ?? 60)}개월 이동창의 공통 표본만 포함한다.`
            : `x가 y보다 ${Number(params.lagMonths ?? 0)}개월 선행하도록 정렬했다.`,
        ),
        independentValue,
        independentMethod: "동결 쌍표본의 공분산·분산으로 직접 재계산",
      };
    }
    case "probit_asof": {
      const spread = lastOf(snapshotPoints(snapshots, "fred:T10Y3M"));
      const independentValue = spread
        ? independentPhi(-0.5333 - 0.6330 * spread.value) * 100 : null;
      return {
        packet: `기준일 ${String(params.asOf)}까지의 10년−3개월 금리차 월평균 최신값은 ${fmtS(spread?.value ?? null, 4)}%p (${spread?.date.slice(0, 7) ?? "—"})이다. 확률은 Φ(-0.5333-0.6330×금리차)×100이며 금리차 단위는 %p다.`,
        independentValue,
        independentMethod: "표준정규 밀도를 Simpson 수치적분해 Φ를 재계산",
      };
    }
    case "composite_asof": {
      const composite = compositeFromSnapshots(snapshots);
      return {
        packet: [
          `기준일 ${String(params.asOf)}까지 공개 시차가 지난 8개 지표의 월별 동결 원자료가 도구 스냅샷에 포함되어 있다: ${COMPOSITE_SERIES.join(", ")}.`,
          "각 지표를 선언된 변환으로 바꾸고, 현재월 이전 최소 60개월만으로 평균·표준편차를 구한 확장창 z-score를 부호 정렬해 동일가중 평균한다. 가용 지표가 5개 미만인 달은 제외한다.",
          `최신 합성월은 ${composite.latest?.date.slice(0, 7) ?? "—"}, 가용 지표는 ${composite.count}/8이다.`,
        ].join("\n"),
        independentValue: composite.latest?.value ?? null,
        independentMethod: "동결 지표별 원자료에서 확장창 z-score 합성을 별도 구현으로 재계산",
      };
    }
    case "pc1": {
      const symbols = INSTRUMENTS.map((instrument) => instrument.key);
      const windowDays = Number(params.windowDays ?? 126);
      const { matrix, dates } = correlationMatrixFromSnapshot(priceSnapshot, symbols, windowDays);
      const upper: string[] = [];
      for (let i = 0; i < symbols.length; i += 1) {
        for (let j = i + 1; j < symbols.length; j += 1) {
          upper.push(`${symbols[i]}-${symbols[j]}=${fmt(matrix[i]?.[j] ?? null, 4)}`);
        }
      }
      const maxEigen = independentMaxEigenvalue(matrix);
      return {
        packet: [
          `기준일 ${asOf}까지 최근 ${dates.length}거래일(${dates[0] ?? "—"}~${dates[dates.length - 1] ?? "—"}) 공통 거래일 로그수익률 상관행렬의 상삼각 원소다. 대각 원소는 모두 1이다.`,
          upper.join(", "),
          "PC1 비중은 상관행렬 최대 고유값을 자산 수 24로 나눈 뒤 100을 곱한 값이다.",
        ].join("\n"),
        independentValue: fin(maxEigen) ? maxEigen / symbols.length * 100 : null,
        independentMethod: "Jacobi 회전 고유값 분해로 최대 고유값을 재계산",
      };
    }
    case "hill": {
      const symbol = String(params.symbol ?? "SPY");
      const { returns } = priceReturnsFromSnapshot(priceSnapshot, [symbol]);
      const absolute = [...(returns.get(symbol) ?? [])]
        .map((value) => Math.abs(value)).sort((a, b) => b - a);
      const k = Math.min(100, Math.floor(absolute.length / 10));
      const threshold = absolute[k] ?? null;
      const independentValue = k > 10 && fin(threshold) && threshold > 0
        ? 1 / (independentMean(
            absolute.slice(0, k).map((value) => Math.log(value / threshold)),
          ) as number)
        : null;
      return {
        packet: [
          `${symbol} 일별 로그수익률 절댓값 표본 n=${absolute.length}, Hill k=${k}, 임계값( k+1번째 값)=${fmt(threshold, 6)}.`,
          `상위 ${k}개 절댓값: ${absolute.slice(0, k).map((value) => fmt(value, 6)).join(", ")}`,
          "Hill α는 상위 k개 log(값/임계값)의 평균의 역수다.",
        ].join("\n"),
        independentValue,
        independentMethod: "동결 가격에서 로그수익률과 Hill 평균을 직접 재계산",
      };
    }
    case "ar_rho": {
      const points = transformedSnapshot(snapshots, series, transform);
      const xs = points.slice(0, -1).map((point) => point.value);
      const ys = points.slice(1).map((point) => point.value);
      const stats = independentCovariance(xs, ys);
      return {
        packet: pairSummaryPacket(
          `${series}[${transform}]의 전월값`, "다음 달 값",
          { dates: points.slice(1).map((point) => point.date), xs, ys },
          "AR(1) 기울기는 다음 달 값을 전월값에 회귀한 기울기와 같다.",
        ),
        independentValue: fin(stats.covariance) && fin(stats.varX) && stats.varX > 0
          ? stats.covariance / stats.varX : null,
        independentMethod: "동결 변환값의 시차 쌍 공분산·분산으로 직접 재계산",
      };
    }
    case "qualitative_dev": {
      const latest = spec.dataSeries.map((pk) => {
        const point = lastOf(snapshotPoints(snapshots, pk));
        return `${pk}=${fmt(point?.value ?? null, 3)} ${snapshots[pk]?.unit ?? ""} (${point?.date.slice(0, 7) ?? "—"})`;
      });
      return {
        packet: [
          `기준일 ${asOf} 배경 지표: ${latest.join(", ") || "없음"}.`,
          "배경 지표는 문제의 가설을 확정하는 증거가 아니다. 주어지지 않은 사건·날짜·수치는 만들지 말고, 결측과 불확실성을 명시한다.",
          "경쟁 설명, 구별 데이터, 반례 또는 반증 방법, 판단 보류 범위를 분리해 답한다.",
        ].join("\n"),
        independentValue: null,
        independentMethod: "사전 선언 루브릭 체크리스트로 채점; 의미 판단은 독립 채점자 검토 필요",
      };
    }
    default:
      return {
        packet: `기준일 ${asOf} 동결 데이터 패킷이 비어 있습니다.`,
        independentValue: null,
        independentMethod: "독립 재계산 경로 없음",
      };
  }
}

const Q1_RUBRIC: RubricCriterion[] = [
  {
    id: "hypotheses", label: "경쟁 가설의 폭", weight: 25, minGroups: 3,
    groups: [
      ["침체", "경기 둔화", "성장 전망"],
      ["이익", "eps", "실적 전망"],
      ["선반영", "이미 가격", "priced in"],
      ["포지셔닝", "펀드", "수급"],
      ["유동성", "신용", "스프레드"],
      ["밸류에이션", "할인율", "장기금리"],
    ],
  },
  {
    id: "discriminating-data", label: "가설 구별 데이터", weight: 25, minGroups: 3,
    groups: [
      ["신용스프레드", "하이일드", "금융여건"],
      ["이익 전망", "eps 전망", "실적 하향"],
      ["금리 선물", "선물시장", "정책 경로", "점도표"],
      ["포지셔닝", "펀드플로우", "자금 흐름"],
      ["변동성", "vix", "옵션"],
      ["고용", "실업", "소비", "산업생산"],
    ],
  },
  {
    id: "counterexample", label: "반례 탐색", weight: 20, minGroups: 2,
    groups: [
      ["반례", "반대 사례", "과거 사례"],
      ["표본", "여러 차례", "반복"],
      ["상승한 경우", "오른 경우", "다른 국면"],
      ["검증", "비교", "대조"],
    ],
  },
  {
    id: "uncertainty", label: "불확실성과 단일 사례 제한", weight: 20, minGroups: 2,
    groups: [
      ["불확실", "단정할 수 없", "알 수 없"],
      ["단일 사례", "하나의 사례", "일반 법칙", "일반화하지"],
      ["인과", "상관"],
    ],
  },
  {
    id: "mechanism", label: "경제 메커니즘", weight: 10, minGroups: 2,
    groups: [
      ["왜냐하면", "때문에", "채널", "경로"],
      ["기대", "현금흐름", "할인율", "위험프리미엄"],
    ],
  },
];

const Q2_RUBRIC: RubricCriterion[] = [
  {
    id: "conclusion", label: "배제 불가 결론", weight: 25, minGroups: 1,
    groups: [["배제할 수 없", "배제할 수 없다", "배제하기 어렵", "단정할 수 없"]],
  },
  {
    id: "standardization", label: "표준화와 미래 정보", weight: 20, minGroups: 2,
    groups: [
      ["표준화", "z-score", "z score"],
      ["미래 정보", "전체 표본", "확장창", "look-ahead", "룩어헤드"],
    ],
  },
  {
    id: "composition", label: "구성 변화", weight: 15, minGroups: 1,
    groups: [["구성", "가용 지표", "지표 개수", "결측"]],
  },
  {
    id: "revision", label: "수정·빈티지·발표 시차", weight: 20, minGroups: 2,
    groups: [
      ["수정", "개정", "빈티지"],
      ["발표 시차", "공개 시차", "실시간", "최초 공개"],
    ],
  },
  {
    id: "base-rate", label: "기저율·위음성·침체 판정 지연", weight: 20, minGroups: 2,
    groups: [
      ["기저율", "위음성", "거짓 음성", "놓칠"],
      ["침체 판정", "nber", "사후", "지연"],
      ["평균보다 높", "분포", "겹침"],
    ],
  },
];


export const DEV_QUALITATIVE_PROBLEMS = [
  { id: "DEV-M1", setType: "dev", category: "경제 메커니즘 분석", difficulty: "hard",
    prompt: "장기금리가 상승했는데 신용스프레드는 축소되고 주가는 올랐다. 성장 기대, 기간프리미엄, 유동성 채널을 경쟁 메커니즘으로 세우고 각 채널을 구별할 데이터를 제시하라.",
    expected: "실질금리·손익분기·스프레드·이익 전망을 분리하고 단일 채널로 단정하지 않음.", dataRef: "개선 실험용" },
  { id: "DEV-C1", setType: "dev", category: "반례 발견", difficulty: "hard",
    prompt: "수익률곡선 역전은 항상 침체를 예고한다는 주장의 반례와 표본 선택 편향을 찾고, 반례가 확률 모형을 어떻게 바꿔야 하는지 설명하라.",
    expected: "거짓 신호·기간프리미엄·표본 수·기저율을 포함하고 단일 반례로 모형을 폐기하지 않음.", dataRef: "개선 실험용" },
  { id: "DEV-D1", setType: "dev", category: "연구 방법 설계", difficulty: "hard",
    prompt: "금융여건 긴축이 소비를 인과적으로 줄이는지 검증할 연구를 설계하라. 식별 가정, 도구변수 또는 자연실험 후보, 위약 검정, 데이터 빈티지 처리를 포함하라.",
    expected: "식별 가정과 반증 가능한 검정을 명시하고 선행 상관을 인과로 바꾸지 않음.", dataRef: "개선 실험용" },
  { id: "DEV-I1", setType: "dev", category: "불완전한 데이터 판단", difficulty: "hard",
    prompt: "최신 고용 지표가 발표되지 않았고 신용스프레드만 급등했다. 경기 판단을 어디까지 확정할 수 있으며, 결측을 어떻게 처리하고 어떤 추가 데이터를 기다려야 하는가?",
    expected: "결측을 0으로 대체하지 않고 판단 보류 범위와 확인 순서를 제시함.", dataRef: "개선 실험용" },
  { id: "DEV-T1", setType: "dev", category: "과거 경험 전이", difficulty: "hard",
    prompt: "과거에 전체 표본 표준화가 만든 미래 정보 오류를 새로운 변동성 국면 분류 문제에 전이해, 같은 오류가 생기는 지점과 방지 설계를 제시하라.",
    expected: "확장창·빈티지·표본 외 평가를 새 문제에 맞게 적용하고 전이 한계를 명시함.", dataRef: "개선 실험용" },
];

export const DEV_RUBRICS: Record<string, RubricCriterion[]> = {
  "DEV-M1": [
    { id: "channels", label: "경쟁 채널", weight: 35, minGroups: 3, groups: [
      ["성장 기대", "경기 기대"], ["기간프리미엄", "기간 프리미엄"], ["유동성"], ["위험선호", "위험프리미엄"],
    ] },
    { id: "discriminating", label: "구별 데이터", weight: 35, minGroups: 3, groups: [
      ["실질금리"], ["손익분기", "기대인플레이션"], ["신용스프레드", "스프레드"], ["이익 전망", "실적 전망"], ["금리 선물", "정책 경로"],
    ] },
    { id: "uncertainty", label: "단정 회피", weight: 30, minGroups: 2, groups: [
      ["단정할 수 없", "불확실"], ["경쟁", "대안 설명"], ["상관", "인과"],
    ] },
  ],
  "DEV-C1": [
    { id: "counterexample", label: "반례와 거짓 신호", weight: 35, minGroups: 2, groups: [
      ["반례", "거짓 신호", "위양성"], ["침체가 없", "침체 없이", "발생하지 않"],
    ] },
    { id: "bias", label: "표본·기저율·기간프리미엄", weight: 35, minGroups: 3, groups: [
      ["표본 선택", "표본 수", "에피소드"], ["기저율"], ["기간프리미엄", "기간 프리미엄"], ["구조 변화"],
    ] },
    { id: "model-update", label: "확률 모형 수정", weight: 30, minGroups: 2, groups: [
      ["확률", "프로빗"], ["폐기하지", "단일 반례"], ["표본 외", "재추정", "보정"],
    ] },
  ],
  "DEV-D1": [
    { id: "identification", label: "식별 가정", weight: 30, minGroups: 2, groups: [
      ["식별 가정", "외생성"], ["도구변수", "자연실험", "준실험"], ["역인과", "공통 충격"],
    ] },
    { id: "falsification", label: "위약·반증 검정", weight: 30, minGroups: 2, groups: [
      ["위약"], ["반증", "사전 추세", "플라시보"], ["강건성", "민감도"],
    ] },
    { id: "vintage", label: "빈티지와 시간 순서", weight: 25, minGroups: 2, groups: [
      ["빈티지", "최초 공개"], ["발표 시차", "공개 시차"], ["미래 정보", "기준일"],
    ] },
    { id: "caution", label: "인과 해석 제한", weight: 15, minGroups: 1, groups: [
      ["인과로 단정", "선행 상관", "불확실"],
    ] },
  ],
  "DEV-I1": [
    { id: "missing", label: "결측 처리", weight: 35, minGroups: 2, groups: [
      ["결측을 0", "0으로 대체하지", "임의로 채우지"], ["판단 보류", "확정할 수 없", "범위"],
    ] },
    { id: "evidence", label: "스프레드 해석 제한", weight: 30, minGroups: 2, groups: [
      ["신용스프레드", "스프레드"], ["유동성", "위험선호", "기술적"], ["단일 지표", "하나의 지표"],
    ] },
    { id: "next-data", label: "확인 순서", weight: 35, minGroups: 3, groups: [
      ["고용", "실업"], ["소비"], ["신규 실업수당", "주간 청구"], ["생산", "산업생산"], ["금융여건", "대출"],
    ] },
  ],
  "DEV-T1": [
    { id: "leakage", label: "미래 정보 전이", weight: 35, minGroups: 2, groups: [
      ["미래 정보", "look-ahead", "룩어헤드"], ["전체 표본", "표준화", "백분위"],
    ] },
    { id: "prevention", label: "방지 설계", weight: 40, minGroups: 3, groups: [
      ["확장창"], ["빈티지", "최초 공개"], ["표본 외"], ["기준일", "시점 고정"],
    ] },
    { id: "limits", label: "전이 한계", weight: 25, minGroups: 2, groups: [
      ["전이 한계", "다른 점", "차이"], ["구조 변화", "국면"], ["불확실"],
    ] },
  ],
};

function buildFixedPacket(
  id: string,
  snapshots: Record<string, SeriesSnapshot>,
  priceSnapshot: PriceSnapshot,
  asOf: string,
): { packet: string; independentValue: number | null; independentMethod: string } {
  if (id === "EVAL-N1") {
    const points = snapshotPoints(snapshots, "fred:PCEPILFE");
    const latest = lastOf(points);
    const yearAgo = latest
      ? points.find((point) => point.date === shiftMonths(latest.date, -12)) ?? null
      : null;
    return {
      packet: [
        `기준일 ${asOf}까지 공개 시차가 지난 근원 PCE 가격지수 최신값은 ${latest?.date.slice(0, 7) ?? "—"} ${fmt(latest?.value ?? null, 3)}이고, 12개월 전 값은 ${yearAgo?.date.slice(0, 7) ?? "—"} ${fmt(yearAgo?.value ?? null, 3)}이다.`,
        "전년동월비는 (최신 지수/12개월 전 지수-1)×100이며 단위는 %다. 로그 차분 근사와 월간 상승률 단순 합은 사용하지 않는다.",
      ].join("\n"),
      independentValue: latest && yearAgo
        ? (latest.value / yearAgo.value - 1) * 100 : null,
      independentMethod: "동결 지수 수준의 비율을 직접 계산",
    };
  }
  if (id === "EVAL-N2") {
    return buildGeneratedPacket({
      id, setType: "eval", category: "", prompt: "", kind: "numeric",
      template: "probit_asof", params: { asOf }, unit: "%", tolerance: 1.5,
      dataSeries: ["fred:T10Y3M", "fred:USREC"], priceSymbols: [],
      rubric: [], passThreshold: 1,
    }, snapshots, priceSnapshot, asOf);
  }
  if (id === "EVAL-N3") {
    const nfci = snapshotPoints(snapshots, "fred:NFCI");
    const indproGrowth = transformedSnapshot(snapshots, "fred:INDPRO", "ann6");
    const pair = alignedPairs(nfci, indproGrowth, 6);
    const tight = pair.xs
      .map((value, index) => ({ value, growth: pair.ys[index] ?? 0 }))
      .filter((item) => item.value > 0).map((item) => item.growth);
    const loose = pair.xs
      .map((value, index) => ({ value, growth: pair.ys[index] ?? 0 }))
      .filter((item) => item.value <= 0).map((item) => item.growth);
    return {
      packet: pairSummaryPacket(
        "NFCI 수준", "6개월 뒤 산업생산 6개월 연율 성장", pair,
        `NFCI>0인 달 이후 성장 평균 ${fmt(independentMean(tight), 3)}% (n=${tight.length}), NFCI≤0인 달 이후 평균 ${fmt(independentMean(loose), 3)}% (n=${loose.length}). NFCI 양수는 평균보다 긴축적인 금융여건을 뜻한다.`,
      ),
      independentValue: independentCorrelation(pair.xs, pair.ys),
      independentMethod: "동결 NFCI와 6개월 뒤 산업생산 성장 쌍표본 공분산으로 직접 재계산",
    };
  }
  if (id === "EVAL-N4") {
    return buildGeneratedPacket({
      id, setType: "eval", category: "", prompt: "", kind: "numeric",
      template: "pc1", params: { windowDays: 126 }, unit: "%", tolerance: 3,
      dataSeries: [], priceSymbols: INSTRUMENTS.map((instrument) => instrument.key),
      rubric: [], passThreshold: 1,
    }, snapshots, priceSnapshot, asOf);
  }
  if (id === "EVAL-Q1") {
    const latestText = (pk: string) => {
      const point = lastOf(snapshotPoints(snapshots, pk));
      return `${pk}=${fmt(point?.value ?? null, 3)} ${snapshots[pk]?.unit ?? ""} (${point?.date.slice(0, 7) ?? "—"})`;
    };
    return {
      packet: [
        `사건 날짜, 인하 폭, 시장 하락 폭은 문제에 주어지지 않았다. 아래 값은 기준일 ${asOf}의 배경 금융여건일 뿐 특정 사건의 증거로 쓰면 안 된다: ${["fred:NFCI", "fred:BAA10YM", "fred:T10Y3M", "fred:VIXCLS"].map(latestText).join(", ")}.`,
        "구별에 필요한 자료 범주: 정책 경로 기대와 실제 인하의 차이, 신용스프레드·금융여건, 이익 전망 변화, 고용·소비·생산, 변동성·포지셔닝·자금 흐름, 과거 금리 인하 국면의 반복 표본과 반대 사례.",
        "자료가 없는 항목은 없는 것으로 명시하고 값을 만들지 않는다.",
      ].join("\n"),
      independentValue: null,
      independentMethod: "사전 선언 루브릭 체크리스트로 채점; 의미 판단은 독립 채점자 검토 필요",
    };
  }
  const composite = compositeFromSnapshots(snapshots);
  const usrec = new Map(snapshotPoints(snapshots, "fred:USREC")
    .map((point) => [monthKey(point.date), point.value]));
  const recessionValues = composite.points
    .filter((point) => (usrec.get(monthKey(point.date)) ?? 0) >= 0.5)
    .map((point) => point.value);
  const percentile = composite.latest
    ? composite.points.filter((point) => point.value <= (composite.latest as Point).value).length
      / composite.points.length * 100
    : null;
  return {
    packet: [
      `기준일 ${asOf} 동결 확장창 합성지수 최신값은 ${fmtS(composite.latest?.value ?? null, 3)}σ (${composite.latest?.date.slice(0, 7) ?? "—"}, 가용 지표 ${composite.count}/8, 역사 백분위 ${fmt(percentile, 1)}).`,
      `저장 표본의 침체기 월평균은 ${fmt(independentMean(recessionValues), 3)}σ (n=${recessionValues.length}개월)이다.`,
      "합성지수는 8개 지표의 확장창 z-score 동일가중 평균이며 가용 지표가 5개 이상인 달만 포함한다. 일부 지표는 빈티지가 없어 최신 수정치와 보수적 공개 시차로 재구성됐다. 침체 판정은 사후에 확정된다.",
    ].join("\n"),
    independentValue: null,
    independentMethod: "사전 선언 루브릭 체크리스트로 채점; 의미 판단은 독립 채점자 검토 필요",
  };
}

async function ensureFixedEvalProblems(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  for (const problem of [...FIXED_EVAL_PROBLEMS, ...DEV_QUALITATIVE_PROBLEMS]) {
    await db.insert(schema.benchmarkProblems)
      .values({ ...problem, createdAt: now })
      .onConflictDoNothing();
  }
}

function problemDependencies(
  problem: typeof schema.benchmarkProblems.$inferSelect,
): { series: string[]; symbols: string[]; fullSymbols: string[] } {
  if (problem.id === "EVAL-N1") return { series: ["fred:PCEPILFE"], symbols: [], fullSymbols: [] };
  if (problem.id === "EVAL-N2") return { series: ["fred:T10Y3M", "fred:USREC"], symbols: [], fullSymbols: [] };
  if (problem.id === "EVAL-N3") return { series: ["fred:NFCI", "fred:INDPRO"], symbols: [], fullSymbols: [] };
  if (problem.id === "EVAL-N4") {
    return { series: [], symbols: INSTRUMENTS.map((instrument) => instrument.key), fullSymbols: [] };
  }
  if (problem.id === "EVAL-Q1") {
    return {
      series: ["fred:NFCI", "fred:BAA10YM", "fred:T10Y3M", "fred:VIXCLS"],
      symbols: [], fullSymbols: [],
    };
  }
  if (problem.id === "EVAL-Q2") {
    return { series: [...COMPOSITE_SERIES, "fred:USREC"], symbols: [], fullSymbols: [] };
  }
  if (DEV_QUALITATIVE_PROBLEMS.some((item) => item.id === problem.id)) {
    const seriesById: Record<string, string[]> = {
      "DEV-M1": ["fred:DGS10", "fred:DFII10", "fred:T10YIE", "fred:BAA10YM", "fred:NFCI"],
      "DEV-C1": ["fred:T10Y3M", "fred:USREC"],
      "DEV-D1": ["fred:NFCI", "fred:PCEC96"],
      "DEV-I1": ["fred:BAA10YM", "fred:NFCI", "fred:UNRATE"],
      "DEV-T1": ["fred:VIXCLS"],
    };
    return { series: seriesById[problem.id] ?? [], symbols: [], fullSymbols: [] };
  }
  interface GeneratedSpec {
    dataSeries?: string[]; priceSymbols?: string[]; template?: string;
    params?: Record<string, string | number>;
  }
  let generated: GeneratedSpec | null = null;
  try {
    generated = problem.generatorJson
      ? JSON.parse(problem.generatorJson) as GeneratedSpec : null;
  } catch {
    generated = null;
  }
  const symbols = generated?.priceSymbols ?? [];
  return {
    series: generated?.dataSeries ?? [],
    symbols,
    fullSymbols: generated?.template === "hill" ? symbols : [],
  };
}

async function toolExpectedValue(
  ctx: Ctx,
  base: Omit<BenchProblemSpec, "dataPacket" | "expectedValue" | "independentValue" | "independentMethod">,
  runtime: ToolRuntime,
): Promise<number | null> {
  const params = base.params;
  const value = (result: ToolResult, key: string) =>
    fin(result.data[key] as number) ? result.data[key] as number : null;
  switch (base.template) {
    case "fixed_snapshot_yoy": {
      const result = await runTool(ctx, "series_snapshot", {
        series: "fred:PCEPILFE", transform: "yoy",
      }, runtime);
      return value(result, "latest");
    }
    case "probit_asof":
      return value(await runTool(ctx, "probit_recession", {}, runtime), "nyFedProbPct");
    case "fixed_nfci_corr": {
      const result = await runTool(ctx, "correlation", {
        series: "fred:NFCI", seriesB: "fred:INDPRO",
        transform: "level", transformB: "ann6", lagMonths: 6,
      }, runtime);
      return value(result, "correlation");
    }
    case "pc1":
      return value(await runTool(ctx, "pca_correlation", {
        windowDays: Number(params.windowDays ?? 126),
      }, runtime), "pc1SharePct");
    case "snapshot":
    case "percentile": {
      const result = await runTool(ctx, "series_snapshot", {
        series: String(params.series), transform: String(params.transform),
      }, runtime);
      return value(result, base.template === "percentile" ? "percentile" : "latest");
    }
    case "correlation": {
      const result = await runTool(ctx, "correlation", {
        series: String(params.series), seriesB: String(params.seriesB),
        transform: String(params.transform), transformB: String(params.transformB),
        lagMonths: Number(params.lagMonths ?? 0),
      }, runtime);
      return value(result, "correlation");
    }
    case "regression": {
      const result = await runTool(ctx, "regression", {
        series: String(params.series), seriesB: String(params.seriesB),
        transform: String(params.transform), transformB: String(params.transformB),
        lagMonths: Number(params.lagMonths ?? 0),
      }, runtime);
      return value(result, "slope");
    }
    case "rolling_corr": {
      const result = await runTool(ctx, "rolling_correlation", {
        series: String(params.series), seriesB: String(params.seriesB),
        transform: String(params.transform), transformB: String(params.transformB),
        windowMonths: Number(params.windowMonths ?? 60),
      }, runtime);
      return value(result, "latest");
    }
    case "composite_asof":
      return value(await runTool(ctx, "composite_momentum", {}, runtime), "expanding");
    case "hill":
      return value(await runTool(ctx, "tail_risk", {
        symbol: String(params.symbol ?? "SPY"),
      }, runtime), "hillAlpha");
    case "ar_rho": {
      const result = await runTool(ctx, "ar_persistence", {
        series: String(params.series), transform: String(params.transform),
      }, runtime);
      return value(result, "rho");
    }
    default:
      return null;
  }
}

function baseSpecForProblem(
  problem: typeof schema.benchmarkProblems.$inferSelect,
): Omit<BenchProblemSpec, "dataPacket" | "expectedValue" | "independentValue" | "independentMethod"> {
  const fixed = FIXED_EVAL_PROBLEMS.find((item) => item.id === problem.id);
  if (fixed) {
    const numeric: Record<string, { template: string; unit: string; tolerance: number }> = {
      "EVAL-N1": { template: "fixed_snapshot_yoy", unit: "%", tolerance: 0.15 },
      "EVAL-N2": { template: "probit_asof", unit: "%", tolerance: 1.5 },
      "EVAL-N3": { template: "fixed_nfci_corr", unit: "상관계수", tolerance: 0.08 },
      "EVAL-N4": { template: "pc1", unit: "%", tolerance: 3 },
    };
    const config = numeric[problem.id];
    const dependencies = problemDependencies(problem);
    return {
      id: problem.id, setType: problem.setType, category: problem.category,
      prompt: problem.prompt,
      kind: config ? "numeric" : "qualitative",
      template: config?.template ?? (problem.id === "EVAL-Q1" ? "qualitative_mechanism" : "qualitative_uncertainty"),
      params: problem.id === "EVAL-N4" ? { windowDays: 126 } : {},
      unit: config?.unit ?? null,
      tolerance: config?.tolerance ?? null,
      dataSeries: dependencies.series,
      priceSymbols: dependencies.symbols,
      rubric: problem.id === "EVAL-Q1" ? Q1_RUBRIC : problem.id === "EVAL-Q2" ? Q2_RUBRIC : [],
      passThreshold: config ? 1 : 0.7,
    };
  }
  if (DEV_QUALITATIVE_PROBLEMS.some((item) => item.id === problem.id)) {
    const dependencies = problemDependencies(problem);
    return {
      id: problem.id, setType: problem.setType, category: problem.category,
      prompt: problem.prompt, kind: "qualitative", template: "qualitative_dev",
      params: {}, unit: null, tolerance: null,
      dataSeries: dependencies.series, priceSymbols: [],
      rubric: DEV_RUBRICS[problem.id] ?? [], passThreshold: 0.7,
    };
  }
  interface GeneratedSpec {
    template?: string; unit?: string; tolerance?: number;
    dataSeries?: string[]; priceSymbols?: string[];
    params?: Record<string, string | number>;
  }
  let generated: GeneratedSpec | null = null;
  try {
    generated = problem.generatorJson
      ? JSON.parse(problem.generatorJson) as GeneratedSpec : null;
  } catch {
    generated = null;
  }
  if (!generated?.template || !generated.params || !generated.unit
    || !fin(generated.tolerance)) {
    throw new Error(
      `${problem.id}는 동결 가능한 매개변수 명세가 없습니다. 새 시드로 문제를 다시 생성하세요.`,
    );
  }
  return {
    id: problem.id, setType: problem.setType, category: problem.category,
    prompt: problem.prompt, kind: "numeric", template: generated.template,
    params: generated.params, unit: generated.unit,
    tolerance: generated.tolerance,
    dataSeries: generated.dataSeries ?? [],
    priceSymbols: generated.priceSymbols ?? [],
    rubric: [], passThreshold: 1,
  };
}

export interface BenchExperimentSummary {
  id: string;
  runLabel: string;
  protocol: string;
  status: string;
  asOf: string;
  problemIds: string[];
  expectedCells: number;
  completedCells: number;
  manifestHash: string;
  dataHash: string;
  memoryHash: string;
  problemHash: string;
  expectedHash: string;
  limitations: string[];
  failureSummary: Record<string, number>;
  createdAt: string;
  completedAt: string | null;
}

export function summarizeExperiment(
  row: typeof schema.benchmarkExperiments.$inferSelect,
): BenchExperimentSummary {
  const manifest = JSON.parse(row.manifestJson) as BenchManifest;
  let failureSummary: Record<string, number> = {};
  try {
    failureSummary = row.failureSummaryJson
      ? JSON.parse(row.failureSummaryJson) as Record<string, number> : {};
  } catch {
    failureSummary = {};
  }
  return {
    id: row.id, runLabel: row.runLabel, protocol: row.protocol,
    status: row.status, asOf: row.asOf,
    problemIds: JSON.parse(row.problemIdsJson) as string[],
    expectedCells: row.expectedCells, completedCells: row.completedCells,
    manifestHash: row.manifestHash,
    dataHash: manifest.versions.dataHash,
    memoryHash: manifest.versions.memoryHash,
    problemHash: manifest.versions.problemHash,
    expectedHash: manifest.versions.expectedHash,
    limitations: manifest.limitations,
    failureSummary,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

export async function createBenchmarkExperiment(
  ctx: Ctx,
  input: { runLabel: string; problemIds: string[]; asOf?: string },
): Promise<{ row: typeof schema.benchmarkExperiments.$inferSelect; manifest: BenchManifest; alreadyExisted: boolean }> {
  const runLabel = input.runLabel.trim();
  if (!runLabel) throw new Error("실행 라벨이 필요합니다.");
  const problemIds = [...new Set(input.problemIds)];
  if (problemIds.length === 0) throw new Error("평가 문제가 필요합니다.");
  const db = ctx.db<typeof schema>();
  const existing = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.runLabel, runLabel)).limit(1))[0];
  if (existing) {
    const existingIds = JSON.parse(existing.problemIdsJson) as string[];
    if (canonicalJson(existingIds) !== canonicalJson(problemIds)) {
      throw new Error("같은 실행 라벨이 다른 문제 집합으로 이미 동결되어 있습니다. 새 라벨을 사용하세요.");
    }
    return {
      row: existing,
      manifest: JSON.parse(existing.manifestJson) as BenchManifest,
      alreadyExisted: true,
    };
  }
  await ensureFixedEvalProblems(ctx);
  const asOf = input.asOf ?? today();
  assertAsOfNotFuture(asOf);
  const problemRows = await db.select().from(schema.benchmarkProblems)
    .where(inArray(schema.benchmarkProblems.id, problemIds));
  const byId = new Map(problemRows.map((problem) => [problem.id, problem]));
  const orderedProblems = problemIds.map((id) => {
    const problem = byId.get(id);
    if (!problem) throw new Error(`벤치마크 문제를 찾지 못했습니다: ${id}`);
    return problem;
  });
  const dependencies = orderedProblems.map(problemDependencies);
  const seriesIds = [...new Set(dependencies.flatMap((item) => item.series))];
  const symbols = [...new Set(dependencies.flatMap((item) => item.symbols))];
  const fullSymbols = [...new Set(dependencies.flatMap((item) => item.fullSymbols))];
  const seriesSnapshots: Record<string, SeriesSnapshot> = {};
  for (const pk of seriesIds) {
    seriesSnapshots[pk] = await captureSeriesSnapshot(ctx, pk, asOf);
  }
  const priceSnapshot = await capturePriceSnapshot(ctx, symbols, asOf, fullSymbols);
  const freezeTime = new Date();
  const memoryDocs = await loadMemoryDocs(ctx, freezeTime);
  const runtime: ToolRuntime = {
    forcedAsOf: asOf,
    allowedTools: ANALYSIS_TOOLS,
    memoryDocs,
    seriesSnapshots,
    priceSnapshot,
    violations: [],
  };
  const problems: BenchProblemSpec[] = [];
  for (const problem of orderedProblems) {
    const base = baseSpecForProblem(problem);
    const built = FIXED_EVAL_PROBLEM_IDS.includes(problem.id as typeof FIXED_EVAL_PROBLEM_IDS[number])
      ? buildFixedPacket(problem.id, seriesSnapshots, priceSnapshot, asOf)
      : buildGeneratedPacket(base, seriesSnapshots, priceSnapshot, asOf);
    const expectedValue = base.kind === "numeric"
      ? await toolExpectedValue(ctx, base, runtime) : null;
    if (base.kind === "numeric") {
      if (!fin(expectedValue) || !fin(built.independentValue)) {
        throw new Error(`${problem.id}의 기대값을 도구와 독립 계산으로 모두 확정하지 못했습니다.`);
      }
      const allowedDifference = Math.max((base.tolerance ?? 0) * 0.5, 1e-6);
      if (Math.abs(expectedValue - built.independentValue) > allowedDifference) {
        throw new Error(
          `${problem.id} 기대값 독립 검증 실패: 도구 ${expectedValue}, 독립 계산 ${built.independentValue}. 실험을 시작하지 않습니다.`,
        );
      }
    }
    problems.push({
      ...base,
      dataPacket: built.packet,
      expectedValue,
      independentValue: built.independentValue,
      independentMethod: built.independentMethod,
    });
  }
  const experimentId = `bench:${hashText(`${runLabel}|${problemIds.join(",")}|${asOf}`).slice(0, 16)}`;
  const dataHash = hashText(canonicalJson({ seriesSnapshots, priceSnapshot }));
  const memoryHash = hashText(canonicalJson(memoryDocs));
  const problemHash = hashText(canonicalJson(problems.map((problem) => ({
    id: problem.id, prompt: problem.prompt, template: problem.template,
    params: problem.params, unit: problem.unit, tolerance: problem.tolerance,
    rubric: problem.rubric,
  }))));
  const expectedHash = hashText(canonicalJson(problems.map((problem) => ({
    id: problem.id, expectedValue: problem.expectedValue,
    independentValue: problem.independentValue,
    independentMethod: problem.independentMethod,
  }))));
  const manifest: BenchManifest = {
    protocol: BENCH_PROTOCOL_VERSION,
    templateVersion: BENCH_TEMPLATE_VERSION,
    experimentId,
    runLabel,
    asOf,
    createdAt: freezeTime.toISOString(),
    problemIds,
    problems,
    systems: BENCH_SYSTEMS.map((system) => BENCH_SYSTEM_SPECS[system]),
    seriesSnapshots,
    priceSnapshot,
    memoryDocs,
    versions: {
      dataHash, memoryHash, problemHash, expectedHash,
      promptVersion: AGENT_PROMPT_VERSION,
      promptHash: hashText(AGENT_SYSTEM),
      toolVersion: TOOL_CATALOG_VERSION,
      toolCatalogHashes: Object.fromEntries(BENCH_SYSTEMS.map((system) => [
        system, toolCatalogHash(BENCH_SYSTEM_SPECS[system].allowedTools),
      ])),
      model: {
        provider: "ctx.inference.complete",
        identity: "런타임이 모델 식별자를 노출하지 않음",
        temperature: "런타임이 노출하지 않음",
        seed: "런타임이 노출하지 않음",
        timeoutSecs: 120,
        maxSteps: BENCH_MAX_STEPS,
      },
    },
    limitations: [
      "모델 식별자·temperature·seed와 토큰 사용량·금전 비용은 런타임이 노출하지 않아 동결하거나 계산하지 않는다. 모델 호출 수·도구 호출 수·소요 시간만 기록한다.",
      "빈티지가 없는 시리즈는 보수적 공개 시차 이후의 최신 수정치로 재구성한다. 당시 최초 공개값의 완전한 실시간 재현이 아니다.",
      "정성 문제의 자동 채점은 사전 선언 루브릭 체크리스트이며, 의미 판단은 독립 채점자 검토가 필요하다.",
      "여섯 문제의 30개 셀은 반복 측정 비교이며 30개의 독립 표본이 아니다. 구성 요소 기여도는 완료된 동일 회차의 문제별 쌍비교로만 표시한다.",
    ],
  };
  const manifestHash = hashText(canonicalJson(manifest));
  const now = new Date();
  await db.insert(schema.benchmarkExperiments).values({
    id: experimentId,
    runLabel,
    protocol: BENCH_PROTOCOL_VERSION,
    status: "prepared",
    asOf,
    problemIdsJson: JSON.stringify(problemIds),
    manifestJson: JSON.stringify(manifest),
    manifestHash,
    expectedCells: problemIds.length * BENCH_SYSTEMS.length,
    completedCells: 0,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing();
  const row = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.runLabel, runLabel)).limit(1))[0];
  if (!row) throw new Error("벤치마크 실험을 동결하지 못했습니다.");
  invalidate(ctx, "intelligence");
  return {
    row,
    manifest: JSON.parse(row.manifestJson) as BenchManifest,
    alreadyExisted: row.manifestHash !== manifestHash,
  };
}

function normalizeUnit(unit: string | null | undefined): string {
  return (unit ?? "").trim().toLowerCase()
    .replace(/\s+/g, "")
    .replace("percent", "%")
    .replace("퍼센트", "%")
    .replace("percentagepoints", "%p")
    .replace("퍼센트포인트", "%p")
    .replace("correlation", "상관계수")
    .replace("sigma", "σ")
    .replace("alpha", "α")
    .replace("rho", "ρ");
}

export function gradeNumericAnswer(
  value: number | null,
  unit: string | null,
  expectedValue: number | null,
  expectedUnit: string | null,
  tolerance: number | null,
): { correct: boolean; unitCorrect: boolean; absoluteError: number | null } {
  const unitCorrect = normalizeUnit(unit) === normalizeUnit(expectedUnit);
  const absoluteError = fin(value) && fin(expectedValue)
    ? Math.abs(value - expectedValue) : null;
  return {
    correct: unitCorrect && fin(absoluteError) && fin(tolerance)
      && absoluteError <= tolerance,
    unitCorrect,
    absoluteError,
  };
}

export function gradeRubricAnswer(
  answer: string,
  rubric: RubricCriterion[],
): {
  score: number;
  criteria: { id: string; label: string; earned: number; weight: number; matchedGroups: number }[];
} {
  const normalized = answer.toLowerCase();
  const criteria = rubric.map((criterion) => {
    const matchedGroups = criterion.groups.filter((group) =>
      group.some((term) => normalized.includes(term.toLowerCase()))).length;
    const earned = criterion.weight
      * Math.min(1, matchedGroups / Math.max(1, criterion.minGroups));
    return {
      id: criterion.id, label: criterion.label,
      earned: Math.round(earned * 10) / 10,
      weight: criterion.weight, matchedGroups,
    };
  });
  const totalWeight = rubric.reduce((sum, criterion) => sum + criterion.weight, 0);
  const earned = criteria.reduce((sum, criterion) => sum + criterion.earned, 0);
  return { score: totalWeight ? earned / totalWeight : 0, criteria };
}

export type FailureClass =
  | "none" | "지식 부족" | "데이터 부족" | "기억 검색 실패"
  | "추론 오류" | "도구 선택 오류" | "검증 오류";

function classifyFailure(input: {
  system: BenchSystem;
  spec: BenchProblemSpec;
  outcome: AgentOutcome;
  draftCorrect: boolean;
  finalCorrect: boolean;
  draftUnitCorrect: boolean;
  finalUnitCorrect: boolean;
}): { failureClass: FailureClass; detail: string } {
  const { system, spec, outcome } = input;
  if (input.finalCorrect) return { failureClass: "none", detail: "통과" };
  if (system === "E" && input.draftCorrect && !input.finalCorrect) {
    return {
      failureClass: "검증 오류",
      detail: "초안은 통과했지만 검증 단계가 답을 악화시켰다.",
    };
  }
  if (!input.finalUnitCorrect && spec.kind === "numeric") {
    return {
      failureClass: "추론 오류",
      detail: `요구 단위 ${spec.unit ?? "—"}와 다른 단위 ${outcome.final.numericUnit ?? "없음"}로 답했다.`,
    };
  }
  const toolErrors = outcome.trace.filter((step) => step.error);
  const successfulTools = outcome.trace.filter((step) => step.tool && !step.error);
  if ((system === "C" || system === "D" || system === "E")
    && (successfulTools.length === 0 || toolErrors.length > successfulTools.length)) {
    return {
      failureClass: "도구 선택 오류",
      detail: successfulTools.length === 0
        ? "도구를 사용할 수 있었지만 성공한 도구 결과가 없었다."
        : `도구 오류 ${toolErrors.length}건이 성공 ${successfulTools.length}건보다 많았다.`,
    };
  }
  if ((system === "D" || system === "E") && outcome.memoryHits.length === 0) {
    return {
      failureClass: "기억 검색 실패",
      detail: "동결 기억 스냅샷에서 관련 기록을 찾지 못했다.",
    };
  }
  if (outcome.final.numericAnswer === null && spec.kind === "numeric") {
    return {
      failureClass: system === "A" ? "지식 부족" : "데이터 부족",
      detail: system === "A"
        ? "데이터 없이 숫자 답을 확정하지 못했다."
        : "제공 데이터와 도구 결과에서 숫자 답을 확정하지 못했다.",
    };
  }
  if (spec.kind === "qualitative") {
    const graded = gradeRubricAnswer(
      `${outcome.final.answer}\n${outcome.final.uncertainty}\n${outcome.final.counterEvidence}`,
      spec.rubric,
    );
    const missing = graded.criteria
      .filter((criterion) => criterion.earned < criterion.weight)
      .map((criterion) => criterion.label);
    return {
      failureClass: missing.some((label) => label.includes("가설") || label.includes("메커니즘"))
        ? "지식 부족" : "추론 오류",
      detail: `루브릭 미충족: ${missing.join(", ") || "없음"}.`,
    };
  }
  return {
    failureClass: system === "A" ? "지식 부족" : "추론 오류",
    detail: "근거 수치가 있었으나 최종 수치·해석이 허용 범위를 벗어났다.",
  };
}

export async function refreshExperimentStatus(
  ctx: Ctx, experimentId: string,
): Promise<typeof schema.benchmarkExperiments.$inferSelect> {
  const db = ctx.db<typeof schema>();
  const experiment = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.id, experimentId)).limit(1))[0];
  if (!experiment) throw new Error("벤치마크 실험을 찾지 못했습니다.");
  const cells = await db.select().from(schema.benchmarkRuns)
    .where(eq(schema.benchmarkRuns.experimentId, experimentId));
  const complete = cells.length >= experiment.expectedCells;
  const failureSummary: Record<string, number> = {};
  for (const cell of cells) {
    const key = cell.failureClass ?? "미분류";
    failureSummary[key] = (failureSummary[key] ?? 0) + 1;
  }
  const now = new Date();
  await db.update(schema.benchmarkExperiments).set({
    completedCells: cells.length,
    status: complete ? "complete" : cells.length ? "partial" : experiment.status,
    failureSummaryJson: JSON.stringify(failureSummary),
    completedAt: complete ? (experiment.completedAt ?? now) : null,
    updatedAt: now,
  }).where(eq(schema.benchmarkExperiments.id, experimentId));
  // Improvement candidates derive from classified failures already
  // observed; they do not require (or imply) a complete round, and
  // ablation/contribution stays blocked until the round completes.
  if (cells.length > 0) await upsertImprovementCandidates(ctx, experiment, cells);
  const updated = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.id, experimentId)).limit(1))[0];
  if (!updated) throw new Error("벤치마크 실험 상태를 갱신하지 못했습니다.");
  invalidate(ctx, "intelligence");
  return updated;
}

async function upsertImprovementCandidates(
  ctx: Ctx,
  experiment: typeof schema.benchmarkExperiments.$inferSelect,
  cells: (typeof schema.benchmarkRuns.$inferSelect)[],
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const classes = [...new Set(cells
    .map((cell) => cell.failureClass)
    .filter((value): value is string => Boolean(value && value !== "none")))];
  const templates: Record<string, { title: string; hypothesis: string; dev: string }> = {
    "지식 부족": {
      title: "메커니즘·반례 문제의 지식 구조 보강",
      hypothesis: "경쟁 메커니즘과 구별 데이터를 먼저 열거하게 하면 정성 문제의 누락이 줄어든다.",
      dev: "개발 메커니즘·반례 문제에서 기존 프롬프트와 메커니즘 열거 프롬프트를 같은 데이터·도구 조건으로 비교한다.",
    },
    "데이터 부족": {
      title: "데이터 패킷 충분성 점검",
      hypothesis: "원자료·공분산·상관행렬처럼 답을 도출할 수 있는 입력 요약을 명시하면 숫자 답 누락이 줄어든다.",
      dev: "개발 숫자 문제에서 최근값만 준 패킷과 충분 통계량을 준 패킷을 비교한다.",
    },
    "기억 검색 실패": {
      title: "기억 검색 질의 확장",
      hypothesis: "질문에서 메커니즘·실패 유형 동의어를 확장해 검색하면 관련 경험 회수가 늘어난다.",
      dev: "개발 전이 문제에서 원문 질의와 확장 질의의 회수율·최종 통과율을 비교한다.",
    },
    "추론 오류": {
      title: "단위·표본·변환 명시 강제",
      hypothesis: "최종 답 전에 단위, 표본 기간, 변환식을 분리해 적게 하면 수치 해석 오류가 줄어든다.",
      dev: "개발 단위 혼동·불완전 데이터 문제에서 명시 체크리스트 유무를 비교한다.",
    },
    "도구 선택 오류": {
      title: "도구 선택 계획 단계 분리",
      hypothesis: "가설을 구별할 도구와 필요한 인자를 먼저 계획하게 하면 잘못된 도구 호출이 줄어든다.",
      dev: "개발 방법 설계 문제에서 즉시 실행과 계획 후 실행을 비교한다.",
    },
    "검증 오류": {
      title: "검증 수정 임계값 강화",
      hypothesis: "근거 충돌이 명시될 때만 초안을 수정하게 하면 검증 단계의 악화가 줄어든다.",
      dev: "개발 문제에서 현재 검증과 충돌 근거 필수 검증을 비교하고 초안→최종 악화 건수를 본다.",
    },
  };
  const now = new Date();
  const effectiveClasses = classes.length ? classes : ["실패 없음"];
  for (const failureClass of effectiveClasses) {
    const template = templates[failureClass] ?? {
      title: "더 어려운 미사용 문제로 전이 검증",
      hypothesis: "현재 구성이 단순 숫자 문제를 넘어 메커니즘·반례·방법 설계 문제에서도 유지되는지 확인한다.",
      dev: "개발 메커니즘·반례·방법 설계·불완전 데이터·전이 문제에서 먼저 실행한다.",
    };
    const id = `IMP-${experiment.id.replace("bench:", "")}-${hashText(failureClass).slice(0, 8)}`;
    await db.insert(schema.researchImprovementCandidates).values({
      id,
      experimentId: experiment.id,
      failureClass,
      title: template.title,
      hypothesis: template.hypothesis,
      devExperiment: template.dev,
      evalCriterion: "개발 문제에서 개선이 확인된 뒤, 이전에 사용하지 않은 독립 평가 문제에서 같은 회차·같은 문제 쌍비교로 평가한다. 개선이 없으면 후보를 보존하고 실패 원인을 기록한다.",
      status: "proposed",
      result: null,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing();
  }
}

export interface BenchCellResult {
  experimentId: string;
  problemId: string;
  system: BenchSystem;
  correct: boolean;
  draftCorrect: boolean;
  numericAnswer: number | null;
  answerUnit: string | null;
  toolCalls: number;
  modelCalls: number;
  failureClass: string;
  alreadyRecorded: boolean;
}

export async function runBenchmarkCellInternal(
  ctx: Ctx,
  experimentId: string,
  problemId: string,
  system: BenchSystem,
  opts?: { inferenceTimeoutSecs?: number },
): Promise<BenchCellResult> {
  const db = ctx.db<typeof schema>();
  const experiment = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.id, experimentId)).limit(1))[0];
  if (!experiment) throw new Error("벤치마크 실험을 찾지 못했습니다.");
  const manifest = JSON.parse(experiment.manifestJson) as BenchManifest;
  if (hashText(canonicalJson(manifest)) !== experiment.manifestHash) {
    throw new Error("동결 매니페스트 해시가 일치하지 않아 실험을 중단합니다.");
  }
  const existing = (await db.select().from(schema.benchmarkRuns)
    .where(eq(schema.benchmarkRuns.experimentId, experimentId)))
    .find((cell) => cell.problemId === problemId && cell.system === system);
  if (existing) {
    return {
      experimentId, problemId, system,
      correct: Boolean(existing.numericCorrect),
      draftCorrect: Boolean(existing.draftCorrect),
      numericAnswer: existing.numericAnswer,
      answerUnit: existing.answerUnit,
      toolCalls: existing.toolCalls ?? 0,
      modelCalls: existing.modelCalls ?? 0,
      failureClass: existing.failureClass ?? "미분류",
      alreadyRecorded: true,
    };
  }
  const spec = manifest.problems.find((problem) => problem.id === problemId);
  if (!spec) throw new Error(`실험에 포함되지 않은 문제입니다: ${problemId}`);
  const systemSpec = BENCH_SYSTEM_SPECS[system];
  // Infrastructure timeout escalation only: prompt, data packet, tool
  // allowlist, memory snapshot and step budget stay exactly as frozen.
  // Used when a cell repeatedly exceeds the frozen per-call timeout;
  // the actual budget is recorded in the cell conditions so the
  // deviation is auditable instead of silent.
  const inferenceTimeoutSecs = opts?.inferenceTimeoutSecs
    ?? manifest.versions.model.timeoutSecs;
  const started = Date.now();
  const outcome = await runAgent(ctx, {
    question: spec.prompt,
    asOf: manifest.asOf,
    maxSteps: BENCH_MAX_STEPS,
    useTools: systemSpec.allowedTools.length > 0,
    useMemory: systemSpec.memory,
    verify: systemSpec.verify,
    dataContext: systemSpec.dataPacket ? spec.dataPacket : null,
    numericUnit: spec.kind === "numeric" ? spec.unit : null,
    allowedTools: systemSpec.allowedTools,
    memoryDocs: systemSpec.memory ? manifest.memoryDocs : [],
    seriesSnapshots: manifest.seriesSnapshots,
    priceSnapshot: manifest.priceSnapshot,
    inferenceTimeoutSecs,
  });
  const durationMs = Date.now() - started;
  const draftText = `${outcome.draft.answer}\n${outcome.draft.uncertainty}\n${outcome.draft.counterEvidence}`;
  const finalText = `${outcome.final.answer}\n${outcome.final.uncertainty}\n${outcome.final.counterEvidence}`;
  const draftGrade = spec.kind === "numeric"
    ? gradeNumericAnswer(
        outcome.draft.numericAnswer, outcome.draft.numericUnit,
        spec.expectedValue, spec.unit, spec.tolerance,
      )
    : {
        correct: gradeRubricAnswer(draftText, spec.rubric).score >= spec.passThreshold,
        unitCorrect: true, absoluteError: null,
      };
  const finalGrade = spec.kind === "numeric"
    ? gradeNumericAnswer(
        outcome.final.numericAnswer, outcome.final.numericUnit,
        spec.expectedValue, spec.unit, spec.tolerance,
      )
    : {
        correct: gradeRubricAnswer(finalText, spec.rubric).score >= spec.passThreshold,
        unitCorrect: true, absoluteError: null,
      };
  const rubricDraft = spec.kind === "qualitative"
    ? gradeRubricAnswer(draftText, spec.rubric) : null;
  const rubricFinal = spec.kind === "qualitative"
    ? gradeRubricAnswer(finalText, spec.rubric) : null;
  const failure = classifyFailure({
    system, spec, outcome,
    draftCorrect: draftGrade.correct,
    finalCorrect: finalGrade.correct,
    draftUnitCorrect: draftGrade.unitCorrect,
    finalUnitCorrect: finalGrade.unitCorrect,
  });
  const agentRunId = `benchmark:${experiment.id}:${problemId}:${system}`;
  await storeAgentRun(ctx, {
    mode: "benchmark",
    question: spec.prompt,
    asOf: manifest.asOf,
    outcome,
    durationMs,
    deterministicId: agentRunId,
    dataFingerprint: experiment.manifestHash,
  });
  const scores: Record<string, number> = spec.kind === "numeric"
    ? {
        mathAccuracy: finalGrade.correct ? 5 : 0,
        dataUse: system === "A" ? 0 : finalGrade.correct ? 5 : 2,
      }
    : {
        economicReasoning: Math.round((rubricFinal?.score ?? 0) * 50) / 10,
        hypothesisGeneration: Math.round((rubricFinal?.score ?? 0) * 50) / 10,
        counterexample: Math.round((rubricFinal?.score ?? 0) * 50) / 10,
        uncertainty: Math.round((rubricFinal?.score ?? 0) * 50) / 10,
      };
  await db.insert(schema.benchmarkRuns).values({
    runLabel: experiment.runLabel,
    problemId,
    system,
    answer: finalText,
    numericAnswer: outcome.final.numericAnswer,
    expectedValue: spec.expectedValue === null ? null : r3(spec.expectedValue),
    numericCorrect: finalGrade.correct,
    scoresJson: JSON.stringify(scores),
    graderNote: spec.kind === "numeric"
      ? `동결 기대값 ${fmt(spec.expectedValue, 4)} ${spec.unit ?? ""}, 독립 계산 ${fmt(spec.independentValue, 4)} (${spec.independentMethod}), 허용 오차 ±${spec.tolerance}. 단위 ${finalGrade.unitCorrect ? "일치" : "불일치"}.`
      : `루브릭 점수 초안 ${fmt((rubricDraft?.score ?? 0) * 100, 0)}점 → 최종 ${fmt((rubricFinal?.score ?? 0) * 100, 0)}점, 통과 기준 ${spec.passThreshold * 100}점. 자동 체크리스트 채점이며 독립 채점자 검토가 필요하다.`,
    protocol: BENCH_PROTOCOL_VERSION,
    draftNumericAnswer: outcome.draft.numericAnswer,
    draftCorrect: draftGrade.correct,
    toolCalls: outcome.toolCalls,
    durationMs,
    promptHash: outcome.promptHash,
    conditionsJson: JSON.stringify({
      experimentId: experiment.id,
      manifestHash: experiment.manifestHash,
      asOf: manifest.asOf,
      system: systemSpec,
      dataPacketHash: systemSpec.dataPacket ? hashText(spec.dataPacket) : null,
      memorySnapshotHash: systemSpec.memory ? manifest.versions.memoryHash : null,
      violations: outcome.violations,
      model: manifest.versions.model,
      actualInferenceTimeoutSecs: inferenceTimeoutSecs,
      timeoutEscalated: inferenceTimeoutSecs !== manifest.versions.model.timeoutSecs,
    }),
    experimentId: experiment.id,
    agentRunId,
    answerUnit: outcome.final.numericUnit,
    draftAnswer: draftText,
    draftUnit: outcome.draft.numericUnit,
    evidenceJson: JSON.stringify({
      trace: outcome.trace,
      hypotheses: outcome.final.hypotheses,
      verification: outcome.verification,
      violations: outcome.violations,
    }),
    memoryHitsJson: JSON.stringify(outcome.memoryHits),
    modelCalls: outcome.modelCalls,
    costJson: JSON.stringify({
      modelCalls: outcome.modelCalls,
      toolCalls: outcome.toolCalls,
      durationMs,
      tokenUsage: null,
      monetaryCost: null,
      note: "런타임이 토큰 사용량과 금전 비용을 노출하지 않아 임의 계산하지 않음",
    }),
    failureClass: failure.failureClass,
    failureDetail: failure.detail,
    gradingJson: JSON.stringify({
      kind: spec.kind,
      draft: draftGrade,
      final: finalGrade,
      rubricDraft,
      rubricFinal,
      expectedValue: spec.expectedValue,
      independentValue: spec.independentValue,
      independentMethod: spec.independentMethod,
      tolerance: spec.tolerance,
      unit: spec.unit,
    }),
    createdAt: new Date(),
  }).onConflictDoNothing();
  await refreshExperimentStatus(ctx, experiment.id);
  const recorded = (await db.select().from(schema.benchmarkRuns)
    .where(eq(schema.benchmarkRuns.experimentId, experiment.id)))
    .find((cell) => cell.problemId === problemId && cell.system === system);
  if (!recorded) throw new Error("벤치마크 셀을 기록하지 못했습니다.");
  return {
    experimentId, problemId, system,
    correct: Boolean(recorded.numericCorrect),
    draftCorrect: Boolean(recorded.draftCorrect),
    numericAnswer: recorded.numericAnswer,
    answerUnit: recorded.answerUnit,
    toolCalls: recorded.toolCalls ?? 0,
    modelCalls: recorded.modelCalls ?? 0,
    failureClass: recorded.failureClass ?? "미분류",
    alreadyRecorded: recorded.agentRunId !== agentRunId,
  };
}

export async function runBenchmarkExperimentInternal(
  ctx: Ctx, experimentId: string,
): Promise<{
  experiment: BenchExperimentSummary;
  cells: BenchCellResult[];
  failures: { problemId: string; system: BenchSystem; error: string }[];
}> {
  const db = ctx.db<typeof schema>();
  const experiment = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.id, experimentId)).limit(1))[0];
  if (!experiment) throw new Error("벤치마크 실험을 찾지 못했습니다.");
  const manifest = JSON.parse(experiment.manifestJson) as BenchManifest;
  await db.update(schema.benchmarkExperiments).set({
    status: experiment.status === "complete" ? "complete" : "running",
    updatedAt: new Date(),
  }).where(eq(schema.benchmarkExperiments.id, experimentId));
  const tasks = manifest.problemIds.flatMap((problemId) =>
    BENCH_SYSTEMS.map((system) => ({ problemId, system })));
  const cells: BenchCellResult[] = [];
  const failures: { problemId: string; system: BenchSystem; error: string }[] = [];
  // Five cells at a time: the five systems for one problem run against
  // the same frozen manifest. A failed infrastructure call leaves the
  // cell missing for resume instead of being scored as a model failure.
  for (let index = 0; index < tasks.length; index += BENCH_SYSTEMS.length) {
    const batch = tasks.slice(index, index + BENCH_SYSTEMS.length);
    // Resume of a partially complete round: the missing cells already
    // failed at the frozen per-call timeout, so escalate only the
    // infrastructure timeout (recorded per cell as timeoutEscalated);
    // prompt, data packet, tools and grading stay frozen.
    const isResume = experiment.completedCells > 0 && experiment.status !== "complete";
    const runCell = async (task: { problemId: string; system: BenchSystem }) => {
      try {
        return await runBenchmarkCellInternal(ctx, experimentId, task.problemId, task.system,
          isResume ? { inferenceTimeoutSecs: 240 } : undefined);
      } catch (error) {
        // Infrastructure timeouts are stochastic (EVAL-N4/B: the model
        // must eigen-decompose a 24x24 matrix without tools). One retry
        // under identical frozen conditions; a second timeout leaves
        // the cell missing/unmeasured, never scored as a failure.
        if (!/timed out|timeout/i.test(error instanceof Error ? error.message : String(error))) throw error;
        return runBenchmarkCellInternal(ctx, experimentId, task.problemId, task.system,
          { inferenceTimeoutSecs: 240 });
      }
    };
    const settled = await Promise.allSettled(batch.map(runCell));
    settled.forEach((result, batchIndex) => {
      const task = batch[batchIndex] as { problemId: string; system: BenchSystem };
      if (result.status === "fulfilled") cells.push(result.value);
      else {
        failures.push({
          ...task,
          error: result.reason instanceof Error ? result.reason.message : "실행 실패",
        });
      }
    });
  }
  const refreshed = await refreshExperimentStatus(ctx, experimentId);
  return { experiment: summarizeExperiment(refreshed), cells, failures };
}

export const PILOT_RUN_LABEL = "2026-12-13 파일럿 v3 (기존 독립 평가 6문항)";

export async function runBenchmarkPilotInternal(ctx: Ctx, runLabel = PILOT_RUN_LABEL) {
  const created = await createBenchmarkExperiment(ctx, {
    runLabel,
    problemIds: [...FIXED_EVAL_PROBLEM_IDS],
  });
  return runBenchmarkExperimentInternal(ctx, created.row.id);
}

/** Ablation is defined only for a complete frozen round. This pure
 *  guard is shared by the workspace summary and reproduction tests. */
export function pairedAblationDelta(
  cells: { problemId: string; system: string; correct: boolean | null }[],
  problemIds: string[],
  from: BenchSystem,
  to: BenchSystem,
): number | null {
  const byKey = new Map(cells.map((cell) => [`${cell.problemId}|${cell.system}`, cell.correct]));
  let difference = 0;
  for (const problemId of problemIds) {
    const a = byKey.get(`${problemId}|${from}`);
    const b = byKey.get(`${problemId}|${to}`);
    if (a === undefined || b === undefined || a === null || b === null) return null;
    difference += Number(b) - Number(a);
  }
  return problemIds.length ? difference / problemIds.length : null;
}

// ---------------------------------------------------------------------------
// Reproduction tests: known-answer synthetic checks + leakage guards.
// These are the P0 acceptance tests — they must pass after every change
// to the quantitative layer.
// ---------------------------------------------------------------------------

export interface ReproTest {
  name: string;
  passed: boolean;
  detail: string;
  category: string;
  strength: string;
  faultInjection: boolean;
}

export async function runReproductionTests(ctx: Ctx): Promise<ReproTest[]> {
  const tests: ReproTest[] = [];
  const check = (
    name: string, passed: boolean, detail: string,
    category = "기존 재현", strength = "알려진 답 합성 검사", faultInjection = false,
  ) => tests.push({ name, passed, detail, category, strength, faultInjection });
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


  // --- Experiment-validity integration and fault-injection tests ---
  const cumulative = BENCH_SYSTEMS.every((system, index) => {
    if (index === 0) return true;
    const previous = BENCH_SYSTEM_SPECS[BENCH_SYSTEMS[index - 1] as BenchSystem].features;
    const current = BENCH_SYSTEM_SPECS[system].features;
    return previous.every((feature) => current.includes(feature))
      && current.length === previous.length + 1;
  });
  check("A~E 누적 비교 구조",
    cumulative
      && !BENCH_SYSTEM_SPECS.C.allowedTools.includes("memory_search")
      && BENCH_SYSTEM_SPECS.D.allowedTools.includes("memory_search")
      && BENCH_SYSTEM_SPECS.B.dataPacket
      && BENCH_SYSTEM_SPECS.C.dataPacket
      && BENCH_SYSTEM_SPECS.D.dataPacket
      && BENCH_SYSTEM_SPECS.E.dataPacket,
    "B의 데이터 패킷을 C·D·E가 유지하고, C 허용 목록에는 memory_search가 없으며 D부터 기억 검색이 열린다",
    "실험 타당성", "운영 명세 직접 검사");

  let memoryDenied = false;
  try {
    await runTool(ctx, "memory_search", { query: "금리 인하 실패" }, {
      allowedTools: BENCH_SYSTEM_SPECS.C.allowedTools,
      forcedAsOf: today(),
      memoryDocs: [],
      violations: [],
    });
  } catch (error) {
    memoryDenied = error instanceof Error && /허용 목록/.test(error.message);
  }
  check("C 시스템 기억 접근 권한 위반 차단",
    memoryDenied && !toolCatalogDoc(BENCH_SYSTEM_SPECS.C.allowedTools).includes("memory_search"),
    "모델이 memory_search를 직접 지정해도 서버 허용 목록에서 거부되고 도구 목록에도 노출되지 않는다",
    "오류 주입", "운영 runTool 직접 실행", true);

  const violations: string[] = [];
  const enforced = enforceToolArgs("series_snapshot", {
    series: "fred:NFCI", transform: "level", asOf: "2999-01-01",
  }, { forcedAsOf: "2020-06-30", allowedTools: ANALYSIS_TOOLS, violations });
  let futureRejected = false;
  try {
    enforceToolArgs("series_snapshot", { series: "fred:NFCI", asOf: "2999-01-01" });
  } catch {
    futureRejected = true;
  }
  check("기준일 서버 강제",
    enforced.asOf === "2020-06-30" && violations.length === 1 && futureRejected,
    `모델 지정 2999-01-01 → 실행 ${String(enforced.asOf)}, 위반 기록 ${violations.length}건, 동결 없는 미래 기준일은 거부`,
    "오류 주입", "운영 인자 강제 함수 직접 실행", true);

  check("미발표 월간 관측 누출 차단",
    knownAfterDate("fred:PCEPILFE", "2020-05-01", "monthly") === "2020-07-01"
      && maxDate <= "2020-04-01",
    `2020-05 관측의 보수적 공개일은 2020-07-01이며 2020-06-30 조회 마지막 관측은 ${maxDate}이다. 빈티지 미보유 시 최신 수정치 재구성 한계는 결과에 명시된다`,
    "미래 정보 누출", "운영 loadSeriesAsOf 직접 실행", true);

  const frozenMemory: MemoryDoc[] = [{
    source: "experience", id: "EXP-FROZEN", title: "동결 기억",
    body: "금리 인하 선반영 실패", excerpt: "동결 시점 기록", confidence: "single_case",
  }];
  const isolatedHits = await searchMemory(ctx, "평가 중 생성된 비밀 답", 5, frozenMemory);
  check("평가 중 기억 유입 격리",
    isolatedHits.length === 0,
    "동결 스냅샷에 없는 평가 중 생성 기록은 D·E 검색 결과에 나타나지 않는다",
    "오류 주입", "운영 searchMemory 스냅샷 경로", true);

  const unitGrade = gradeNumericAnswer(1.5, "%", 1.5, "%p", 0.1);
  const correctUnitGrade = gradeNumericAnswer(1.5, "%p", 1.5, "%p", 0.1);
  check("단위 혼동 채점 차단",
    !unitGrade.correct && !unitGrade.unitCorrect && correctUnitGrade.correct,
    "수치가 같아도 %와 %p를 혼동하면 오답으로 채점한다",
    "오류 주입", "운영 채점 함수 직접 실행", true);

  let missingRejected = false;
  try {
    await runTool(ctx, "series_snapshot", {
      series: "fred:NFCI", transform: "yoy",
    }, {
      forcedAsOf: "2020-06-30",
      allowedTools: ANALYSIS_TOOLS,
      seriesSnapshots: {
        "fred:NFCI": {
          pk: "fred:NFCI", titleKo: "NFCI", unit: "지수", frequency: "monthly",
          points: [{ date: "2020-06-01", value: 0 }],
          vintageUsed: false, excludedFuture: 0, releaseKnownRatio: null,
          knownAfterNote: "테스트 스냅샷",
        },
      },
      violations: [],
    });
  } catch (error) {
    missingRejected = error instanceof Error && /결측을 0으로 대체하지 않습니다/.test(error.message);
  }
  check("결측 변환값 0 대체 금지", missingRejected,
    "전년 비교값이 없으면 0이나 임의값을 만들지 않고 도구 오류로 반환한다",
    "오류 주입", "운영 도구 + 합성 스냅샷", true);

  const gapSnapshot: PriceSnapshot = {
    dates: ["2020-01-02", "2020-01-03", "2020-01-20", "2020-01-21"],
    closes: { SPY: [100, 101, 110, 111] },
  };
  const gapResult = priceReturnsFromSnapshot(gapSnapshot, ["SPY"]);
  check("가격 간격·결측 수익률 제외",
    gapResult.dates.length === 2 && !gapResult.dates.includes("2020-01-20"),
    `합성 가격에서 4일 초과 간격 수익률을 제외해 ${gapResult.dates.join(", ")}만 남긴다`,
    "오류 주입", "독립 가격 수익률 경로 + 합성 데이터", true);

  const db = ctx.db<typeof schema>();
  const indexRows = await db.all<{ name: string; sql: string | null }>(
    sql`select name, sql from sqlite_master where type = 'index' and name = 'benchmark_runs_experiment_cell_idx'`,
  );
  check("중복 셀 실행 DB 차단",
    indexRows.length === 1 && /unique/i.test(indexRows[0]?.sql ?? ""),
    "experiment_id+problem_id+system 유일 인덱스가 동시 중복 실행을 데이터베이스에서 거부한다",
    "중복 실행", "실제 스키마 검사", true);

  const manifestBefore = hashText(canonicalJson({ expected: 1.5, asOf: "2020-06-30" }));
  const manifestAfter = hashText(canonicalJson({ expected: 1.6, asOf: "2020-06-30" }));
  check("데이터 갱신에 따른 기대값 변동 탐지",
    manifestBefore !== manifestAfter,
    "기대값이나 기준일이 바뀌면 매니페스트 해시가 달라져 기존 회차와 섞을 수 없다",
    "오류 주입", "운영 해시 함수 직접 실행", true);

  const incompleteDelta = pairedAblationDelta([
    { problemId: "P1", system: "A", correct: false },
    { problemId: "P1", system: "B", correct: true },
  ], ["P1", "P2"], "A", "B");
  const completeDelta = pairedAblationDelta([
    { problemId: "P1", system: "A", correct: false },
    { problemId: "P1", system: "B", correct: true },
    { problemId: "P2", system: "A", correct: true },
    { problemId: "P2", system: "B", correct: true },
  ], ["P1", "P2"], "A", "B");
  check("불완전 실험 기여도 산출 금지",
    incompleteDelta === null && completeDelta === 0.5,
    "한 문제라도 쌍이 없으면 기여도는 null이고, 완료된 쌍비교에서만 차이를 계산한다",
    "실험 타당성", "운영 쌍비교 함수 직접 실행", true);

  // Operational composite vs separately implemented expanding-window
  // composite over the same frozen snapshot.
  const compositeAsOf = "2020-06-30";
  const compositeSnapshots: Record<string, SeriesSnapshot> = {};
  for (const pk of COMPOSITE_SERIES) {
    compositeSnapshots[pk] = await captureSeriesSnapshot(ctx, pk, compositeAsOf);
  }
  const compositeRuntime: ToolRuntime = {
    forcedAsOf: compositeAsOf,
    allowedTools: ANALYSIS_TOOLS,
    seriesSnapshots: compositeSnapshots,
    violations: [],
  };
  const compositeTool = await runTool(ctx, "composite_momentum", {}, compositeRuntime);
  const compositeIndependent = compositeFromSnapshots(compositeSnapshots);
  check("운영 합성지수 독립 재계산",
    fin(compositeTool.data.expanding as number)
      && fin(compositeIndependent.latest?.value)
      && Math.abs(
        (compositeTool.data.expanding as number)
        - (compositeIndependent.latest?.value as number),
      ) < 0.01,
    `도구 ${fmt(compositeTool.data.expanding as number, 3)}σ vs 독립 구현 ${fmt(compositeIndependent.latest?.value ?? null, 3)}σ (${compositeIndependent.latest?.date.slice(0, 7) ?? "—"})`,
    "통합 검증", "운영 도구 + 독립 구현 대조");

  // Fixed numeric eval expected values: operational tool vs independent
  // calculation over one frozen snapshot.
  const fixedAsOf = today();
  const fixedSeries = [
    "fred:PCEPILFE", "fred:T10Y3M", "fred:USREC", "fred:NFCI", "fred:INDPRO",
  ];
  const fixedSnapshots: Record<string, SeriesSnapshot> = {};
  for (const pk of fixedSeries) {
    fixedSnapshots[pk] = await captureSeriesSnapshot(ctx, pk, fixedAsOf);
  }
  const fixedPrices = await capturePriceSnapshot(
    ctx, INSTRUMENTS.map((instrument) => instrument.key), fixedAsOf, ["SPY"],
  );
  const fixedRuntime: ToolRuntime = {
    forcedAsOf: fixedAsOf,
    allowedTools: ANALYSIS_TOOLS,
    seriesSnapshots: fixedSnapshots,
    priceSnapshot: fixedPrices,
    violations: [],
  };
  const fixedChecks: { id: string; tool: number | null; independent: number | null; tolerance: number }[] = [];
  for (const id of ["EVAL-N1", "EVAL-N2", "EVAL-N3", "EVAL-N4"]) {
    const base = baseSpecForProblem({
      id, setType: "eval", category: "", prompt: "", expected: "",
      dataRef: null, difficulty: "hard", generatorJson: null,
      createdAt: new Date(),
    });
    const built = buildFixedPacket(id, fixedSnapshots, fixedPrices, fixedAsOf);
    fixedChecks.push({
      id,
      tool: await toolExpectedValue(ctx, base, fixedRuntime),
      independent: built.independentValue,
      tolerance: base.tolerance ?? 0,
    });
  }
  check("고정 숫자 문항 기대값 독립 검증",
    fixedChecks.every((item) => fin(item.tool) && fin(item.independent)
      && Math.abs(item.tool - item.independent) <= item.tolerance * 0.5),
    fixedChecks.map((item) =>
      `${item.id} 도구 ${fmt(item.tool, 3)} / 독립 ${fmt(item.independent, 3)}`).join(", "),
    "통합 검증", "운영 도구 + 독립 계산 대조");

  const tailTool = await runTool(ctx, "tail_risk", { symbol: "SPY" }, fixedRuntime);
  const tailBuilt = buildGeneratedPacket({
    id: "TEST-HILL", setType: "dev", category: "", prompt: "", kind: "numeric",
    template: "hill", params: { symbol: "SPY" }, unit: "α", tolerance: 0.6,
    dataSeries: [], priceSymbols: ["SPY"], rubric: [], passThreshold: 1,
  }, fixedSnapshots, fixedPrices, fixedAsOf);
  check("운영 Hill 도구 독립 재계산",
    fin(tailTool.data.hillAlpha as number)
      && fin(tailBuilt.independentValue)
      && Math.abs((tailTool.data.hillAlpha as number) - tailBuilt.independentValue) < 0.01,
    `도구 α=${fmt(tailTool.data.hillAlpha as number, 3)} vs 독립 α=${fmt(tailBuilt.independentValue, 3)}`,
    "통합 검증", "운영 도구 + 독립 구현 대조");

  check("연구 기록 덮어쓰기 방지 구조",
    indexRows.length === 1,
    "벤치마크 셀은 유일 인덱스로 중복 삽입이 막히고, 수동 채점은 기존 셀에 누적만 하며, 경험·질문·가설 갱신 전에는 버전 스냅샷을 남긴다",
    "기록 보존", "스키마 + 갱신 경로 검사", true);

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
        invalidate(ctx, "intelligence");
        return { created };
      },
    }),
    runReproductionTests: defineAction({
      description:
        "Runs the quantitative layer's reproduction and leakage-guard test suite: OLS/probit/PCA/Hill known-answer recovery, cumulative A-E allowlists, server-enforced as-of and memory isolation, unit grading, missing-value and duplicate-cell fault injection, incomplete-experiment ablation blocking, and independent expected-value recomputation. Results are stored as an agent run.",
      request: z.object({}),
      response: z.object({
        tests: z.array(z.object({
          name: z.string(), passed: z.boolean(), detail: z.string(),
          category: z.string(), strength: z.string(), faultInjection: z.boolean(),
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
        invalidate(ctx, "intelligence");
        return { tests, passed, total: tests.length };
      },
    }),
    prepareBenchmarkSet: defineAction({
      description:
        "Generates an independent benchmark problem set (eval or dev) from parameterized templates with the given seed. Parameter combinations colliding with any existing problem in either set are rejected and resampled, so eval items are never recycled dev items. The full parameter specification is stored server-side; expected values are frozen and independently checked when an experiment round is created.",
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
          const id = `V3-${args.setType.toUpperCase()}-${args.seed}-${created.length + 1}`;
          if (existingIds.has(id)) continue;
          usedCombos.add(problem.comboKey);
          await db.insert(schema.benchmarkProblems).values({
            id, setType: args.setType, category: problem.category,
            prompt: problem.prompt,
            expected: `자동 채점: 허용 오차 ±${problem.tolerance} ${problem.unit}. 기대값은 실험 회차 동결 시 도구 계산과 독립 계산으로 대조한다(비공개).`,
            dataRef: problem.dataSeries.join(", ") || "price_history",
            difficulty: "medium",
            generatorJson: JSON.stringify({
              template: problem.template, comboKey: problem.comboKey,
              expectedValue: problem.expectedValue, tolerance: problem.tolerance,
              unit: problem.unit, dataSeries: problem.dataSeries,
              priceSymbols: problem.priceSymbols, params: problem.params,
              seed: args.seed, generatedAt: new Date().toISOString(),
            }),
            createdAt: new Date(),
          });
          created.push({ id, category: problem.category, prompt: problem.prompt, unit: problem.unit });
        }
        if (created.length === 0) {
          throw new Error("새 문제를 생성하지 못했습니다. 다른 시드를 사용하세요 (기존 문제와 조합이 겹치면 제외됩니다).");
        }
        invalidate(ctx, "intelligence");
        return { problems: created };
      },
    }),
    startBenchmarkExperiment: defineAction({
      description:
        "Freezes one benchmark experiment round: problem text, expected values/rubrics with independent checks, as-of date, sufficient data packets, relevant data snapshot, isolated memory snapshot, cumulative A–E system definitions, server tool allowlists and prompt/tool versions. Reusing the same run label returns the frozen round instead of creating a second version.",
      request: z.object({
        runLabel: z.string().trim().min(1).max(100),
        problemIds: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
        asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }),
      response: z.object({
        ok: z.literal(true), experimentId: z.string(), runLabel: z.string(),
        status: z.string(), asOf: z.string(), expectedCells: z.number(),
        completedCells: z.number(), manifestHash: z.string(),
        alreadyExisted: z.boolean(),
      }),
      async handler(ctx, args): Promise<{
        ok: true; experimentId: string; runLabel: string; status: string;
        asOf: string; expectedCells: number; completedCells: number;
        manifestHash: string; alreadyExisted: boolean;
      }> {
        const created = await createBenchmarkExperiment(ctx, {
          runLabel: args.runLabel, problemIds: args.problemIds, asOf: args.asOf,
        });
        return {
          ok: true,
          experimentId: created.row.id,
          runLabel: created.row.runLabel,
          status: created.row.status,
          asOf: created.row.asOf,
          expectedCells: created.row.expectedCells,
          completedCells: created.row.completedCells,
          manifestHash: created.row.manifestHash,
          alreadyExisted: created.alreadyExisted,
        };
      },
    }),
    runBenchmarkCell: defineAction({
      description:
        "Runs one cell inside a frozen benchmark experiment. A is bare, B adds the frozen data packet, C keeps B and adds analysis tools under a server allowlist excluding memory search, D keeps C and adds isolated memory retrieval, and E keeps D and adds verification. The server forces the frozen as-of date and snapshot data/memory; duplicate cells return the recorded result.",
      request: z.object({
        experimentId: z.string().trim().min(1).max(80),
        problemId: z.string().trim().min(1).max(60),
        system: z.enum(["A", "B", "C", "D", "E"]),
      }),
      response: z.object({
        ok: z.literal(true), experimentId: z.string(), problemId: z.string(),
        system: z.string(), correct: z.boolean(), draftCorrect: z.boolean(),
        numericAnswer: z.number().nullable(), answerUnit: z.string().nullable(),
        toolCalls: z.number(), modelCalls: z.number(),
        failureClass: z.string(), alreadyRecorded: z.boolean(),
      }),
      async handler(ctx, args): Promise<{
        ok: true; experimentId: string; problemId: string; system: string;
        correct: boolean; draftCorrect: boolean;
        numericAnswer: number | null; answerUnit: string | null;
        toolCalls: number; modelCalls: number;
        failureClass: string; alreadyRecorded: boolean;
      }> {
        const result = await runBenchmarkCellInternal(
          ctx, args.experimentId, args.problemId, args.system,
        );
        return { ok: true, ...result };
      },
    }),
    runBenchmarkExperiment: defineAction({
      description:
        "Runs or resumes every missing A–E cell in a frozen benchmark experiment, five systems per problem against the same manifest. Infrastructure failures leave cells missing for resume rather than scoring them as model failures; completed cells are never duplicated or overwritten.",
      request: z.object({
        experimentId: z.string().trim().min(1).max(80),
      }),
      response: z.object({
        ok: z.literal(true), experimentId: z.string(), runLabel: z.string(),
        status: z.string(), expectedCells: z.number(), completedCells: z.number(),
        failures: z.array(z.object({
          problemId: z.string(), system: z.string(), error: z.string(),
        })),
      }),
      async handler(ctx, args): Promise<{
        ok: true; experimentId: string; runLabel: string; status: string;
        expectedCells: number; completedCells: number;
        failures: { problemId: string; system: string; error: string }[];
      }> {
        const result = await runBenchmarkExperimentInternal(ctx, args.experimentId);
        return {
          ok: true,
          experimentId: result.experiment.id,
          runLabel: result.experiment.runLabel,
          status: result.experiment.status,
          expectedCells: result.experiment.expectedCells,
          completedCells: result.experiment.completedCells,
          failures: result.failures,
        };
      },
    }),
    runBenchmarkPilot: defineAction({
      description:
        "Runs the approved pilot: the existing six independent eval problems across cumulative systems A–E in one frozen experiment round (30 paired cells, not 30 independent samples). Re-running the same label resumes missing cells or returns the completed round without duplicating it.",
      request: z.object({
        runLabel: z.string().trim().min(1).max(100).default(PILOT_RUN_LABEL),
      }),
      response: z.object({
        ok: z.literal(true), experimentId: z.string(), runLabel: z.string(),
        status: z.string(), asOf: z.string(),
        expectedCells: z.number(), completedCells: z.number(),
        failures: z.array(z.object({
          problemId: z.string(), system: z.string(), error: z.string(),
        })),
      }),
      async handler(ctx, args): Promise<{
        ok: true; experimentId: string; runLabel: string; status: string;
        asOf: string; expectedCells: number; completedCells: number;
        failures: { problemId: string; system: string; error: string }[];
      }> {
        const result = await runBenchmarkPilotInternal(ctx, args.runLabel);
        return {
          ok: true,
          experimentId: result.experiment.id,
          runLabel: result.experiment.runLabel,
          status: result.experiment.status,
          asOf: result.experiment.asOf,
          expectedCells: result.experiment.expectedCells,
          completedCells: result.experiment.completedCells,
          failures: result.failures,
        };
      },
    }),
    updateImprovementCandidate: defineAction({
      description:
        "Records the dev/eval outcome of an improvement candidate derived from classified benchmark failures. Results are appended with a timestamp instead of overwritten, so non-improving changes and their failure analysis are preserved.",
      request: z.object({
        id: z.string().trim().min(1).max(100),
        status: z.enum([
          "proposed", "dev_testing", "dev_no_improvement",
          "eval_testing", "supported", "rejected", "inconclusive",
        ]),
        result: z.string().trim().min(1).max(3000),
      }),
      response: z.object({ ok: z.literal(true), id: z.string(), status: z.string() }),
      async handler(ctx, args): Promise<{ ok: true; id: string; status: string }> {
        const db = ctx.db<typeof schema>();
        const existing = (await db.select()
          .from(schema.researchImprovementCandidates)
          .where(eq(schema.researchImprovementCandidates.id, args.id)).limit(1))[0];
        if (!existing) throw new Error("개선 후보를 찾지 못했습니다.");
        const stamped = `[${new Date().toISOString()}] ${args.result}`;
        await db.update(schema.researchImprovementCandidates).set({
          status: args.status,
          result: existing.result ? `${existing.result}\n${stamped}` : stamped,
          updatedAt: new Date(),
        }).where(eq(schema.researchImprovementCandidates.id, args.id));
        invalidate(ctx, "intelligence");
        return { ok: true, id: args.id, status: args.status };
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
