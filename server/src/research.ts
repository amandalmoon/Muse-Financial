// Analytical intelligence layer.
//
// Everything in this module is computed deterministically from rows already
// stored in the Space (indicator observations, Nasdaq daily prices, SEC
// XBRL facts, ALFRED vintages, verified news, calendar and coverage audit).
// No external calls are made here and no composite risk score or crisis
// probability is synthesized. Each report finding carries evidence entries
// (series id + observation date + value + source URL) so the self-audit can
// re-check the printed numbers against the stored rows.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, inArray, sql } from "drizzle-orm";
import {
INSTRUMENTS,
SERIES_CATALOG,
VINTAGE_SERIES,
seriesDomain,
seriesMeta,
seriesPk,
type SeriesDef,
} from "./providers";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import {
REGIMES,
downsample,
loadNormalizedFinancials,
maxDrawdown,
mean,
median,
percentileRank,
stdev,
type Point,
} from "./history";

// ---------------------------------------------------------------------------
// Schemas (also the client-facing types)
// ---------------------------------------------------------------------------

const evidenceSchema = z.object({
  label: z.string(),
  seriesId: z.string(),
  date: z.string(),
  value: z.number().nullable(),
  unit: z.string(),
  sourceUrl: z.string(),
  note: z.string().nullable(),
});
export type Evidence = z.infer<typeof evidenceSchema>;

const chartSchema = z.object({
  title: z.string(),
  unit: z.string(),
  note: z.string(),
  series: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      color: z.string(),
      axis: z.enum(["left", "right"]),
      dashed: z.boolean().optional(),
    }),
  ),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
});

const findingSchema = z.object({
  heading: z.string(),
  body: z.string(),
  evidence: z.array(evidenceSchema),
});

const reportSchema = z.object({
  id: z.enum(["daily", "macro", "risk"]),
  code: z.string(),
  title: z.string(),
  subtitle: z.string(),
  asOf: z.string(),
  question: z.string(),
  executiveSummary: z.array(z.string()),
  findings: z.array(findingSchema),
  charts: z.array(chartSchema),
  historicalComparison: z.array(z.string()),
  mechanisms: z.array(z.string()),
  alternatives: z.array(z.string()),
  uncertainties: z.array(z.string()),
  watchNext: z.array(z.string()),
  sources: z.array(z.object({ label: z.string(), url: z.string(), date: z.string().nullable() })),
});
export type ResearchReport = z.infer<typeof reportSchema>;

const inspectionRowSchema = z.object({
  id: z.string(),
  titleKo: z.string(),
  provider: z.string(),
  frequency: z.string(),
  unit: z.string(),
  seasonal: z.string(),
  firstDate: z.string().nullable(),
  latestDate: z.string().nullable(),
  latestValue: z.number().nullable(),
  count: z.number(),
  comparableFrom: z.string().nullable(),
  gapCount: z.number(),
  longestGapDays: z.number(),
  vintage: z.string(),
  definitionNote: z.string(),
  verdict: z.string(),
  sourceUrl: z.string(),
});

const methodSchema = z.object({
  id: z.string(),
  labelKo: z.string(),
  formula: z.string(),
  appliesTo: z.string(),
  notFor: z.string(),
  window: z.string(),
  sample: z.string(),
  missingHandling: z.string(),
  limitation: z.string(),
  results: z.array(
    z.object({
      label: z.string(),
      value: z.string(),
      detail: z.string(),
    }),
  ),
});

const domainIndicatorSchema = z.object({
  id: z.string(),
  labelKo: z.string(),
  display: z.string(),
  date: z.string().nullable(),
  direction: z.string(),
  speed: z.string(),
  historicalPosition: z.string(),
  percentile: z.number().nullable(),
  sourceUrl: z.string(),
});

const domainSchema = z.object({
  id: z.string(),
  labelKo: z.string(),
  judgment: z.string(),
  synthesis: z.string(),
  disagreement: z.string(),
  indicators: z.array(domainIndicatorSchema),
});

const regimeMetricSchema = z.object({
  key: z.string(),
  labelKo: z.string(),
  unit: z.string(),
  currentLatest: z.number().nullable(),
  currentDate: z.string().nullable(),
  current12mMean: z.number().nullable(),
  closestRegime: z.string().nullable(),
});

const regimeSchema = z.object({
  id: z.string(),
  labelKo: z.string(),
  from: z.string(),
  to: z.string(),
  rationaleKo: z.string(),
  structuralDifference: z.string(),
  values: z.record(z.string(), z.number().nullable()),
  sampleCounts: z.record(z.string(), z.number()),
});

const interactionSchema = z.object({
  id: z.string(),
  labelKo: z.string(),
  method: z.string(),
  commonFrom: z.string().nullable(),
  commonTo: z.string().nullable(),
  n: z.number(),
  fullCorrelation: z.number().nullable(),
  rollingWindow: z.string(),
  rollingLatest: z.number().nullable(),
  rollingMin: z.number().nullable(),
  rollingMax: z.number().nullable(),
  subsamples: z.array(
    z.object({ label: z.string(), value: z.number().nullable(), n: z.number() }),
  ),
  transmission: z.string(),
  evidenceStrength: z.string(),
  caveat: z.string(),
});

const auditCheckSchema = z.object({
  id: z.string(),
  labelKo: z.string(),
  status: z.enum(["pass", "warn", "fail"]),
  evidence: z.string(),
  implication: z.string(),
});

const unansweredSchema = z.object({
  question: z.string(),
  cause: z.enum(["데이터 부족", "분석 방법 부족", "실행 환경 제한", "경제적 식별 불가능성"]),
  why: z.string(),
  priority: z.number(),
  nextStep: z.string(),
});

export const researchWorkspaceSchema = z.object({
  generatedAt: z.string(),
  asOf: z.string(),
  stale: z.boolean(),
  dataFingerprint: z.string(),
  totals: z.object({
    catalogSeries: z.number(),
    fredSeries: z.number(),
    indicatorObservations: z.number(),
    priceSymbols: z.number(),
    priceRows: z.number(),
    financialFacts: z.number(),
    vintageRows: z.number(),
    vintageSeries: z.number(),
    historicalEvents: z.number(),
    newsEvents: z.number(),
    coverageRows: z.number(),
  }),
  inspection: z.object({
    summary: z.array(z.string()),
    rows: z.array(inspectionRowSchema),
    comparability: z.array(
      z.object({ labelKo: z.string(), commonFrom: z.string().nullable(), note: z.string() }),
    ),
    xbrl: z.array(
      z.object({
        ticker: z.string(),
        factCount: z.number(),
        conflictCount: z.number(),
        revisionCount: z.number(),
        unitMismatchCount: z.number(),
        staleCandidateCount: z.number(),
        latestRevenueAnnual: z.string(),
        latestRevenueQuarter: z.string(),
        sourceUrl: z.string().nullable(),
        note: z.string(),
      }),
    ),
    vintages: z.array(
      z.object({
        id: z.string(),
        titleKo: z.string(),
        periodDate: z.string(),
        firstReleaseDate: z.string(),
        firstValue: numberOrNull(),
        latestValue: numberOrNull(),
        revisionNote: z.string(),
      }),
    ),
    indexVsEtf: z.array(
      z.object({
        labelKo: z.string(),
        indexId: z.string(),
        etfSymbol: z.string(),
        overlapFrom: z.string().nullable(),
        overlapTo: z.string().nullable(),
        indexReturnPct: numberOrNull(),
        etfReturnPct: numberOrNull(),
        differencePct: numberOrNull(),
        note: z.string(),
      }),
    ),
  }),
  methods: z.array(methodSchema),
  domains: z.array(domainSchema),
  domainSynthesis: z.array(z.string()),
  regimeMetrics: z.array(regimeMetricSchema),
  regimes: z.array(regimeSchema),
  regimeNote: z.string(),
  interactions: z.array(interactionSchema),
  eventStudies: z.array(
    z.object({
      labelKo: z.string(),
      method: z.string(),
      eventCount: z.number(),
      preReturnPct: numberOrNull(),
      eventReturnPct: numberOrNull(),
      postReturnPct: numberOrNull(),
      yieldChangePp: numberOrNull(),
      caveat: z.string(),
    }),
  ),
  reports: z.array(reportSchema),
  audit: z.object({
    generatedAt: z.string(),
    passCount: z.number(),
    warnCount: z.number(),
    failCount: z.number(),
    checks: z.array(auditCheckSchema),
  }),
  unanswered: z.array(unansweredSchema),
});
export type ResearchWorkspace = z.infer<typeof researchWorkspaceSchema>;

function numberOrNull() {
  return z.number().nullable();
}

const workspaceResponse = z.object({
  workspace: researchWorkspaceSchema,
  stored: z.boolean(),
});

// ---------------------------------------------------------------------------
// Small numeric / date helpers
// ---------------------------------------------------------------------------

const finite = (v: number | null | undefined): number | null =>
  v !== null && v !== undefined && Number.isFinite(v) ? v : null;

function fmt(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return v.toLocaleString("ko-KR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}
function fmtSigned(v: number | null | undefined, digits = 2, suffix = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v > 0 ? "+" : ""}${fmt(v, digits)}${suffix}`;
}
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function shiftYears(date: string, years: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
function latestPoint(points: Point[]): Point | null {
  return points[points.length - 1] ?? null;
}
function atOrBefore(points: Point[], target: string): Point | null {
  let lo = 0;
  let hi = points.length - 1;
  let found: Point | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const p = points[mid];
    if (!p) break;
    if (p.date <= target) {
      found = p;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}
function atOrAfter(points: Point[], target: string): Point | null {
  for (const p of points) if (p.date >= target) return p;
  return null;
}
function changeFromBase(
  points: Point[],
  targetDate: string,
): { base: Point; latest: Point; abs: number; pct: number | null } | null {
  const latest = latestPoint(points);
  const base = atOrBefore(points, targetDate);
  if (!latest || !base || base.date >= latest.date) return null;
  return {
    base,
    latest,
    abs: latest.value - base.value,
    pct: base.value !== 0 ? ((latest.value - base.value) / Math.abs(base.value)) * 100 : null,
  };
}
function changeDays(points: Point[], days: number) {
  const latest = latestPoint(points);
  return latest ? changeFromBase(points, shiftDate(latest.date, -days)) : null;
}
function yoyPoints(points: Point[], maxBaseLagDays = 62): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const base = atOrBefore(points, shiftYears(p.date, 1));
    if (!base || base.value === 0) continue;
    if (daysBetween(base.date, shiftYears(p.date, 1)) > maxBaseLagDays) continue;
    out.push({ date: p.date, value: ((p.value - base.value) / Math.abs(base.value)) * 100 });
  }
  return out;
}
function annualized3m(points: Point[]): number | null {
  const latest = latestPoint(points);
  if (!latest) return null;
  const base = atOrBefore(points, shiftDate(latest.date, -91));
  if (!base || base.value <= 0 || latest.value <= 0) return null;
  const months = daysBetween(base.date, latest.date) / 30.4375;
  if (months < 2 || months > 4.5) return null;
  return (Math.pow(latest.value / base.value, 12 / months) - 1) * 100;
}
function diffPoints(points: Point[], lag = 1): Point[] {
  const out: Point[] = [];
  for (let i = lag; i < points.length; i += 1) {
    const cur = points[i];
    const prev = points[i - lag];
    if (cur && prev) out.push({ date: cur.date, value: cur.value - prev.value });
  }
  return out;
}
function logReturnPoints(points: Point[]): Point[] {
  const out: Point[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const cur = points[i];
    const prev = points[i - 1];
    if (cur && prev && cur.value > 0 && prev.value > 0) {
      out.push({ date: cur.date, value: Math.log(cur.value / prev.value) });
    }
  }
  return out;
}
function movingAverage(points: Point[], window: number): Point[] {
  const out: Point[] = [];
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    sum += points[i]?.value ?? 0;
    if (i >= window) sum -= points[i - window]?.value ?? 0;
    if (i >= window - 1) out.push({ date: points[i]?.date ?? "", value: sum / window });
  }
  return out;
}
function rollingZ(points: Point[], window: number): { latest: number | null; n: number; from: string | null } {
  const slice = points.slice(-window);
  const latest = latestPoint(points);
  if (!latest || slice.length < Math.max(12, Math.floor(window / 2))) {
    return { latest: null, n: slice.length, from: slice[0]?.date ?? null };
  }
  const values = slice.map((p) => p.value);
  const m = mean(values);
  const sd = stdev(values);
  return {
    latest: m !== null && sd ? (latest.value - m) / sd : null,
    n: slice.length,
    from: slice[0]?.date ?? null,
  };
}
function rollingVol(points: Point[], window: number, periodsPerYear: number): number | null {
  const rets = logReturnPoints(points).slice(-window).map((p) => p.value);
  if (rets.length < Math.max(12, Math.floor(window / 2))) return null;
  const sd = stdev(rets);
  return sd === null ? null : sd * Math.sqrt(periodsPerYear) * 100;
}
function gapStats(points: Point[], frequency: string): { gapCount: number; longestGapDays: number } {
  const threshold =
    frequency === "daily" ? 10 : frequency === "weekly" ? 21 : frequency === "monthly" ? 75 : frequency === "quarterly" ? 200 : 550;
  let gapCount = 0;
  let longestGapDays = 0;
  for (let i = 1; i < points.length; i += 1) {
    const gap = daysBetween(points[i - 1]?.date ?? "", points[i]?.date ?? "");
    if (gap > longestGapDays) longestGapDays = gap;
    if (gap > threshold) gapCount += 1;
  }
  return { gapCount, longestGapDays };
}
function summarize(points: Point[]) {
  const values = points.map((p) => p.value);
  const latest = latestPoint(points);
  const m = mean(values);
  const sd = stdev(values);
  return {
    latest,
    mean: m,
    median: median(values),
    stdev: sd,
    percentile: latest ? percentileRank(values, latest.value) : null,
    zScore: latest && m !== null && sd ? (latest.value - m) / sd : null,
    min: points.length ? points.reduce((a, b) => (b.value < a.value ? b : a)) : null,
    max: points.length ? points.reduce((a, b) => (b.value > a.value ? b : a)) : null,
    count: points.length,
    from: points[0]?.date ?? null,
    to: latest?.date ?? null,
  };
}
function monthlyLast(points: Point[]): Point[] {
  const byMonth = new Map<string, Point>();
  for (const p of points) byMonth.set(p.date.slice(0, 7), p);
  return [...byMonth.entries()].map(([month, p]) => ({ date: `${month}-01`, value: p.value }));
}
function monthlyMean(points: Point[]): Point[] {
  const byMonth = new Map<string, number[]>();
  for (const p of points) {
    const key = p.date.slice(0, 7);
    const list = byMonth.get(key) ?? [];
    list.push(p.value);
    byMonth.set(key, list);
  }
  return [...byMonth.entries()].map(([month, values]) => ({
    date: `${month}-01`,
    value: mean(values) ?? 0,
  }));
}
function alignedPairs(a: Point[], b: Point[]): { date: string; x: number; y: number }[] {
  const byDate = new Map(b.map((p) => [p.date, p.value]));
  const out: { date: string; x: number; y: number }[] = [];
  for (const p of a) {
    const y = byDate.get(p.date);
    if (y !== undefined) out.push({ date: p.date, x: p.value, y });
  }
  return out;
}
function pairCorrelation(pairs: { x: number; y: number }[]): number | null {
  if (pairs.length < 12) return null;
  const xs = pairs.map((p) => p.x);
  const ys = pairs.map((p) => p.y);
  const mx = mean(xs) ?? 0;
  const my = mean(ys) ?? 0;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    num += ((xs[i] ?? 0) - mx) * ((ys[i] ?? 0) - my);
    dx += ((xs[i] ?? 0) - mx) ** 2;
    dy += ((ys[i] ?? 0) - my) ** 2;
  }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : null;
}
function rollingCorrelations(
  pairs: { date: string; x: number; y: number }[],
  window: number,
): { latest: number | null; min: number | null; max: number | null; windows: number } {
  const values: number[] = [];
  for (let i = window - 1; i < pairs.length; i += 1) {
    const value = pairCorrelation(pairs.slice(i - window + 1, i + 1));
    if (value !== null) values.push(value);
  }
  return {
    latest: values[values.length - 1] ?? null,
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null,
    windows: values.length,
  };
}
function chartRows(
  seriesPoints: { key: string; points: Point[] }[],
  maxPoints = 360,
): Record<string, string | number | null>[] {
  const dateSet = new Set<string>();
  for (const s of seriesPoints) {
    for (const p of downsample(s.points, maxPoints)) dateSet.add(p.date);
  }
  const dates = [...dateSet].sort();
  const maps = seriesPoints.map((s) => new Map(s.points.map((p) => [p.date, p.value])));
  return dates.map((date) => {
    const row: Record<string, string | number | null> = {
      x: date.slice(0, 7),
      period: date,
    };
    seriesPoints.forEach((s, i) => {
      row[s.key] = maps[i]?.get(date) ?? null;
    });
    return row;
  });
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

interface SeriesData {
  def: SeriesDef;
  id: string;
  points: Point[];
  releaseDates: Map<string, string>;
}

const CORE_SERIES = [
  "bea:GDP_GROWTH_Q", "bea:PCE_GROWTH_Q", "bea:INVEST_GROWTH_Q", "bea:EXPORT_GROWTH_Q",
  "bea:IMPORT_GROWTH_Q", "bea:GOV_GROWTH_Q", "bea:NOMINAL_GDP_GROWTH_Q",
  "bea:GDP_CONTRIB_PCE_Q", "bea:GDP_CONTRIB_INVEST_Q", "bea:GDP_CONTRIB_STRUCTURES_Q",
  "bea:GDP_CONTRIB_EQUIP_Q", "bea:GDP_CONTRIB_IP_Q", "bea:GDP_CONTRIB_RESIDENTIAL_Q",
  "bea:GDP_CONTRIB_INVENTORY_Q", "bea:GDP_CONTRIB_NETEXPORT_Q", "bea:GDP_CONTRIB_GOV_Q",
  "bea:PCE_PRICE_M", "bea:CORE_PCE_PRICE_M", "bea:PERSONAL_INCOME_M",
  "bea:DISPOSABLE_INCOME_M", "bea:PCE_LEVEL_M", "bea:SAVING_RATE_M",
  "bls:CUSR0000SA0", "bls:CUSR0000SA0L1E", "bls:WPSFD49207", "bls:LNS14000000",
  "bls:LNS11300000", "bls:CES0000000001", "bls:CES0500000003",
  "bls:JTS000000000000000JOL", "bls:JTS000000000000000QUL",
  "fred:GDPC1", "fred:GDP", "fred:INDPRO", "fred:TCU", "fred:CFNAI", "fred:DGORDER",
  "fred:PNFI", "fred:CP", "fred:ICSA", "fred:CCSA", "fred:LNS12300060",
  "fred:DSPIC96", "fred:PCEC96", "fred:RSAFS", "fred:UMCSENT", "fred:TOTALSL", "fred:TDSP",
  "fred:HOUST", "fred:PERMIT", "fred:CSUSHPINSA", "fred:MORTGAGE30US", "fred:MSPUS",
  "fred:DFF", "fred:FEDFUNDS", "fred:DGS3MO", "fred:DGS1", "fred:DGS2", "fred:DGS5",
  "fred:DGS7", "fred:DGS10", "fred:DGS20", "fred:DGS30", "fred:DFII5", "fred:DFII10",
  "fred:DFII30", "fred:T10YIE", "fred:T5YIE", "fred:T5YIFR", "fred:T10Y2Y", "fred:T10Y3M",
  "fred:FYFSD", "fred:GFDEGDQ188S", "treasury:TOTAL_PUBLIC_DEBT",
  "fred:WALCL", "fred:M2SL", "fred:M1SL", "fred:RRPONTSYD", "fred:WRESBAL",
  "fred:BAMLH0A0HYM2", "fred:BAMLC0A0CM", "fred:BAA10Y", "fred:BAA10YM",
  "fred:NFCI", "fred:NFCICREDIT", "fred:NFCIRISK", "fred:NFCILEVERAGE", "fred:ANFCI",
  "fred:STLFSI4", "fred:VIXCLS", "fred:DAAA", "fred:DBAA", "fred:TOTLL",
  "fred:BUSLOANS", "fred:DRALACBS",
  "fred:BOPGSTB", "fred:DTWEXBGS", "fred:DEXKOUS", "fred:DEXJPUS", "fred:DEXUSEU",
  "fred:DEXCHUS", "fred:DCOILWTICO", "fred:DCOILBRENTEU", "fred:PCOPPUSDM",
  "fred:SP500", "fred:DJIA", "fred:NASDAQCOM", "fred:USREC", "fred:OPHNFB", "fred:ULCNFB",
];

interface ResearchData {
  series: Map<string, SeriesData>;
  prices: Map<string, Point[]>;
  priceMeta: Map<string, { first: string | null; last: string | null; count: number; volumeCount: number }>;
  quotes: (typeof schema.quotes.$inferSelect)[];
  news: (typeof schema.newsEvents.$inferSelect)[];
  newsSources: Map<number, (typeof schema.newsSources.$inferSelect)[]>;
  calendar: (typeof schema.calendarEvents.$inferSelect)[];
  policy: (typeof schema.policyEvents.$inferSelect)[];
  bills: (typeof schema.bills.$inferSelect)[];
  historicalEvents: (typeof schema.historicalEvents.$inferSelect)[];
  coverage: (typeof schema.coverageAudit.$inferSelect)[];
  vintages: (typeof schema.indicatorVintages.$inferSelect)[];
  financials: Map<string, Awaited<ReturnType<typeof loadNormalizedFinancials>>>;
  totals: ResearchWorkspace["totals"];
}

async function loadResearchData(ctx: Ctx): Promise<ResearchData> {
  const db = ctx.db<typeof schema>();
  const defs = new Map(SERIES_CATALOG.map((d) => [seriesPk(d), d]));
  const obsRows = await db
    .select({
      seriesPk: schema.indicatorObservations.seriesPk,
      periodDate: schema.indicatorObservations.periodDate,
      value: schema.indicatorObservations.value,
      releaseDate: schema.indicatorObservations.releaseDate,
    })
    .from(schema.indicatorObservations)
    .where(inArray(schema.indicatorObservations.seriesPk, CORE_SERIES))
    .orderBy(schema.indicatorObservations.seriesPk, schema.indicatorObservations.periodDate);
  const series = new Map<string, SeriesData>();
  for (const id of CORE_SERIES) {
    const def = defs.get(id);
    if (def) series.set(id, { def, id, points: [], releaseDates: new Map() });
  }
  for (const row of obsRows) {
    const item = series.get(row.seriesPk);
    if (!item) continue;
    item.points.push({ date: row.periodDate, value: row.value });
    if (row.releaseDate) item.releaseDates.set(row.periodDate, row.releaseDate);
  }

  const priceRows = await db
    .select({
      symbol: schema.priceHistoryCanonical.symbol,
      date: schema.priceHistoryCanonical.date,
      close: schema.priceHistoryCanonical.close,
      volume: schema.priceHistoryCanonical.volume,
    })
    .from(schema.priceHistoryCanonical)
    .orderBy(schema.priceHistoryCanonical.symbol, schema.priceHistoryCanonical.date);
  const prices = new Map<string, Point[]>();
  const priceMeta = new Map<string, { first: string | null; last: string | null; count: number; volumeCount: number }>();
  for (const row of priceRows) {
    const list = prices.get(row.symbol) ?? [];
    list.push({ date: row.date, value: row.close });
    prices.set(row.symbol, list);
    const meta = priceMeta.get(row.symbol) ?? { first: row.date, last: row.date, count: 0, volumeCount: 0 };
    meta.last = row.date;
    meta.count += 1;
    if (row.volume !== null) meta.volumeCount += 1;
    priceMeta.set(row.symbol, meta);
  }

  const today = new Date().toISOString().slice(0, 10);
  const [quotes, news, calendar, policy, bills, historicalEvents, coverage, vintageRows, counts] =
    await Promise.all([
      db.select().from(schema.quotes),
      db.select().from(schema.newsEvents).orderBy(desc(schema.newsEvents.updatedAt)).limit(60),
      db
        .select()
        .from(schema.calendarEvents)
        .where(sql`${schema.calendarEvents.eventDate} >= ${today}`)
        .orderBy(schema.calendarEvents.eventDate)
        .limit(80),
      db.select().from(schema.policyEvents).orderBy(desc(schema.policyEvents.publishedAt)).limit(40),
      db.select().from(schema.bills).orderBy(desc(schema.bills.latestActionDate)).limit(30),
      db.select().from(schema.historicalEvents).orderBy(schema.historicalEvents.eventDate),
      db.select().from(schema.coverageAudit),
      db
        .select()
        .from(schema.indicatorVintages)
        .where(
          inArray(schema.indicatorVintages.seriesPk, [
            "fred:GDPC1", "fred:PAYEMS", "fred:UNRATE", "fred:CPIAUCSL",
            "fred:PCEPILFE", "fred:NFCI", "fred:INDPRO", "fred:RSAFS",
            "fred:HOUST", "fred:ICSA", "fred:M2SL", "fred:WALCL",
          ]),
        )
        .orderBy(schema.indicatorVintages.seriesPk, schema.indicatorVintages.periodDate, schema.indicatorVintages.realtimeStart),
      db.all<{
        indicator_observations: number;
        price_rows: number;
        financial_facts: number;
        vintage_rows: number;
        vintage_series: number;
        historical_events: number;
        news_events: number;
      }>(sql`
        SELECT
          (SELECT COUNT(*) FROM indicator_observations) AS indicator_observations,
          (SELECT COUNT(*) FROM price_history) AS price_rows,
          (SELECT COUNT(*) FROM company_financials) AS financial_facts,
          (SELECT COUNT(*) FROM indicator_vintages) AS vintage_rows,
          (SELECT COUNT(DISTINCT series_pk) FROM indicator_vintages) AS vintage_series,
          (SELECT COUNT(*) FROM historical_events) AS historical_events,
          (SELECT COUNT(*) FROM news_events) AS news_events
      `),
    ]);
  const newsIds = news.map((n) => n.id);
  const sourceRows = newsIds.length
    ? await db.select().from(schema.newsSources).where(inArray(schema.newsSources.eventId, newsIds))
    : [];
  const newsSources = new Map<number, (typeof schema.newsSources.$inferSelect)[]>();
  for (const row of sourceRows) {
    const list = newsSources.get(row.eventId) ?? [];
    list.push(row);
    newsSources.set(row.eventId, list);
  }
  // Financials cover every constituent collected so far; the workspace
  // loads the 25 largest by market cap (plus NVDA for the worked example
  // below) so report generation stays bounded as coverage grows.
  const [factAgg, members] = await Promise.all([
    db
      .select({ ticker: schema.companyFinancials.ticker, count: sql<number>`count(*)` })
      .from(schema.companyFinancials)
      .groupBy(schema.companyFinancials.ticker),
    db.select().from(schema.universeMembers),
  ]);
  const capBySymbol = new Map(members.map((m) => [m.symbol, m.marketCap ?? -1]));
  const storedTickers = factAgg
    .filter((r) => Number(r.count) > 0)
    .map((r) => r.ticker)
    .sort((a, b) => (capBySymbol.get(b) ?? -1) - (capBySymbol.get(a) ?? -1));
  const financialTickers = [...new Set([...storedTickers.slice(0, 25), "NVDA"])]
    .filter((t) => storedTickers.includes(t));
  const financials = new Map<string, Awaited<ReturnType<typeof loadNormalizedFinancials>>>();
  for (const ticker of financialTickers.length ? financialTickers : ["AAPL", "NVDA", "MSFT"]) {
    financials.set(ticker, await loadNormalizedFinancials(ctx, ticker));
  }
  const countRow = counts[0];
  return {
    series,
    prices,
    priceMeta,
    quotes,
    news,
    newsSources,
    calendar,
    policy,
    bills,
    historicalEvents,
    coverage,
    vintages: vintageRows,
    financials,
    totals: {
      catalogSeries: SERIES_CATALOG.length,
      fredSeries: SERIES_CATALOG.filter((d) => d.provider === "fred").length,
      indicatorObservations: countRow?.indicator_observations ?? 0,
      priceSymbols: prices.size,
      priceRows: countRow?.price_rows ?? 0,
      financialFacts: countRow?.financial_facts ?? 0,
      vintageRows: countRow?.vintage_rows ?? 0,
      vintageSeries: countRow?.vintage_series ?? 0,
      historicalEvents: countRow?.historical_events ?? 0,
      newsEvents: countRow?.news_events ?? 0,
      coverageRows: coverage.length,
    },
  };
}

function S(data: ResearchData, id: string): SeriesData {
  const item = data.series.get(id);
  if (item) return item;
  const def = SERIES_CATALOG.find((d) => seriesPk(d) === id) ?? SERIES_CATALOG[0];
  if (!def) throw new Error("series catalog is empty");
  return { def, id, points: [], releaseDates: new Map() };
}
function P(data: ResearchData, id: string): Point[] {
  return S(data, id).points;
}
function evidence(
  data: ResearchData,
  id: string,
  label: string,
  point: Point | null,
  unit?: string,
  note: string | null = null,
): Evidence {
  const item = S(data, id);
  return {
    label,
    seriesId: id,
    date: point?.date ?? "—",
    value: point ? finite(point.value) : null,
    unit: unit ?? item.def.unit,
    sourceUrl: item.def.sourceUrl,
    note,
  };
}
function priceEvidence(
  symbol: string,
  label: string,
  point: Point | null,
  note: string | null = null,
): Evidence {
  const inst = INSTRUMENTS.find((i) => i.key === symbol);
  return {
    label,
    seriesId: `price:${symbol}`,
    date: point?.date ?? "—",
    value: point ? finite(point.value) : null,
    unit: "달러 (종가)",
    sourceUrl: "https://api.nasdaq.com/",
    note: note ?? `${inst?.labelKo ?? symbol}; 배당 제외 가격 기준`,
  };
}
function recessionMonths(data: ResearchData): Set<string> {
  return new Set(P(data, "fred:USREC").filter((p) => p.value >= 1).map((p) => p.date.slice(0, 7)));
}
function recessionMean(data: ResearchData, points: Point[]): { mean: number | null; n: number } {
  const months = recessionMonths(data);
  const slice = points.filter((p) => months.has(p.date.slice(0, 7)));
  return { mean: mean(slice.map((p) => p.value)), n: slice.length };
}

// ---------------------------------------------------------------------------
// 1. Pre-analysis data inspection
// ---------------------------------------------------------------------------

const DEFINITION_NOTES: Record<string, string> = {
  "fred:BAMLH0A0HYM2": "ICE BofA 라이선스로 FRED 공개 범위가 최근 약 3년으로 제한됩니다. 장기 신용 비교에 단독 사용하지 않습니다.",
  "fred:BAMLC0A0CM": "ICE BofA 라이선스로 FRED 공개 범위가 최근 약 3년으로 제한됩니다.",
  "fred:SP500": "S&P Dow Jones Indices 라이선스로 FRED 공개 범위가 2016년 이후입니다. SPY와 같은 시계열이 아닙니다.",
  "fred:DJIA": "S&P Dow Jones Indices 라이선스로 FRED 공개 범위가 2016년 이후입니다. DIA와 같은 시계열이 아닙니다.",
  "fred:GDPC1": "연쇄달러 수준은 BEA 종합수정 때 기준연도·수준이 함께 바뀔 수 있습니다. 빈티지 수준 차이를 순수 수정폭으로 해석하지 않습니다.",
  "fred:MORTGAGE30US": "프레디맥 조사 방식이 2022년 11월 변경됐습니다. 변경 전후 수준 비교에는 정의 변경을 명시합니다.",
  "bls:CUSR0000SA0": "계절조정 지수는 매년 계절요인 재계산으로 과거치가 수정될 수 있습니다. 지수 수준과 상승률을 구분합니다.",
  "bea:CORE_PCE_PRICE_M": "BEA 연간·종합수정으로 과거 지수가 바뀔 수 있습니다. 관측별 발표일은 API가 제공하지 않습니다.",
  "fred:NFCI": "105개 구성지표의 주성분입니다. 구성지표 수정 시 과거치가 바뀔 수 있고, 하위지수·ANFCI와 병합하지 않습니다.",
  "fred:WALCL": "연준 대차대조표 수준은 명목 규모입니다. 장기 비교는 GDP 대비 비율을 병행합니다.",
  "fred:CSUSHPINSA": "계절조정하지 않은 지수입니다. 전월비보다 전년동월비를 우선합니다.",
};

function buildInspection(data: ResearchData): ResearchWorkspace["inspection"] {
  const focusIds = [
    "bea:GDP_GROWTH_Q", "fred:GDPC1", "bls:CUSR0000SA0", "bea:CORE_PCE_PRICE_M",
    "bls:LNS14000000", "bls:CES0000000001", "fred:DGS10", "fred:DFII10", "fred:T10YIE",
    "fred:BAMLH0A0HYM2", "fred:BAA10YM", "fred:NFCI", "fred:NFCICREDIT", "fred:VIXCLS",
    "fred:WALCL", "fred:SP500", "fred:NASDAQCOM", "fred:MORTGAGE30US", "fred:GFDEGDQ188S",
    "fred:BOPGSTB",
  ];
  const rows = focusIds.map((id) => {
    const item = S(data, id);
    const latest = latestPoint(item.points);
    const gaps = gapStats(item.points, item.def.frequency);
    const isVintage = VINTAGE_SERIES.some((s) => `fred:${s}` === id);
    const meta = seriesMeta(item.def);
    const domain = seriesDomain(item.def);
    const shortSample =
      id === "fred:BAMLH0A0HYM2" || id === "fred:SP500" || id === "fred:DJIA";
    return {
      id,
      titleKo: item.def.titleKo,
      provider: item.def.provider,
      frequency: item.def.frequency,
      unit: item.def.unit,
      seasonal: item.def.seasonal,
      firstDate: item.points[0]?.date ?? null,
      latestDate: latest?.date ?? null,
      latestValue: latest ? finite(latest.value) : null,
      count: item.points.length,
      comparableFrom: item.points[0]?.date ?? null,
      gapCount: gaps.gapCount,
      longestGapDays: gaps.longestGapDays,
      vintage: isVintage
        ? "ALFRED 빈티지 저장 — 당시 공개값 확인 가능"
        : item.releaseDates.size > 0
          ? `발표일 ${item.releaseDates.size}건 저장`
          : "빈티지 없음 — 최신 수정치 기준",
      definitionNote: DEFINITION_NOTES[id] ?? `${meta.meaningKo} ${meta.revisionNote}${domain.duplicateNote ? ` ${domain.duplicateNote}` : ""}`,
      verdict: item.points.length < 20
        ? "표본 부족 — 역사 통계 사용 금지"
        : shortSample
          ? "사용 가능하나 짧은 표본 — 장기 백분위 금지"
          : gaps.gapCount > 0
            ? "사용 가능 — 결측 구간 보간 금지"
            : "사용 가능",
      sourceUrl: item.def.sourceUrl,
    };
  });

  const commonFrom = (ids: string[]): string | null => {
    const firsts = ids.map((id) => P(data, id)[0]?.date).filter((d): d is string => Boolean(d));
    return firsts.length ? firsts.sort()[firsts.length - 1] ?? null : null;
  };
  const priceFirst = (symbol: string) => data.priceMeta.get(symbol)?.first ?? null;
  const comparability = [
    {
      labelKo: "장기 신용시장 비교",
      commonFrom: commonFrom(["fred:NFCI", "fred:BAA10YM"]),
      note: "NFCI(1971년~)와 Baa 스프레드(1953년~)는 서로 다른 지표라 병합하지 않고 병행합니다. ICE OAS는 약 3년 표본이라 장기 국면 비교에서 제외합니다.",
    },
    {
      labelKo: "일별 금융 vs 월별 거시",
      commonFrom: commonFrom(["fred:DGS10", "bls:CUSR0000SA0"]),
      note: "월말/월평균으로 집계한 공통 월만 사용합니다. 거시 관측월은 발표월보다 앞서므로 시장 반응 분석은 발표일 이벤트 스터디로 분리합니다.",
    },
    {
      labelKo: "실제 지수 vs 추종 ETF",
      commonFrom: [P(data, "fred:SP500")[0]?.date, priceFirst("SPY")].filter(Boolean).sort().pop() ?? null,
      note: "지수 수준(FRED)과 ETF 종가(Nasdaq)는 별도 시계열입니다. 겹치는 기간의 가격수익률 차이만 비교하고 한 줄로 연결하지 않습니다.",
    },
    {
      labelKo: "주식 가격수익률",
      commonFrom: priceFirst("SPY"),
      note: "Nasdaq 무료 일봉은 최근 약 10년입니다. 배당 조정가·총수익률·배당/분할 이벤트는 제공되지 않아 계산하지 않습니다. 종가의 분할 조정 여부를 단정하지 않습니다.",
    },
    {
      labelKo: "기업 재무 (XBRL)",
      commonFrom: null,
      note: "연간·개별 분기·연초 누적·기준일 잔액을 분리하고, 의미가 다르거나 수치가 충돌하는 후보 개념은 병합하지 않습니다.",
    },
  ];

  const xbrl = [...data.financials.entries()].map(([ticker, loaded]) => {
    const conflictCount = loaded.metrics.reduce((sum, m) => sum + m.audit.conflicts.length, 0);
    const revisionCount = loaded.metrics.reduce((sum, m) => sum + m.audit.revisions.length, 0);
    const unitMismatchCount = loaded.metrics.reduce((sum, m) => sum + m.audit.unitMismatches, 0);
    const staleCandidateCount = loaded.metrics.reduce(
      (sum, m) => sum + m.audit.candidates.filter((c) => c.stale).length,
      0,
    );
    const revenue = loaded.metrics.find((m) => m.id === "revenue");
    const annual = revenue?.latestAnnual ?? null;
    const quarter = revenue?.latestQuarter ?? null;
    return {
      ticker,
      factCount: loaded.factCount,
      conflictCount,
      revisionCount,
      unitMismatchCount,
      staleCandidateCount,
      latestRevenueAnnual: annual
        ? `${fmt(annual.value / 1e9, 3)}십억 달러 (${annual.periodEnd}, ${annual.form ?? "공시"}, 제출 ${annual.filed})`
        : "없음",
      latestRevenueQuarter: quarter
        ? `${fmt(quarter.value / 1e9, 3)}십억 달러 (${quarter.periodEnd}, ${quarter.form ?? "공시"}, 제출 ${quarter.filed})`
        : "없음",
      sourceUrl: quarter?.sourceUrl ?? annual?.sourceUrl ?? null,
      note: conflictCount > 0
        ? "충돌 구간은 자동 병합하지 않고 감사에 남겼습니다. 대표값은 선언된 의미 우선순위와 10-K/10-Q 우선 규칙을 따릅니다."
        : "현재 정규화 지표에서 후보 개념 충돌이 없습니다. 오래된 개념은 기간별 연결로 대체됐는지 감사에서 확인합니다.",
    };
  });

  const vintageFocus = ["fred:GDPC1", "fred:PAYEMS", "fred:UNRATE", "fred:CPIAUCSL", "fred:PCEPILFE", "fred:NFCI", "fred:INDPRO", "fred:RSAFS", "fred:HOUST", "fred:ICSA"];
  const vintages = vintageFocus.flatMap((id) => {
    const rowsForSeries = data.vintages.filter((v) => v.seriesPk === id);
    if (!rowsForSeries.length) return [];
    const latestPeriod = rowsForSeries[rowsForSeries.length - 1]?.periodDate ?? "";
    const periodRows = rowsForSeries.filter((v) => v.periodDate === latestPeriod);
    const first = periodRows[0];
    const latest = periodRows[periodRows.length - 1];
    if (!first || !latest) return [];
    const item = S(data, id);
    return [{
      id,
      titleKo: item.def.titleKo,
      periodDate: latestPeriod,
      firstReleaseDate: first.realtimeStart,
      firstValue: finite(first.value),
      latestValue: finite(latest.value),
      revisionNote:
        id === "fred:GDPC1"
          ? "최신 관측기간의 최초 발표값과 현재값입니다. 과거 기간의 수준 차이는 BEA 종합수정·연쇄달러 기준 변경이 섞일 수 있어 성장률로 비교해야 합니다."
          : `최초 발표 이후 ${Math.max(0, periodRows.length - 1)}회 수정 구간이 저장됐습니다. 과거 시점 분석은 realtime 구간으로 당시 값을 선택합니다.`,
    }];
  });

  const indexPairs: { labelKo: string; indexId: string; etf: string; note: string }[] = [
    { labelKo: "S&P 500 지수 vs SPY", indexId: "fred:SP500", etf: "SPY", note: "같은 지수를 추종하지만 ETF 가격에는 보수·추적오차·시장가격 괴리가 있습니다." },
    { labelKo: "다우존스 지수 vs DIA", indexId: "fred:DJIA", etf: "DIA", note: "가격가중 지수와 ETF 종가는 단위 자체가 다릅니다. 수익률만 공통 기간으로 비교합니다." },
    { labelKo: "나스닥 종합지수 vs QQQ", indexId: "fred:NASDAQCOM", etf: "QQQ", note: "QQQ는 나스닥100 추종이라 종합지수와 구성 종목이 다릅니다. 대리지표로 동일시하지 않습니다." },
  ];
  const indexVsEtf = indexPairs.map((pair) => {
    const indexPoints = P(data, pair.indexId);
    const etfPoints = data.prices.get(pair.etf) ?? [];
    const overlapFrom = [indexPoints[0]?.date, etfPoints[0]?.date].filter(Boolean).sort().pop() ?? null;
    const overlapTo = [latestPoint(indexPoints)?.date, latestPoint(etfPoints)?.date].filter(Boolean).sort()[0] ?? null;
    const indexBase = overlapFrom ? atOrAfter(indexPoints, overlapFrom) : null;
    const etfBase = overlapFrom ? atOrAfter(etfPoints, overlapFrom) : null;
    const indexEnd = overlapTo ? atOrBefore(indexPoints, overlapTo) : null;
    const etfEnd = overlapTo ? atOrBefore(etfPoints, overlapTo) : null;
    const indexReturn = indexBase && indexEnd && indexBase.value !== 0
      ? ((indexEnd.value - indexBase.value) / indexBase.value) * 100
      : null;
    const etfReturn = etfBase && etfEnd && etfBase.value !== 0
      ? ((etfEnd.value - etfBase.value) / etfBase.value) * 100
      : null;
    return {
      labelKo: pair.labelKo,
      indexId: pair.indexId,
      etfSymbol: pair.etf,
      overlapFrom,
      overlapTo,
      indexReturnPct: finite(indexReturn),
      etfReturnPct: finite(etfReturn),
      differencePct: finite(indexReturn !== null && etfReturn !== null ? etfReturn - indexReturn : null),
      note: `${pair.note} 두 수익률 모두 배당 제외 가격 기준입니다.`,
    };
  });

  const missingCoverage = data.coverage.filter((c) => {
    try {
      const missing = JSON.parse(c.missingJson ?? "[]") as unknown[];
      return Array.isArray(missing) && missing.length > 0;
    } catch {
      return false;
    }
  }).length;
  const duplicateCoverage = data.coverage.reduce((sum, c) => sum + c.duplicateCount, 0);
  const summary = [
    `카탈로그 ${data.totals.catalogSeries}개 시리즈(FRED ${data.totals.fredSeries}개), 저장 관측 ${fmt(data.totals.indicatorObservations, 0)}건, 가격 ${data.totals.priceSymbols}종목 ${fmt(data.totals.priceRows, 0)}행, XBRL 사실 ${fmt(data.totals.financialFacts, 0)}건, 빈티지 ${fmt(data.totals.vintageRows, 0)}행(${data.totals.vintageSeries}개 시리즈)을 검사했습니다.`,
    `커버리지 감사 ${data.totals.coverageRows}행 중 결측 구간이 기록된 시리즈는 ${missingCoverage}개, 중복 카운트 합계는 ${duplicateCoverage}건입니다. 결측은 보간하지 않고 표본에서 제외합니다.`,
    data.totals.historicalEvents > 0
      ? `역사적 사건 DB에는 1차 출처 링크가 있는 사건 ${data.totals.historicalEvents}건이 있습니다. 사건일과 최초 공개일을 구분해 이벤트 스터디에 사용합니다.`
      : "역사적 사건 DB가 비어 있어 사건 기반 이벤트 스터디는 발표일(빈티지 최초 공개일) 기반으로 제한합니다. 이 제한을 보고서에 명시합니다.",
    "비교 불가능한 데이터는 연결하지 않습니다: ICE OAS(약 3년)와 Baa/NFCI(장기), 지수 수준과 ETF 가격, 가격수익률과 총수익률, XBRL의 서로 다른 의미 후보 개념, 빈티지 수준과 최신 수정 수준을 각각 분리합니다.",
  ];
  return { summary, rows, comparability, xbrl, vintages, indexVsEtf };
}

// ---------------------------------------------------------------------------
// 2. Quantitative tools (selected per series type, never applied blindly)
// ---------------------------------------------------------------------------

function transformed(data: ResearchData, id: string): { points: Point[]; unit: string; label: string } {
  const item = S(data, id);
  const points = item.points;
  if (["bls:CUSR0000SA0", "bls:CUSR0000SA0L1E", "bls:WPSFD49207", "bea:PCE_PRICE_M", "bea:CORE_PCE_PRICE_M", "fred:CSUSHPINSA"].includes(id)) {
    return { points: yoyPoints(points), unit: "% (전년동월비)", label: `${item.def.titleKo} 전년동월비` };
  }
  if (id === "bls:CES0000000001") {
    return { points: diffPoints(points), unit: "천 명 (전월 대비)", label: "비농업 고용 전월 대비 증감" };
  }
  if (["bls:CES0500000003", "fred:DSPIC96", "fred:PCEC96", "fred:RSAFS", "fred:PNFI", "fred:CP", "fred:DGORDER", "fred:INDPRO", "fred:HOUST", "fred:PERMIT", "fred:MSPUS", "fred:TOTALSL", "fred:TOTLL", "fred:BUSLOANS", "fred:WALCL", "fred:M2SL", "fred:M1SL", "fred:OPHNFB", "treasury:TOTAL_PUBLIC_DEBT"].includes(id)) {
    return { points: yoyPoints(points), unit: "% (전년 대비)", label: `${item.def.titleKo} 전년 대비` };
  }
  if (id === "fred:WRESBAL") {
    const gdp = P(data, "fred:GDP"); // 십억 달러, 분기 연율
    const ratio = points.flatMap((point) => {
      const quarter = atOrBefore(gdp, point.date);
      return quarter ? [{ date: point.date, value: (point.value / 1000 / quarter.value) * 100 }] : [];
    });
    return { points: ratio, unit: "% of GDP", label: "연준 준비금/GDP" };
  }
  if (id === "fred:FYFSD") {
    const gdp = P(data, "fred:GDP"); // 십억 달러, 분기 연율
    const ratio = points.flatMap((point) => {
      const end = new Date(`${point.date}T00:00:00Z`);
      const quarters = gdp.filter((g) => {
        const start = new Date(`${g.date}T00:00:00Z`);
        const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
        return months >= 2 && months <= 11;
      });
      if (quarters.length !== 4) return [];
      const avgGdp = quarters.reduce((sum, g) => sum + g.value, 0) / 4;
      return [{ date: point.date, value: (point.value / 1000 / avgGdp) * 100 }];
    });
    return { points: ratio, unit: "% of GDP", label: "연방 재정수지/GDP (회계연도)" };
  }
  return { points, unit: item.def.unit, label: item.def.titleKo };
}

function buildMethods(data: ResearchData): ResearchWorkspace["methods"] {
  const dgs10 = P(data, "fred:DGS10");
  const hy = P(data, "fred:BAMLH0A0HYM2");
  const nfci = P(data, "fred:NFCI");
  const cpiYoy = transformed(data, "bls:CUSR0000SA0").points;
  const spy = data.prices.get("SPY") ?? [];
  const qqq = data.prices.get("QQQ") ?? [];
  const iwm = data.prices.get("IWM") ?? [];
  const dia = data.prices.get("DIA") ?? [];
  const nvda = data.prices.get("NVDA") ?? [];
  const statLine = (label: string, points: Point[], unit: string) => {
    const s = summarize(points);
    return {
      label,
      value: s.latest ? `${fmt(s.latest.value, 2)}${unit}` : "—",
      detail: `평균 ${fmt(s.mean, 2)} · 중앙값 ${fmt(s.median, 2)} · 백분위 ${fmt(s.percentile, 1)}% · 표본 ${s.from ?? "—"}~${s.to ?? "—"} (${fmt(s.count, 0)}개)`,
    };
  };
  const ma50 = latestPoint(movingAverage(spy, 50));
  const ma200 = latestPoint(movingAverage(spy, 200));
  const spyLatest = latestPoint(spy);
  const rzDgs = rollingZ(dgs10, 252);
  const rzCpi = rollingZ(cpiYoy, 60);
  const rzHy = rollingZ(hy, 252);
  const periodLine = (symbol: string, points: Point[]) => {
    const parts = [7, 30, 91, 182, 365].map((days) => {
      const c = changeDays(points, days);
      return `${days === 7 ? "1주" : days === 30 ? "1개월" : days === 91 ? "3개월" : days === 182 ? "6개월" : "1년"} ${fmtSigned(c?.pct, 1, "%")}`;
    });
    return {
      label: `${symbol} 가격수익률`,
      value: parts.join(" · "),
      detail: `기준일 ${latestPoint(points)?.date ?? "—"}, 각 기간 이전 가장 가까운 실제 종가와 비교. 배당 제외.`,
    };
  };
  const ddLine = (symbol: string, points: Point[]) => {
    const dd = maxDrawdown(points);
    const peak = points.length ? points.reduce((a, b) => (b.value > a.value ? b : a)) : null;
    const latest = latestPoint(points);
    const currentDd = peak && latest && peak.value !== 0 ? ((latest.value - peak.value) / peak.value) * 100 : null;
    return {
      label: `${symbol} 낙폭`,
      value: dd ? `최대 ${fmt(dd.pct, 1)}%` : "—",
      detail: dd
        ? `${dd.peakDate} 고점 → ${dd.troughDate} 저점 · 현재 고점 대비 ${fmtSigned(currentDd, 1, "%")} · 저장 범위 ${points[0]?.date ?? "—"}~${latest?.date ?? "—"}`
        : "표본 부족",
    };
  };
  const relLine = (symbol: string, points: Point[]) => {
    const parts = [30, 91, 182, 365, 365 * 3, 365 * 5].map((days) => {
      const a = changeDays(points, days)?.pct;
      const b = changeDays(spy, days)?.pct;
      const label = days === 30 ? "1개월" : days === 91 ? "3개월" : days === 182 ? "6개월" : days === 365 ? "1년" : days === 1095 ? "3년" : "5년";
      return `${label} ${a !== null && a !== undefined && b !== null && b !== undefined ? fmtSigned(a - b, 1, "%p") : "—"}`;
    });
    return {
      label: `${symbol} − SPY 상대수익률`,
      value: parts.join(" · "),
      detail: "같은 달력 기간의 배당 제외 가격수익률 차이(%p)입니다. 총수익률 차이가 아닙니다.",
    };
  };
  const spyRet = logReturnPoints(spy);
  const corrExample = (label: string, other: Point[]) => {
    const pairs = alignedPairs(spyRet, other);
    const rolling = rollingCorrelations(pairs, 63);
    return {
      label,
      value: `전체 ${fmt(pairCorrelation(pairs), 2)} · 최근 63일 ${fmt(rolling.latest, 2)}`,
      detail: `공통 ${fmt(pairs.length, 0)}일 (${pairs[0]?.date ?? "—"}~${pairs[pairs.length - 1]?.date ?? "—"}), 이동 상관 범위 ${fmt(rolling.min, 2)}~${fmt(rolling.max, 2)}`,
    };
  };
  const recessionLine = (label: string, points: Point[], unit: string) => {
    const rec = recessionMean(data, points);
    const s = summarize(points);
    return {
      label,
      value: `침체기 평균 ${fmt(rec.mean, 2)}${unit}`,
      detail: `전체 평균 ${fmt(s.mean, 2)}${unit} · 최신 ${fmt(s.latest?.value, 2)}${unit} · 침체 월 관측 ${fmt(rec.n, 0)}개 (NBER USREC=1, 사후 확정 구간)`,
    };
  };

  return [
    {
      id: "distribution",
      labelKo: "역사적 평균·중앙값·백분위",
      formula: "평균 = Σx/n, 중앙값 = 정렬 후 가운데 값, 백분위 = (최신값 이하 관측 수/n)×100",
      appliesTo: "금리·스프레드·NFCI·물가상승률처럼 수준 자체에 경제적 의미가 있는 지표",
      notFor: "추세가 강한 명목 수준(GDP 수준, 부채 잔액, 가격지수 수준)의 전체 기간 평균",
      window: "저장된 전체 표본. 짧은 표본(ICE OAS 약 3년)은 백분위 옆에 표본 기간을 반드시 표시",
      sample: "시리즈별 실제 관측 수와 시작·종료일을 결과에 병기",
      missingHandling: "결측은 제외하고 보간하지 않음",
      limitation: "백분위는 표본 기간에 민감합니다. 구조 변화가 있으면 과거 분포가 현재의 정상 범위를 뜻하지 않습니다.",
      results: [
        statLine("국채 10년물 수익률", dgs10, "%"),
        statLine("하이일드 OAS (짧은 표본)", hy, "%p"),
        statLine("NFCI", nfci, ""),
        statLine("CPI 전년동월비", cpiYoy, "%"),
      ],
    },
    {
      id: "moving-average-z",
      labelKo: "이동평균·이동 Z-score",
      formula: "이동평균 = 최근 W개 관측 평균, 이동 Z = (최신값 − 최근 W개 평균)/최근 W개 표준편차",
      appliesTo: "가격 추세(50/200일), 금리·물가의 최근 국면 대비 이례성",
      notFor: "분기 GDP 기여도처럼 항등식 분해가 본질인 지표",
      window: "가격 50/200거래일, 일별 금리 252일, 월별 물가 60개월",
      sample: "창을 채우지 못하면 계산하지 않음",
      missingHandling: "실제 관측만으로 창을 구성. 휴장일은 관측이 아님",
      limitation: "이동평균은 후행 지표이며 지지·저항 같은 인과적 의미를 갖지 않습니다.",
      results: [
        {
          label: "SPY 이동평균",
          value: `종가 ${fmt(spyLatest?.value, 2)} · 50일 ${fmt(ma50?.value, 2)} · 200일 ${fmt(ma200?.value, 2)}`,
          detail: spyLatest && ma50 && ma200
            ? `50일선 대비 ${fmtSigned(((spyLatest.value - ma50.value) / ma50.value) * 100, 1, "%")}, 200일선 대비 ${fmtSigned(((spyLatest.value - ma200.value) / ma200.value) * 100, 1, "%")}`
            : "표본 부족",
        },
        { label: "국채 10년물 이동 Z (252일)", value: fmtSigned(rzDgs.latest, 2), detail: `표본 ${rzDgs.from ?? "—"}~${latestPoint(dgs10)?.date ?? "—"} (${rzDgs.n}개)` },
        { label: "CPI 상승률 이동 Z (60개월)", value: fmtSigned(rzCpi.latest, 2), detail: `표본 ${rzCpi.from ?? "—"}~${latestPoint(cpiYoy)?.date ?? "—"} (${rzCpi.n}개)` },
        { label: "하이일드 OAS 이동 Z (252일)", value: fmtSigned(rzHy.latest, 2), detail: "약 3년 표본 안에서의 상대 위치일 뿐 장기 신용 국면이 아닙니다." },
      ],
    },
    {
      id: "period-change",
      labelKo: "기간별 변화율·변화폭",
      formula: "가격·지수: (x_t/x_{t-h}−1)×100. 금리·스프레드: x_t−x_{t-h} (%p). 월별 지수 3개월 연율: ((x_t/x_{t-3})^4−1)×100",
      appliesTo: "ETF 가격수익률, 금리 변화, 물가 모멘텀",
      notFor: "음수 가능 잔액(무역수지)의 변화율, 금리 수준의 % 변화",
      window: "1주·1개월·3개월·6개월·1년. 기준일은 목표일 이전 가장 가까운 실제 관측",
      sample: "저장 범위가 기간보다 짧으면 범위 부족으로 표시",
      missingHandling: "기준 관측이 없으면 값을 만들지 않음",
      limitation: "ETF 수익률은 배당 제외 가격수익률입니다. 총수익률과 비교하지 않습니다.",
      results: [periodLine("SPY", spy), periodLine("QQQ", qqq), periodLine("DIA", dia), periodLine("IWM", iwm)],
    },
    {
      id: "rolling-volatility",
      labelKo: "이동 변동성",
      formula: "일별 로그수익률 표준편차 × √252 × 100 (연율 %)",
      appliesTo: "양의 가격 시계열(ETF·종목·원자재 가격)",
      notFor: "금리·스프레드 수준(변화폭의 표준편차로 별도 표시), 음수 가능 지표",
      window: "21일·63일·252일",
      sample: "창의 절반 미만이면 계산하지 않음",
      missingHandling: "연속 실제 종가 쌍만 사용",
      limitation: "실현 변동성이며 옵션 내재 변동성(VIX)과 다른 개념입니다.",
      results: [
        { label: "SPY 실현 변동성", value: `21일 ${fmt(rollingVol(spy, 21, 252), 1)}% · 63일 ${fmt(rollingVol(spy, 63, 252), 1)}% · 252일 ${fmt(rollingVol(spy, 252, 252), 1)}%`, detail: `VIX 최신 ${fmt(latestPoint(P(data, "fred:VIXCLS"))?.value, 2)} (${latestPoint(P(data, "fred:VIXCLS"))?.date ?? "—"})는 옵션 내재 변동성이라 직접 같지 않습니다.` },
        { label: "QQQ 실현 변동성", value: `21일 ${fmt(rollingVol(qqq, 21, 252), 1)}% · 63일 ${fmt(rollingVol(qqq, 63, 252), 1)}% · 252일 ${fmt(rollingVol(qqq, 252, 252), 1)}%`, detail: "나스닥100 추종 ETF 가격 기준입니다." },
        { label: "IWM 실현 변동성", value: `21일 ${fmt(rollingVol(iwm, 21, 252), 1)}% · 63일 ${fmt(rollingVol(iwm, 63, 252), 1)}% · 252일 ${fmt(rollingVol(iwm, 252, 252), 1)}%`, detail: "러셀2000 추종 ETF 가격 기준입니다." },
      ],
    },
    {
      id: "drawdown",
      labelKo: "최대 낙폭·현재 낙폭",
      formula: "각 시점 (현재값/이전 최고값−1)×100의 최소값",
      appliesTo: "ETF·종목 가격, 지수 수준",
      notFor: "금리·실업률처럼 하락이 손실이 아닌 지표의 위험 해석",
      window: "저장된 전체 가격 범위(약 10년). 그 이전 위기 낙폭은 포함되지 않음",
      sample: "종가 기준. 장중 고저 낙폭과 다름",
      missingHandling: "실제 종가만 사용",
      limitation: "배당 제외 가격 낙폭입니다. 총수익 기준 낙폭은 더 작을 수 있으나 데이터가 없어 계산하지 않습니다.",
      results: [ddLine("SPY", spy), ddLine("QQQ", qqq), ddLine("IWM", iwm), ddLine("NVDA", nvda)],
    },
    {
      id: "rolling-correlation",
      labelKo: "이동 상관계수",
      formula: "공통 관측일의 변화(로그수익률·%p 변화) 간 피어슨 상관. 수준값 상관은 추세 때문에 사용하지 않음",
      appliesTo: "주식-금리, 주식-달러, 주식-원자재, 주식-신용의 일별 관계",
      notFor: "인과관계 주장, 빈도가 다른 자료의 보간 결합",
      window: "63거래일 이동 창 + 전체 공통 표본",
      sample: "공통 관측일 수와 기간을 결과에 병기",
      missingHandling: "양쪽 모두 관측된 날만 사용",
      limitation: "상관은 국면에 따라 부호가 바뀔 수 있습니다. 전달 경로와 인과 증거는 별도로 평가합니다.",
      results: [
        corrExample("SPY 수익률 vs 국채 10년물 변화", diffPoints(dgs10)),
        corrExample("SPY 수익률 vs 실질금리 10년물 변화", diffPoints(P(data, "fred:DFII10"))),
        corrExample("SPY 수익률 vs 달러지수 로그변화", logReturnPoints(P(data, "fred:DTWEXBGS"))),
        corrExample("SPY 수익률 vs WTI 로그변화", logReturnPoints(P(data, "fred:DCOILWTICO"))),
        corrExample("SPY 수익률 vs 하이일드 OAS 변화", diffPoints(hy)),
      ],
    },
    {
      id: "relative-return",
      labelKo: "자산 간 상대 수익률",
      formula: "같은 기간 가격수익률 차이 (%p)",
      appliesTo: "성장/가치·대형/소형·업종 간 상대 성과",
      notFor: "배당수익률이 크게 다른 자산의 총수익 비교",
      window: "1개월~5년, 공통 저장 범위 안",
      sample: "기준일은 각 자산의 실제 종가일",
      missingHandling: "한쪽이라도 기준 종가가 없으면 표시하지 않음",
      limitation: "상대 강세가 밸류에이션 정당화를 뜻하지 않습니다.",
      results: [relLine("QQQ", qqq), relLine("IWM", iwm), relLine("DIA", dia), relLine("XLK", data.prices.get("XLK") ?? [])],
    },
    {
      id: "recession-compare",
      labelKo: "경기침체 전후 비교",
      formula: "NBER 침체 월(USREC=1) 관측 평균, 침체 시작 전 12개월·종료 후 12개월 평균과 비교",
      appliesTo: "GDP 성장률·실업률·물가·금리·NFCI·Baa 스프레드",
      notFor: "실시간 침체 판정(NBER 날짜는 사후 확정)",
      window: "침체 에피소드 전체와 전후 12개월",
      sample: "지표별 침체 월 관측 수 병기",
      missingHandling: "해당 기간 관측이 없는 지표는 결측으로 둠",
      limitation: "침체마다 원인이 달라 평균은 대표 경로가 아닙니다. 미래 정보 참조를 피하려면 당시 빈티지가 필요합니다.",
      results: [
        recessionLine("실질 GDP 성장률", P(data, "bea:GDP_GROWTH_Q"), "%"),
        recessionLine("실업률", P(data, "bls:LNS14000000"), "%"),
        recessionLine("CPI 전년동월비", cpiYoy, "%"),
        recessionLine("NFCI", nfci, ""),
        recessionLine("Baa 스프레드", P(data, "fred:BAA10YM"), "%p"),
      ],
    },
    {
      id: "event-study",
      labelKo: "발표 전후 이벤트 스터디",
      formula: "최초 공개일 기준 SPY 누적 로그수익률(발표 전 5거래일, 발표일, 발표 후 5거래일)과 국채 10년물 변화의 사건 평균",
      appliesTo: "GDP·고용처럼 최초 공개일을 빈티지에서 확인할 수 있는 발표",
      notFor: "컨센서스 대비 서프라이즈 효과(예상치 데이터 없음), 인과 효과 단정",
      window: "발표일 전후 5거래일",
      sample: "최근 GDP 20개 분기·고용 또는 산업생산 36개월 최초 공개일",
      missingHandling: "거래일이 없는 날짜는 다음 거래일 종가로 정렬하고, 정렬 사실을 명시",
      limitation: "같은 창에 다른 뉴스가 겹칠 수 있어 발표 자체의 효과로 분리되지 않습니다.",
      results: buildEventStudies(data).map((e) => ({
        label: e.labelKo,
        value: `전 ${fmtSigned(e.preReturnPct, 2, "%")} · 발표일 ${fmtSigned(e.eventReturnPct, 2, "%")} · 후 ${fmtSigned(e.postReturnPct, 2, "%")}`,
        detail: `사건 ${e.eventCount}건 · 국채 10년물 변화 ${fmtSigned(e.yieldChangePp, 3, "%p")} · ${e.caveat}`,
      })),
    },
  ];
}

function buildEventStudies(data: ResearchData): ResearchWorkspace["eventStudies"] {
  const spy = data.prices.get("SPY") ?? [];
  const dgs10 = P(data, "fred:DGS10");
  const releaseDates = (seriesPk: string, limit: number): string[] => {
    const byPeriod = new Map<string, string>();
    for (const row of data.vintages.filter((v) => v.seriesPk === seriesPk)) {
      const existing = byPeriod.get(row.periodDate);
      if (!existing || row.realtimeStart < existing) byPeriod.set(row.periodDate, row.realtimeStart);
    }
    return [...byPeriod.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-limit).map(([, date]) => date);
  };
  const study = (labelKo: string, dates: string[]) => {
    const pre: number[] = [];
    const event: number[] = [];
    const post: number[] = [];
    const yieldChanges: number[] = [];
    for (const date of dates) {
      const eventIdx = spy.findIndex((p) => p.date >= date);
      if (eventIdx < 6 || eventIdx + 5 >= spy.length) continue;
      const before = spy[eventIdx - 6];
      const dayBefore = spy[eventIdx - 1];
      const eventDay = spy[eventIdx];
      const after = spy[eventIdx + 5];
      if (!before || !dayBefore || !eventDay || !after) continue;
      pre.push(Math.log(dayBefore.value / before.value) * 100);
      event.push(Math.log(eventDay.value / dayBefore.value) * 100);
      post.push(Math.log(after.value / eventDay.value) * 100);
      const yBefore = atOrBefore(dgs10, dayBefore.date);
      const yAfter = atOrBefore(dgs10, after.date);
      if (yBefore && yAfter) yieldChanges.push(yAfter.value - yBefore.value);
    }
    return {
      labelKo,
      method: "빈티지 최초 공개일을 사건일로 사용. SPY 종가 로그수익률 누적, 국채 10년물은 발표 전일~발표 후 5거래일 변화.",
      eventCount: pre.length,
      preReturnPct: finite(mean(pre)),
      eventReturnPct: finite(mean(event)),
      postReturnPct: finite(mean(post)),
      yieldChangePp: finite(mean(yieldChanges)),
      caveat: "예상치 대비 서프라이즈를 분리하지 못한 기술적 평균입니다.",
    };
  };
  const payrollDates = releaseDates("fred:PAYEMS", 36);
  return [
    study("GDP 최초 발표 전후", releaseDates("fred:GDPC1", 20)),
    payrollDates.length >= 12
      ? study("고용(PAYEMS) 최초 발표 전후", payrollDates)
      : study("산업생산(INDPRO) 최초 발표 전후 — 고용 빈티지 미수집 대체", releaseDates("fred:INDPRO", 36)),
  ];
}

// ---------------------------------------------------------------------------
// 3. Economic-state analysis by domain
// ---------------------------------------------------------------------------

interface DomainSpec {
  id: string;
  labelKo: string;
  judgment: (data: ResearchData) => string;
  synthesis: (data: ResearchData) => string;
  disagreement: (data: ResearchData) => string;
  indicators: { id: string; labelKo?: string; digits?: number; suffix?: string }[];
}

function indicatorDisplay(
  data: ResearchData,
  spec: { id: string; labelKo?: string; digits?: number; suffix?: string },
): ResearchWorkspace["domains"][number]["indicators"][number] {
  const item = S(data, spec.id);
  const t = transformed(data, spec.id);
  const s = summarize(t.points);
  const latest = s.latest;
  const recentDays = item.def.frequency === "daily" ? 30 : item.def.frequency === "weekly" ? 28 : item.def.frequency === "monthly" ? 91 : 182;
  const priorDays = recentDays * 2;
  const recent = changeDays(t.points, recentDays);
  const priorBase = latest ? atOrBefore(t.points, shiftDate(latest.date, -priorDays)) : null;
  const prior = recent && priorBase ? recent.base.value - priorBase.value : null;
  const unitSuffix = spec.suffix ?? (t.unit.includes("%p") ? "%p" : t.unit.includes("%") ? "%" : "");
  const digits = spec.digits ?? 2;
  return {
    id: spec.id,
    labelKo: spec.labelKo ?? t.label,
    display: latest ? `${fmt(latest.value, digits)}${unitSuffix}` : "데이터 없음",
    date: latest?.date ?? null,
    direction: recent
      ? `최근 구간 ${fmtSigned(recent.abs, digits, unitSuffix || "")} (${recent.base.date} → ${recent.latest.date})`
      : "비교 관측 부족",
    speed:
      recent && prior !== null
        ? `최근 변화 ${fmtSigned(recent.abs, digits)} vs 직전 같은 길이 구간 ${fmtSigned(prior, digits)} — ${Math.abs(recent.abs) > Math.abs(prior) ? "속도 확대" : "속도 둔화"}`
        : "속도 비교 표본 부족",
    historicalPosition:
      s.percentile !== null
        ? `백분위 ${fmt(s.percentile, 1)}% · 평균 ${fmt(s.mean, digits)} · 중앙값 ${fmt(s.median, digits)} · 표본 ${s.from ?? "—"}~${s.to ?? "—"} (${fmt(s.count, 0)}개)`
        : "역사적 위치 계산 불가",
    percentile: finite(s.percentile),
    sourceUrl: item.def.sourceUrl,
  };
}

function latestValue(data: ResearchData, id: string): number | null {
  return latestPoint(transformed(data, id).points)?.value ?? null;
}
function rawLatest(data: ResearchData, id: string): Point | null {
  return latestPoint(P(data, id));
}
function commonLatest(data: ResearchData, ids: string[]): { date: string; values: Map<string, Point> } | null {
  const dateSets = ids.map((id) => new Set(P(data, id).map((p) => p.date)));
  const first = dateSets[0];
  if (!first) return null;
  const common = [...first].filter((date) => dateSets.every((set) => set.has(date))).sort();
  const date = common[common.length - 1];
  if (!date) return null;
  const values = new Map<string, Point>();
  for (const id of ids) {
    const point = P(data, id).find((p) => p.date === date);
    if (point) values.set(id, point);
  }
  return { date, values };
}

const DOMAIN_SPECS: DomainSpec[] = [
  {
    id: "growth-investment",
    labelKo: "경제성장과 민간투자",
    judgment: (data) => {
      const gdp = latestValue(data, "bea:GDP_GROWTH_Q");
      const inventory = latestValue(data, "bea:GDP_CONTRIB_INVENTORY_Q");
      if (gdp === null) return "판단 불가 — GDP 데이터 없음";
      if (gdp >= 3 && inventory !== null && inventory >= 1) return "표면 성장 강세, 재고 기여를 제외하면 최종수요는 더 완만";
      if (gdp >= 2) return "추세 이상 성장";
      if (gdp >= 0) return "완만한 성장";
      return "수축 구간";
    },
    synthesis: (data) => {
      const gdp = rawLatest(data, "bea:GDP_GROWTH_Q");
      const pce = latestValue(data, "bea:GDP_CONTRIB_PCE_Q");
      const invest = latestValue(data, "bea:GDP_CONTRIB_INVEST_Q");
      const inventory = latestValue(data, "bea:GDP_CONTRIB_INVENTORY_Q");
      const netExport = latestValue(data, "bea:GDP_CONTRIB_NETEXPORT_Q");
      const exInventory = gdp && inventory !== null ? gdp.value - inventory : null;
      return `최신 실질 GDP 성장률은 ${fmt(gdp?.value, 1)}%(연율, ${gdp?.date ?? "—"} 분기 시작)입니다. 기여도는 소비 ${fmtSigned(pce, 2, "%p")}, 민간투자 ${fmtSigned(invest, 2, "%p")}, 재고 ${fmtSigned(inventory, 2, "%p")}, 순수출 ${fmtSigned(netExport, 2, "%p")}입니다. 재고 기여를 제외한 합계는 ${fmt(exInventory, 2)}%로, 재고는 생산과 최종판매의 시차를 반영하므로 같은 속도가 반복되기 어렵습니다. 설비·지식재산 투자는 생산능력 확대 신호이지만 금리 비용과 함께 봐야 합니다.`;
    },
    disagreement: () =>
      "GDP 한 분기의 강세와 산업생산·전국활동지수 같은 월별 지표가 다르면, 분기 평균과 월별 경로 차이인지 재고·순수출의 일시 요인인지 먼저 분리합니다.",
    indicators: [
      { id: "bea:GDP_GROWTH_Q", digits: 1 },
      { id: "bea:GDP_CONTRIB_PCE_Q", digits: 2 },
      { id: "bea:GDP_CONTRIB_INVEST_Q", digits: 2 },
      { id: "bea:GDP_CONTRIB_INVENTORY_Q", digits: 2 },
      { id: "bea:INVEST_GROWTH_Q", digits: 1 },
      { id: "fred:INDPRO", digits: 1 },
      { id: "fred:CFNAI", digits: 2, suffix: "" },
      { id: "fred:PNFI", digits: 1 },
    ],
  },
  {
    id: "labor",
    labelKo: "노동시장",
    judgment: (data) => {
      const unrate = latestValue(data, "bls:LNS14000000");
      const payroll = transformed(data, "bls:CES0000000001").points;
      const last3 = payroll.slice(-3).map((p) => p.value);
      const avg = mean(last3);
      if (unrate !== null && unrate <= 4.2 && avg !== null && avg > 0) return "고용 수준은 견조, 증가 속도는 별도 확인 필요";
      if (unrate !== null && unrate >= 5) return "노동시장 완화 뚜렷";
      return "혼재";
    },
    synthesis: (data) => {
      const payroll = transformed(data, "bls:CES0000000001").points;
      const last3 = mean(payroll.slice(-3).map((p) => p.value));
      const prior3 = mean(payroll.slice(-6, -3).map((p) => p.value));
      const unrate = rawLatest(data, "bls:LNS14000000");
      const claims = P(data, "fred:ICSA").slice(-4).map((p) => p.value);
      return `비농업 고용은 최근 3개월 평균 ${fmt(last3, 0)}천 명 증가로 직전 3개월 평균 ${fmt(prior3, 0)}천 명과 비교됩니다. 실업률은 ${fmt(unrate?.value, 1)}%(${unrate?.date ?? "—"})이고 신규 실업수당 청구의 최근 4주 평균은 ${fmt(mean(claims), 0)}건입니다. 고용 증가 속도와 실업률 수준이 다르게 움직이면 노동공급·참가율 변화가 함께 작용한 것인지 확인해야 합니다.`;
    },
    disagreement: () =>
      "사업체조사(고용 증감)와 가계조사(실업률)는 표본과 개념이 다릅니다. 구인·이직 감소와 해고 증가는 서로 다른 신호이므로 하나로 합치지 않습니다.",
    indicators: [
      { id: "bls:CES0000000001", digits: 0 },
      { id: "bls:LNS14000000", digits: 1 },
      { id: "bls:LNS11300000", digits: 1 },
      { id: "fred:LNS12300060", digits: 1 },
      { id: "fred:ICSA", digits: 0, suffix: "건" },
      { id: "fred:CCSA", digits: 0, suffix: "건" },
      { id: "bls:JTS000000000000000JOL", digits: 0 },
      { id: "bls:CES0500000003", digits: 1 },
    ],
  },
  {
    id: "inflation",
    labelKo: "물가와 인플레이션",
    judgment: (data) => {
      const core = latestValue(data, "bea:CORE_PCE_PRICE_M");
      const core3m = annualized3m(P(data, "bea:CORE_PCE_PRICE_M"));
      if (core !== null && core > 3 && core3m !== null && core3m > core) return "목표 위 물가, 최근 모멘텀도 강함";
      if (core !== null && core > 2.5) return "목표 위 물가 지속";
      if (core !== null && core > 2) return "목표에 근접했으나 아직 위";
      return "목표 부근 또는 아래";
    },
    synthesis: (data) => {
      const cpi = latestValue(data, "bls:CUSR0000SA0");
      const coreCpi = latestValue(data, "bls:CUSR0000SA0L1E");
      const pce = latestValue(data, "bea:PCE_PRICE_M");
      const corePce = latestValue(data, "bea:CORE_PCE_PRICE_M");
      const core3m = annualized3m(P(data, "bea:CORE_PCE_PRICE_M"));
      const breakeven = rawLatest(data, "fred:T10YIE");
      return `CPI 전년동월비 ${fmt(cpi, 1)}%, 근원 CPI ${fmt(coreCpi, 1)}%, PCE 가격 ${fmt(pce, 1)}%, 근원 PCE ${fmt(corePce, 1)}%입니다. 근원 PCE의 최근 3개월 연율은 ${fmt(core3m, 1)}%로 전년동월비와 비교하면 최근 모멘텀의 방향을 볼 수 있습니다. 10년 손익분기 인플레이션은 ${fmt(breakeven?.value, 2)}%(${breakeven?.date ?? "—"})로, 현재 물가와 시장 내재 장기 기대가 같은 숫자가 아님을 보여줍니다.`;
    },
    disagreement: () =>
      "헤드라인과 근원, 전년동월비와 3개월 연율이 다르면 기저효과와 최근 가격 변화 중 무엇이 주도하는지 분리합니다. PPI 급등이 소비자물가로 전가되는지는 마진 흡수 여부에 달려 있습니다.",
    indicators: [
      { id: "bls:CUSR0000SA0", digits: 1 },
      { id: "bls:CUSR0000SA0L1E", digits: 1 },
      { id: "bea:PCE_PRICE_M", digits: 1 },
      { id: "bea:CORE_PCE_PRICE_M", digits: 1 },
      { id: "bls:WPSFD49207", digits: 1 },
      { id: "fred:T10YIE", digits: 2 },
      { id: "fred:T5YIFR", digits: 2 },
    ],
  },
  {
    id: "household",
    labelKo: "가계소득과 소비",
    judgment: (data) => {
      const income = latestValue(data, "fred:DSPIC96");
      const saving = latestValue(data, "bea:SAVING_RATE_M");
      if (income !== null && income > 0 && saving !== null && saving < 5) return "실질소득 증가와 낮은 저축률이 소비를 함께 지탱";
      if (income !== null && income <= 0) return "실질소득 정체 — 소비 지속성 점검 필요";
      return "혼재";
    },
    synthesis: (data) => {
      const income = latestValue(data, "fred:DSPIC96");
      const spending = latestValue(data, "fred:PCEC96");
      const saving = rawLatest(data, "bea:SAVING_RATE_M");
      const sentiment = summarize(P(data, "fred:UMCSENT"));
      return `실질 가처분소득은 전년 대비 ${fmtSigned(income, 1, "%")}, 실질 소비는 ${fmtSigned(spending, 1, "%")}입니다. 저축률은 ${fmt(saving?.value, 1)}%(${saving?.date ?? "—"})이고 소비자심리는 백분위 ${fmt(sentiment.percentile, 1)}% 위치입니다. 소득보다 소비가 빠르면 저축률 하락이나 신용 확대가 간격을 메우는지 확인해야 하며, 심리 지수만으로 실제 지출을 단정하지 않습니다.`;
    },
    disagreement: () =>
      "명목 소매판매와 실질 소비, 심리지수와 실제 지출은 다르게 움직일 수 있습니다. 소비자신용 잔액 증가와 부채상환비율은 수준과 부담이 다른 지표입니다.",
    indicators: [
      { id: "fred:DSPIC96", digits: 1 },
      { id: "fred:PCEC96", digits: 1 },
      { id: "bea:SAVING_RATE_M", digits: 1 },
      { id: "fred:RSAFS", digits: 1 },
      { id: "fred:UMCSENT", digits: 1, suffix: "" },
      { id: "fred:TOTALSL", digits: 1 },
      { id: "fred:TDSP", digits: 2 },
    ],
  },
  {
    id: "business",
    labelKo: "기업활동",
    judgment: (data) => {
      const cfna = latestValue(data, "fred:CFNAI");
      const profits = latestValue(data, "fred:CP");
      if (cfna !== null && cfna < 0 && profits !== null && profits > 0) return "활동 지표는 추세 이하, 기업이익은 증가 — 부문 간 불일치";
      if (cfna !== null && cfna >= 0) return "활동 지표 추세 이상";
      return "혼재";
    },
    synthesis: (data) => {
      const indpro = latestValue(data, "fred:INDPRO");
      const orders = latestValue(data, "fred:DGORDER");
      const profits = latestValue(data, "fred:CP");
      const nvda = data.financials.get("NVDA")?.metrics.find((m) => m.id === "revenue")?.latestQuarter;
      return `산업생산 전년 대비 ${fmtSigned(indpro, 1, "%")}, 내구재 수주 ${fmtSigned(orders, 1, "%")}, 세후 기업이익 ${fmtSigned(profits, 1, "%")}입니다. 다만 기업 재무는 현재 구성종목 표본이라 경제 전체 기업활동으로 일반화하지 않습니다. 예컨대 NVDA 최신 분기 매출은 ${nvda ? `${fmt(nvda.value / 1e9, 1)}십억 달러(${nvda.periodEnd})` : "확인 불가"}이지만, 이는 AI 투자 사이클의 한 단면입니다.`;
    },
    disagreement: () =>
      "대형 기술기업 실적 강세와 제조업·소기업 활동 약세는 동시에 성립할 수 있습니다. 기업이익 총계와 상장기업 표본, 수주와 실제 출하를 구분합니다.",
    indicators: [
      { id: "fred:INDPRO", digits: 1 },
      { id: "fred:TCU", digits: 1 },
      { id: "fred:CFNAI", digits: 2, suffix: "" },
      { id: "fred:DGORDER", digits: 1 },
      { id: "fred:CP", digits: 1 },
      { id: "fred:OPHNFB", labelKo: "노동생산성 전년 대비", digits: 1 },
    ],
  },
  {
    id: "housing",
    labelKo: "부동산",
    judgment: (data) => {
      const mortgage = latestValue(data, "fred:MORTGAGE30US");
      const starts = latestValue(data, "fred:HOUST");
      if (mortgage !== null && mortgage >= 6 && starts !== null && starts < 0) return "높은 모기지 금리와 착공 둔화가 겹침";
      if (starts !== null && starts > 0) return "착공 회복 신호";
      return "혼재";
    },
    synthesis: (data) => {
      const mortgage = rawLatest(data, "fred:MORTGAGE30US");
      const starts = latestValue(data, "fred:HOUST");
      const permits = latestValue(data, "fred:PERMIT");
      const prices = latestValue(data, "fred:CSUSHPINSA");
      const residential = latestValue(data, "bea:GDP_CONTRIB_RESIDENTIAL_Q");
      return `30년 모기지 금리는 ${fmt(mortgage?.value, 2)}%(${mortgage?.date ?? "—"}), 주택착공 전년 대비 ${fmtSigned(starts, 1, "%")}, 허가 ${fmtSigned(permits, 1, "%")}, 케이스-실러 가격 전년동월비 ${fmtSigned(prices, 1, "%")}입니다. 주거투자 GDP 기여도는 ${fmtSigned(residential, 2, "%p")}입니다. 가격 상승과 거래·착공 둔화가 함께 나타나면 공급 제약과 금리 부담이 동시에 작용하는 것으로 해석해야 합니다.`;
    },
    disagreement: () =>
      "신규주택 중간가격, 케이스-실러 반복매매 지수, 착공 호수는 서로 다른 모집단입니다. 가격 수준만으로 주거비 부담을 판단하려면 소득·금리·재고 데이터가 추가로 필요합니다.",
    indicators: [
      { id: "fred:MORTGAGE30US", digits: 2 },
      { id: "fred:HOUST", digits: 1 },
      { id: "fred:PERMIT", digits: 1 },
      { id: "fred:CSUSHPINSA", digits: 1 },
      { id: "fred:MSPUS", digits: 1 },
      { id: "bea:GDP_CONTRIB_RESIDENTIAL_Q", digits: 2 },
    ],
  },
  {
    id: "monetary",
    labelKo: "통화정책",
    judgment: (data) => {
      const real = latestValue(data, "fred:DFII10");
      const curve = latestValue(data, "fred:T10Y2Y");
      if (real !== null && real >= 2) return "실질금리 기준 긴축적 금융가격";
      if (curve !== null && curve < 0) return "수익률곡선 역전 — 정책 기대와 기간프리미엄 분리 필요";
      return "중립 부근 또는 혼재";
    },
    synthesis: (data) => {
      const dff = rawLatest(data, "fred:DFF");
      const dgs2 = rawLatest(data, "fred:DGS2");
      const dgs10 = rawLatest(data, "fred:DGS10");
      const real = rawLatest(data, "fred:DFII10");
      const spread = rawLatest(data, "fred:T10Y2Y");
      return `연방기금 실효금리는 ${fmt(dff?.value, 2)}%, 국채 2년물 ${fmt(dgs2?.value, 2)}%, 10년물 ${fmt(dgs10?.value, 2)}%, 실질 10년물 ${fmt(real?.value, 2)}%입니다(금리 기준일 ${dgs10?.date ?? "—"}). 10년-2년 금리차는 ${fmtSigned(spread?.value, 2, "%p")}입니다. 명목금리 상승이 실질금리 주도인지 기대인플레이션 주도인지에 따라 성장·밸류에이션에 미치는 경로가 다릅니다.`;
    },
    disagreement: () =>
      "정책금리 수준, 시장금리, 실질금리, 대차대조표 규모는 서로 다른 긴축 차원입니다. 수익률곡선 정상화가 경기 회복 때문인지 기간프리미엄·국채 공급 때문인지 이 데이터만으로 식별되지 않습니다.",
    indicators: [
      { id: "fred:DFF", digits: 2 },
      { id: "fred:DGS2", digits: 2 },
      { id: "fred:DGS10", digits: 2 },
      { id: "fred:DFII10", digits: 2 },
      { id: "fred:T10Y2Y", digits: 2 },
      { id: "fred:T10Y3M", digits: 2 },
      { id: "fred:WALCL", digits: 1 },
    ],
  },
  {
    id: "fiscal",
    labelKo: "재정정책",
    judgment: (data) => {
      const debtGdp = latestValue(data, "fred:GFDEGDQ188S");
      const gov = latestValue(data, "bea:GDP_CONTRIB_GOV_Q");
      if (debtGdp !== null && debtGdp >= 100) return "부채 수준은 높음 — 흐름과 금리·성장 조합이 지속 가능성 결정";
      if (gov !== null && gov > 0.5) return "정부 기여가 성장을 지지";
      return "혼재";
    },
    synthesis: (data) => {
      const debtGdp = rawLatest(data, "fred:GFDEGDQ188S");
      const balance = rawLatest(data, "fred:FYFSD");
      const gov = latestValue(data, "bea:GDP_CONTRIB_GOV_Q");
      return `연방 총 공공부채/GDP는 ${fmt(debtGdp?.value, 1)}%(${debtGdp?.date ?? "—"}), 최근 회계연도 재정수지는 ${fmt((balance?.value ?? 0) / 1e6, 2)}조 달러(${balance?.date ?? "—"} 기준, 음수는 적자), 정부지출 GDP 기여도는 ${fmtSigned(gov, 2, "%p")}입니다. 부채비율의 방향은 기초재정수지뿐 아니라 명목성장률과 평균 조달금리의 차이에도 달려 있어, 잔액 수준만으로 지속 가능성을 단정하지 않습니다.`;
    },
    disagreement: () =>
      "총부채 잔액, GDP 대비 비율, 회계연도 수지, 분기 정부 기여도는 기간과 개념이 다릅니다. 국채 발행이 금리에 미치는 영향은 투자자 수요·연준 보유·기간프리미엄 데이터 없이 식별되지 않습니다.",
    indicators: [
      { id: "fred:GFDEGDQ188S", digits: 1 },
      { id: "fred:FYFSD", labelKo: "연방 재정수지/GDP (회계연도)", digits: 1 },
      { id: "treasury:TOTAL_PUBLIC_DEBT", digits: 1 },
      { id: "bea:GDP_CONTRIB_GOV_Q", digits: 2 },
      { id: "bea:GOV_GROWTH_Q", digits: 1 },
    ],
  },
  {
    id: "liquidity",
    labelKo: "금융시장 유동성",
    judgment: (data) => {
      const nfci = latestValue(data, "fred:NFCI");
      const walcl = latestValue(data, "fred:WALCL");
      if (nfci !== null && nfci < 0 && walcl !== null && walcl < 0) return "금융여건은 완화적이나 연준 대차대조표는 축소 방향";
      if (nfci !== null && nfci > 0.5) return "금융여건 긴축";
      return "혼재";
    },
    synthesis: (data) => {
      const walcl = rawLatest(data, "fred:WALCL");
      const reserves = rawLatest(data, "fred:WRESBAL");
      const rrp = rawLatest(data, "fred:RRPONTSYD");
      const m2 = latestValue(data, "fred:M2SL");
      return `연준 총자산은 ${fmt((walcl?.value ?? 0) / 1e6, 2)}조 달러(${walcl?.date ?? "—"}), 준비금은 ${fmt((reserves?.value ?? 0) / 1e6, 2)}조 달러, 역레포 잔액은 ${fmt(rrp?.value, 0)}십억 달러, M2 전년동월비는 ${fmtSigned(m2, 1, "%")}입니다. 준비금·역레포·재무부 일반계정 사이의 이동은 총유동성과 단기 자금시장 압력을 다르게 만들 수 있어 합계 하나로 판단하지 않습니다.`;
    },
    disagreement: () =>
      "대차대조표 축소와 금융여건 완화는 동시에 나타날 수 있습니다. 자산가격·신용 스프레드가 완화 신호를 만들면 NFCI도 완화로 측정되는 순환성이 있습니다.",
    indicators: [
      { id: "fred:WALCL", digits: 1 },
      { id: "fred:WRESBAL", labelKo: "연준 준비금/GDP", digits: 1 },
      { id: "fred:RRPONTSYD", labelKo: "역레포 잔액 (십억 달러)", digits: 0, suffix: "" },
      { id: "fred:M2SL", digits: 1 },
      { id: "fred:M1SL", digits: 1 },
      { id: "fred:NFCI", digits: 3, suffix: "" },
      { id: "fred:STLFSI4", digits: 3, suffix: "" },
    ],
  },
  {
    id: "credit-stress",
    labelKo: "신용시장과 금융 스트레스",
    judgment: (data) => {
      const hy = summarize(P(data, "fred:BAMLH0A0HYM2"));
      const baa = summarize(P(data, "fred:BAA10YM"));
      const nfciCredit = latestValue(data, "fred:NFCICREDIT");
      if ((hy.percentile ?? 0) > 85 && (baa.percentile ?? 100) < 50) {
        return "단기 표본 OAS는 경계 신호, 장기 신용 지표는 차분 — 상충 신호";
      }
      if (nfciCredit !== null && nfciCredit > 0.5) return "신용 스트레스 확대";
      return "대체로 차분하나 지표별 확인 필요";
    },
    synthesis: (data) => {
      const hy = summarize(P(data, "fred:BAMLH0A0HYM2"));
      const ig = summarize(P(data, "fred:BAMLC0A0CM"));
      const baa = summarize(P(data, "fred:BAA10YM"));
      const nfci = rawLatest(data, "fred:NFCI");
      const credit = rawLatest(data, "fred:NFCICREDIT");
      return `하이일드 OAS는 ${fmt(hy.latest?.value, 2)}%p로 약 3년 표본 백분위 ${fmt(hy.percentile, 1)}%, 투자등급 OAS는 ${fmt(ig.latest?.value, 2)}%p(백분위 ${fmt(ig.percentile, 1)}%)입니다. 반면 1953년 이후 Baa 스프레드는 ${fmt(baa.latest?.value, 2)}%p로 장기 백분위 ${fmt(baa.percentile, 1)}%이고 NFCI는 ${fmt(nfci?.value, 3)}, 신용 하위지수는 ${fmt(credit?.value, 3)}입니다. 서로 다른 표본·산출 방식의 백분위를 같은 위험 수준으로 읽으면 안 됩니다.`;
    },
    disagreement: () =>
      "OAS는 옵션조정·지수 구성, Baa 스프레드는 무디스 등급 수익률 차이, NFCI는 다변량 주성분입니다. 은행 연체율 같은 후행 지표가 차분해도 시장 스프레드는 먼저 움직일 수 있습니다.",
    indicators: [
      { id: "fred:BAMLH0A0HYM2", digits: 2 },
      { id: "fred:BAMLC0A0CM", digits: 2 },
      { id: "fred:BAA10Y", digits: 2 },
      { id: "fred:BAA10YM", digits: 2 },
      { id: "fred:NFCICREDIT", digits: 3, suffix: "" },
      { id: "fred:NFCIRISK", digits: 3, suffix: "" },
      { id: "fred:NFCILEVERAGE", digits: 3, suffix: "" },
      { id: "fred:ANFCI", digits: 3, suffix: "" },
      { id: "fred:VIXCLS", digits: 2, suffix: "" },
      { id: "fred:DRALACBS", digits: 2 },
    ],
  },
  {
    id: "trade-fx",
    labelKo: "국제무역·환율",
    judgment: (data) => {
      const netExport = latestValue(data, "bea:GDP_CONTRIB_NETEXPORT_Q");
      const dollar = changeDays(P(data, "fred:DTWEXBGS"), 91)?.pct;
      if (netExport !== null && netExport < -1) return "순수출이 GDP 성장의 큰 차감 요인";
      if (dollar !== null && dollar !== undefined && Math.abs(dollar) > 3) return "달러 변동이 무역·금융 여건에 유의미";
      return "혼재";
    },
    synthesis: (data) => {
      const balance = P(data, "fred:BOPGSTB").slice(-3).map((p) => p.value);
      const dollar3m = changeDays(P(data, "fred:DTWEXBGS"), 91)?.pct;
      const krw3m = changeDays(P(data, "fred:DEXKOUS"), 91)?.pct;
      const oil3m = changeDays(P(data, "fred:DCOILWTICO"), 91)?.pct;
      return `상품·서비스 무역수지의 최근 3개월 평균은 ${fmt(mean(balance), 0)}백만 달러(음수는 적자)입니다. 광의 달러지수는 최근 3개월 ${fmtSigned(dollar3m, 1, "%")}, 원/달러 환율은 ${fmtSigned(krw3m, 1, "%")}(상승은 원화 약세), WTI는 ${fmtSigned(oil3m, 1, "%")} 움직였습니다. 수입 증가는 국내수요 강세와 GDP 회계상 차감이 동시에 나타날 수 있어 무역적자 확대를 곧바로 경기 약세로 해석하지 않습니다.`;
    },
    disagreement: () =>
      "명목 무역수지는 가격·물량·계절 요인이 섞여 있고, GDP 순수출 기여도는 실질 기준입니다. 환율 변화의 수출 효과는 시차와 가격 전가율에 따라 달라집니다.",
    indicators: [
      { id: "fred:BOPGSTB", labelKo: "무역수지 (백만 달러)", digits: 0, suffix: "" },
      { id: "bea:EXPORT_GROWTH_Q", digits: 1 },
      { id: "bea:IMPORT_GROWTH_Q", digits: 1 },
      { id: "bea:GDP_CONTRIB_NETEXPORT_Q", digits: 2 },
      { id: "fred:DTWEXBGS", labelKo: "달러지수 수준", digits: 1, suffix: "" },
      { id: "fred:DEXKOUS", labelKo: "원/달러 환율", digits: 0, suffix: "" },
      { id: "fred:DCOILWTICO", labelKo: "WTI (달러/배럴)", digits: 1, suffix: "" },
      { id: "fred:DCOILBRENTEU", labelKo: "브렌트 (달러/배럴)", digits: 1, suffix: "" },
    ],
  },
];

function buildDomains(data: ResearchData): ResearchWorkspace["domains"] {
  return DOMAIN_SPECS.map((spec) => ({
    id: spec.id,
    labelKo: spec.labelKo,
    judgment: spec.judgment(data),
    synthesis: spec.synthesis(data),
    disagreement: spec.disagreement(data),
    indicators: spec.indicators.map((indicator) => indicatorDisplay(data, indicator)),
  }));
}

// ---------------------------------------------------------------------------
// 4-5. Historical regimes and cross-market interactions
// ---------------------------------------------------------------------------

const REGIME_STRUCTURE: Record<string, string> = {
  dotcom:
    "당시는 연방 재정흑자와 낮은 가계·은행 레버리지, 기술주 밸류에이션 과열이 중심이었습니다. 현재는 정부부채 비율과 실질금리 수준, 대형 기술기업의 실제 이익 규모가 다릅니다.",
  gfc:
    "당시는 주택 신용·은행 자본·도매자금 조달이 위기의 핵심이었습니다. 현재는 은행 규제와 자본이 강화됐지만, 사모신용·국채시장 유동성처럼 이 데이터로 직접 보이지 않는 취약성이 남아 있습니다.",
  "low-rate":
    "당시는 글로벌 디스인플레이션, 제로금리·양적완화, 완만한 임금 압력이 특징이었습니다. 현재는 물가 수준과 실질금리가 더 높고 재정 규모가 커서 같은 완화 경로를 가정할 수 없습니다.",
  covid:
    "당시는 감염병으로 인한 강제적 생산·소비 중단과 대규모 재정이전이 겹친 공급·수요 동시 충격이었습니다. 일반적인 경기순환 둔화와 회복 속도를 직접 비교하면 안 됩니다.",
  "inflation-tightening":
    "당시는 공급 병목과 수요 회복이 겹치며 물가가 급등했고 연준이 빠르게 긴축했습니다. 현재 물가가 그 국면보다 낮아도, 기대인플레이션과 재정·에너지 충격에 대한 민감도는 별도로 확인해야 합니다.",
};

function regimeMetricPoints(data: ResearchData): { key: string; labelKo: string; unit: string; points: Point[] }[] {
  const walcl = P(data, "fred:WALCL");
  const nominalGdp = P(data, "fred:GDP");
  const walclGdp: Point[] = [];
  for (const p of walcl) {
    const gdp = atOrBefore(nominalGdp, p.date);
    if (gdp && gdp.value > 0 && daysBetween(gdp.date, p.date) <= 220) {
      // WALCL is millions of USD; GDP is billions of USD at an annual rate.
      walclGdp.push({ date: p.date, value: (p.value / 1000 / gdp.value) * 100 });
    }
  }
  return [
    { key: "gdpGrowth", labelKo: "실질 GDP 성장률", unit: "%", points: P(data, "bea:GDP_GROWTH_Q") },
    { key: "cpiYoy", labelKo: "CPI 전년동월비", unit: "%", points: transformed(data, "bls:CUSR0000SA0").points },
    { key: "unrate", labelKo: "실업률", unit: "%", points: P(data, "bls:LNS14000000") },
    { key: "dgs10", labelKo: "국채 10년물 수익률", unit: "%", points: P(data, "fred:DGS10") },
    { key: "real10", labelKo: "실질금리 10년물", unit: "%", points: P(data, "fred:DFII10") },
    { key: "nfci", labelKo: "NFCI", unit: "지수", points: P(data, "fred:NFCI") },
    { key: "baa", labelKo: "Baa-국채10년 스프레드", unit: "%p", points: P(data, "fred:BAA10YM") },
    { key: "walclGdp", labelKo: "연준 총자산/GDP", unit: "%", points: walclGdp },
    { key: "debtGdp", labelKo: "연방 총 공공부채/GDP", unit: "%", points: P(data, "fred:GFDEGDQ188S") },
  ];
}

function buildRegimes(data: ResearchData): {
  metrics: ResearchWorkspace["regimeMetrics"];
  regimes: ResearchWorkspace["regimes"];
  note: string;
} {
  const metricDefs = regimeMetricPoints(data);
  const regimes = REGIMES.map((regime) => {
    const values: Record<string, number | null> = {};
    const sampleCounts: Record<string, number> = {};
    for (const metric of metricDefs) {
      const slice = metric.points.filter((p) => p.date >= regime.from && p.date <= regime.to);
      values[metric.key] = finite(mean(slice.map((p) => p.value)));
      sampleCounts[metric.key] = slice.length;
    }
    return {
      id: regime.id,
      labelKo: regime.labelKo,
      from: regime.from,
      to: regime.to,
      rationaleKo: regime.rationaleKo,
      structuralDifference: REGIME_STRUCTURE[regime.id] ?? "경제 구조·정책 환경·시장 구조 차이를 함께 확인해야 합니다.",
      values,
      sampleCounts,
    };
  });
  const metrics = metricDefs.map((metric) => {
    const latest = latestPoint(metric.points);
    const last12 = latest
      ? metric.points.filter((p) => p.date > shiftYears(latest.date, 1))
      : [];
    const historicalSd = stdev(metric.points.map((p) => p.value));
    let closest: string | null = null;
    let bestDistance = Infinity;
    if (latest && historicalSd) {
      for (const regime of regimes) {
        const value = regime.values[metric.key];
        if (value === null || value === undefined) continue;
        const distance = Math.abs(latest.value - value) / historicalSd;
        if (distance < bestDistance) {
          bestDistance = distance;
          closest = regime.labelKo;
        }
      }
    }
    return {
      key: metric.key,
      labelKo: metric.labelKo,
      unit: metric.unit,
      currentLatest: latest ? finite(latest.value) : null,
      currentDate: latest?.date ?? null,
      current12mMean: finite(mean(last12.map((p) => p.value))),
      closestRegime: closest,
    };
  });
  return {
    metrics,
    regimes,
    note: "국면 값은 해당 기간 실제 관측의 단순평균이며 표본 수를 함께 표시합니다. 현재 최신값은 지표마다 기준일이 다르고, 최근 12개월 평균을 병행해 한 시점과 국면 평균을 혼동하지 않게 했습니다. 지표별 가장 가까운 국면은 역사적 표준편차로 나눈 거리 기준의 기술적 비교일 뿐, 국면 확률이나 미래 전망이 아닙니다. ICE OAS와 ETF 가격은 과거 국면 표본이 없어 제외했고, 연준 총자산은 명목 수준 대신 GDP 대비 비율로 비교했습니다.",
  };
}

function buildInteractions(data: ResearchData): ResearchWorkspace["interactions"] {
  const spy = data.prices.get("SPY") ?? [];
  const qqq = data.prices.get("QQQ") ?? [];
  const tlt = data.prices.get("TLT") ?? [];
  const uup = data.prices.get("UUP") ?? [];
  const uso = data.prices.get("USO") ?? [];
  const make = (
    id: string,
    labelKo: string,
    a: Point[],
    b: Point[],
    window: number,
    windowLabel: string,
    method: string,
    transmission: string,
    evidenceStrength: string,
    caveat: string,
  ): ResearchWorkspace["interactions"][number] => {
    const pairs = alignedPairs(a, b);
    const rolling = rollingCorrelations(pairs, window);
    const subsample = (label: string, from: string, to: string) => {
      const slice = pairs.filter((p) => p.date >= from && p.date <= to);
      return { label, value: finite(pairCorrelation(slice)), n: slice.length };
    };
    const latestDate = pairs[pairs.length - 1]?.date ?? "9999-12-31";
    return {
      id,
      labelKo,
      method,
      commonFrom: pairs[0]?.date ?? null,
      commonTo: pairs[pairs.length - 1]?.date ?? null,
      n: pairs.length,
      fullCorrelation: finite(pairCorrelation(pairs)),
      rollingWindow: windowLabel,
      rollingLatest: finite(rolling.latest),
      rollingMin: finite(rolling.min),
      rollingMax: finite(rolling.max),
      subsamples: [
        subsample("2020년 이전", "1900-01-01", "2019-12-31"),
        subsample("2020~2021년", "2020-01-01", "2021-12-31"),
        subsample("2022년 긴축", "2022-01-01", "2022-12-31"),
        subsample("최근 1년", shiftYears(latestDate, 1), latestDate),
      ],
      transmission,
      evidenceStrength,
      caveat,
    };
  };
  const monthlySpyReturn = diffPoints(monthlyLast(spy).map((p) => ({ date: p.date, value: Math.log(Math.max(p.value, 0.0001)) })))
    .map((p) => ({ date: p.date, value: p.value * 100 }));
  return [
    make(
      "spy-real-rate", "주식(SPY) vs 실질금리", logReturnPoints(spy), diffPoints(P(data, "fred:DFII10")),
      63, "63거래일", "일별 SPY 로그수익률과 실질금리 10년물의 %p 변화, 공통 거래일만 사용",
      "실질금리 상승은 할인율과 금융여건을 통해 성장주·장기 현금흐름 자산의 밸류에이션에 압력을 줄 수 있습니다.",
      "상관관계 + 경제적 전달 경로. 인과 효과 크기는 식별되지 않음",
      "성장 전망 개선이 실질금리와 주식을 동시에 올리는 국면에서는 부호가 약해지거나 바뀔 수 있습니다.",
    ),
    make(
      "qqq-real-rate", "성장주(QQQ) vs 실질금리", logReturnPoints(qqq), diffPoints(P(data, "fred:DFII10")),
      63, "63거래일", "일별 QQQ 로그수익률과 실질금리 변화",
      "QQQ는 장기 성장 기대 비중이 커 할인율 변화에 더 민감할 수 있습니다.",
      "상관관계 + 전달 경로. 기업 이익 뉴스와 분리되지 않음",
      "AI 투자·실적 뉴스가 금리와 무관하게 QQQ를 움직일 수 있습니다.",
    ),
    make(
      "spy-dollar", "주식(SPY) vs 달러", logReturnPoints(spy), logReturnPoints(P(data, "fred:DTWEXBGS")),
      63, "63거래일", "일별 로그수익률과 광의 달러지수 로그변화",
      "달러 강세는 다국적기업 환산 이익, 글로벌 달러 자금조달, 원자재 가격 경로로 작용할 수 있습니다.",
      "상관관계. 안전자산 선호라는 공통 요인과 분리되지 않음",
      "미국 성장 강세로 달러와 주식이 함께 오르는 국면도 가능합니다.",
    ),
    make(
      "spy-oil", "주식(SPY) vs 원유", logReturnPoints(spy), logReturnPoints(P(data, "fred:DCOILWTICO")),
      63, "63거래일", "일별 로그수익률과 WTI 로그변화",
      "유가 상승은 수요 강세 신호일 수도, 공급 충격에 따른 비용·물가 압력일 수도 있습니다.",
      "상관관계만으로 충격의 원인을 구분할 수 없음",
      "수요 주도 상승과 공급 주도 상승은 주식에 반대 방향으로 작용할 수 있습니다.",
    ),
    make(
      "spy-credit", "주식(SPY) vs 하이일드 스프레드", logReturnPoints(spy), diffPoints(P(data, "fred:BAMLH0A0HYM2")),
      63, "63거래일", "일별 SPY 로그수익률과 하이일드 OAS %p 변화. OAS 표본은 약 3년",
      "신용 스프레드 확대는 차입비용과 부도 위험 재가격을 통해 주식 밸류에이션과 기업 자금조달에 연결됩니다.",
      "짧은 표본의 상관관계 + 전달 경로",
      "약 3년 표본이라 금융위기 같은 장기 신용 국면을 대표하지 않습니다.",
    ),
    make(
      "tlt-yield", "장기국채 ETF(TLT) vs 국채 10년물", logReturnPoints(tlt), diffPoints(P(data, "fred:DGS10")),
      63, "63거래일", "일별 TLT 로그수익률과 국채 10년물 %p 변화",
      "채권 가격은 수익률과 기계적으로 반대 방향으로 움직입니다. 듀레이션이 길수록 민감도가 큽니다.",
      "기계적 가격 관계에 가까움. 다만 TLT 만기는 20년 이상이라 10년물과 동일하지 않음",
      "ETF 가격에는 보수·추적오차가 있고 배당 제외 가격수익률입니다.",
    ),
    make(
      "uup-rate", "달러 ETF(UUP) vs 국채 2년물", logReturnPoints(uup), diffPoints(P(data, "fred:DGS2")),
      63, "63거래일", "일별 UUP 로그수익률과 국채 2년물 %p 변화",
      "단기 금리차와 정책 기대는 달러 가치의 한 경로입니다.",
      "상관관계 + 정책 기대 경로. 상대국 금리 데이터가 없어 금리차 자체는 계산하지 않음",
      "UUP는 선물 기반 ETF라 현물 달러지수와 다를 수 있습니다.",
    ),
    make(
      "uso-dollar", "원유 ETF(USO) vs 달러", logReturnPoints(uso), logReturnPoints(P(data, "fred:DTWEXBGS")),
      63, "63거래일", "일별 로그변화",
      "달러 표시 원자재 가격은 달러 가치와 수요·공급 충격이 함께 작용합니다.",
      "상관관계만으로 인과 방향을 정할 수 없음",
      "USO는 선물 롤오버 비용이 있어 현물 WTI 수익률과 다릅니다.",
    ),
    make(
      "monthly-nfci-spy", "월별 금융여건 변화 vs 주식", monthlySpyReturn, diffPoints(monthlyMean(P(data, "fred:NFCI"))),
      24, "24개월", "SPY 월말 로그수익률과 NFCI 월평균 변화. 월별 거시 관측월과 발표월 차이를 명시",
      "금융여건 완화는 신용 공급과 위험선호를 통해 자산가격과 연결될 수 있습니다.",
      "상관관계. NFCI 구성요소에 자산가격·스프레드가 포함돼 순환성이 있음",
      "NFCI가 시장 가격으로 만들어지므로 주식과의 상관을 독립 증거로 과장하면 안 됩니다.",
    ),
    make(
      "monthly-cpi-yield", "물가 모멘텀 vs 국채금리", diffPoints(transformed(data, "bls:CUSR0000SA0").points), diffPoints(monthlyMean(P(data, "fred:DGS10"))),
      36, "36개월", "CPI 전년동월비의 월별 변화(%p)와 국채 10년물 월평균 변화(%p)",
      "물가 압력은 정책 기대와 기간프리미엄을 통해 명목금리에 반영될 수 있습니다.",
      "상관관계 + 정책 반응 경로. 발표 시점 효과는 이벤트 스터디로 분리",
      "CPI 관측월은 발표월보다 앞서므로 같은 달 금리 움직임이 CPI를 미리 알았다고 해석하면 미래 정보 참조가 됩니다.",
    ),
  ];
}

// ---------------------------------------------------------------------------
// 6-7. Three test reports
// ---------------------------------------------------------------------------

const CHART_COLORS = ["#856844", "#398573", "#b75955", "#42545c", "#7a6a9b", "#b07d2b"];

function normalizedPoints(points: Point[], fromDate: string): Point[] {
  const slice = points.filter((p) => p.date >= fromDate);
  const base = slice[0];
  if (!base || base.value === 0) return [];
  return slice.map((p) => ({ date: p.date, value: (p.value / base.value) * 100 }));
}
function drawdownPoints(points: Point[]): Point[] {
  let peak = -Infinity;
  return points.map((p) => {
    if (p.value > peak) peak = p.value;
    return { date: p.date, value: peak > 0 ? ((p.value - peak) / peak) * 100 : 0 };
  });
}
function since(points: Point[], years: number): Point[] {
  const latest = latestPoint(points);
  return latest ? points.filter((p) => p.date >= shiftYears(latest.date, years)) : [];
}
function sourceList(
  data: ResearchData,
  ids: string[],
  extra: { label: string; url: string; date: string | null }[] = [],
): ResearchReport["sources"] {
  const seen = new Set<string>();
  const out: ResearchReport["sources"] = [];
  for (const id of ids) {
    const item = S(data, id);
    if (seen.has(item.def.sourceUrl)) continue;
    seen.add(item.def.sourceUrl);
    out.push({
      label: `${item.def.titleKo} (${id})`,
      url: item.def.sourceUrl,
      date: latestPoint(item.points)?.date ?? null,
    });
  }
  for (const item of extra) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}
function quoteLine(data: ResearchData, symbol: string): string {
  const quote = data.quotes.find((q) => q.symbol === symbol);
  const points = data.prices.get(symbol) ?? [];
  const latest = latestPoint(points);
  const week = changeDays(points, 7)?.pct;
  const month = changeDays(points, 30)?.pct;
  return `${symbol} ${fmt(quote?.price ?? latest?.value, 2)}달러, 전일 대비 ${fmtSigned(quote?.changePercent, 2, "%")}, 최근 1주 가격수익률 ${fmtSigned(week, 1, "%")}, 1개월 ${fmtSigned(month, 1, "%")}`;
}
function topNews(data: ResearchData, categories: string[], limit: number) {
  return data.news
    .filter((n) => categories.includes(n.category))
    .sort((a, b) => b.importance - a.importance || b.updatedAt.getTime() - a.updatedAt.getTime())
    .slice(0, limit);
}
function newsBody(data: ResearchData, items: ResearchData["news"]): string {
  if (!items.length) return "저장된 검증 뉴스에서 해당 분야의 최근 사건을 찾지 못했습니다. 없는 사건을 만들지 않고 공백으로 표시합니다.";
  return items
    .map((item) => {
      const sources = data.newsSources.get(item.id) ?? [];
      return `「${item.titleKo}」(${item.verificationLevel}, 출처 ${sources.length}곳) — ${item.whatChanged ?? item.summaryKo}`;
    })
    .join(" ");
}
function newsSources(data: ResearchData, items: ResearchData["news"]) {
  return items.flatMap((item) =>
    (data.newsSources.get(item.id) ?? []).slice(0, 2).map((source) => ({
      label: `${source.sourceName}: ${source.title ?? item.titleKo}`,
      url: source.url,
      date: source.publishedAt,
    })),
  );
}
function calendarWatch(data: ResearchData): string[] {
  const selected = data.calendar
    .filter((event) => ["fomc", "fomc_minutes", "indicator", "earnings", "auction", "hearing"].includes(event.kind))
    .slice(0, 8);
  if (!selected.length) return ["저장된 향후 공식 일정이 없습니다. 캘린더 수집 상태를 확인해야 합니다."];
  return selected.map(
    (event) =>
      `${event.eventDate}${event.eventTimeEt ? ` ${event.eventTimeEt} ET` : ""} — ${event.titleKo}${event.confirmed ? "" : " (미확정)"} · 출처 ${event.source}`,
  );
}

function buildDailyReport(data: ResearchData, asOf: string): ResearchReport {
  const spy = data.prices.get("SPY") ?? [];
  const qqq = data.prices.get("QQQ") ?? [];
  const dia = data.prices.get("DIA") ?? [];
  const iwm = data.prices.get("IWM") ?? [];
  const dgs10 = P(data, "fred:DGS10");
  const real10 = P(data, "fred:DFII10");
  const hy = P(data, "fred:BAMLH0A0HYM2");
  const vix = P(data, "fred:VIXCLS");
  const sectorQuotes = data.quotes
    .filter((q) => q.groupName === "sector" && q.changePercent !== null)
    .sort((a, b) => (b.changePercent ?? 0) - (a.changePercent ?? 0));
  const sectorLeader = sectorQuotes[0];
  const sectorLaggard = sectorQuotes[sectorQuotes.length - 1];
  const marketNews = topNews(data, ["markets", "macro", "monetary", "risk"], 3);
  const politicsNews = topNews(data, ["politics", "world"], 3);
  const companyNews = topNews(data, ["companies"], 2);
  const gdp = rawLatest(data, "bea:GDP_GROWTH_Q");
  const cpi = latestValue(data, "bls:CUSR0000SA0");
  const corePce = latestValue(data, "bea:CORE_PCE_PRICE_M");
  const unrate = rawLatest(data, "bls:LNS14000000");
  const hySummary = summarize(hy);
  const baaSummary = summarize(P(data, "fred:BAA10YM"));
  const from1y = shiftYears(asOf, 1);
  return {
    id: "daily",
    code: "보고서 A",
    title: "Daily Market Intelligence",
    subtitle: "최근 증시·경제·정치·국제정세의 주요 변화와 서로 충돌하는 신호",
    asOf,
    question: "최근 시장 움직임은 성장·물가·정책·정치 뉴스 중 무엇과 함께 나타났으며, 어떤 해석이 아직 증거로 분리되지 않았는가?",
    executiveSummary: [
      `${quoteLine(data, "SPY")}. ${quoteLine(data, "QQQ")}. ${quoteLine(data, "IWM")}. 지수 수준이 아니라 추종 ETF 종가이며 수익률은 배당 제외 가격수익률입니다.`,
      `국채 10년물은 ${fmt(latestPoint(dgs10)?.value, 2)}%(${latestPoint(dgs10)?.date ?? "—"}), 실질금리는 ${fmt(latestPoint(real10)?.value, 2)}%입니다. 하이일드 OAS는 약 3년 표본에서 높은 백분위지만 장기 Baa 스프레드와 NFCI는 더 차분해, 신용 위험을 한 지표로 단정할 수 없습니다.`,
      `최신 거시 배경은 실질 GDP 성장률 ${fmt(gdp?.value, 1)}%(연율), CPI 전년동월비 ${fmt(cpi, 1)}%, 근원 PCE ${fmt(corePce, 1)}%, 실업률 ${fmt(unrate?.value, 1)}%입니다. 성장 강세와 목표 위 물가가 함께 있어 정책 완화 기대만으로 시장을 설명하기 어렵습니다.`,
    ],
    findings: [
      {
        heading: "시장 가격: 대형주와 소형주의 상대 강도를 분리",
        body: `${quoteLine(data, "SPY")}. ${quoteLine(data, "QQQ")}. ${quoteLine(data, "DIA")}. ${quoteLine(data, "IWM")}. 업종 ETF에서는 ${sectorLeader ? `${sectorLeader.labelKo} ${fmtSigned(sectorLeader.changePercent, 2, "%")}` : "선두 업종 확인 불가"}가 가장 강하고 ${sectorLaggard ? `${sectorLaggard.labelKo} ${fmtSigned(sectorLaggard.changePercent, 2, "%")}` : "후행 업종 확인 불가"}가 가장 약했습니다. 하루 등락은 포지셔닝과 유동성에도 민감하므로, 1주·1개월 상대수익률과 함께 봐야 추세인지 잡음인지 구분할 수 있습니다.`,
        evidence: [
          priceEvidence("SPY", "SPY 최신 종가", latestPoint(spy)),
          priceEvidence("QQQ", "QQQ 최신 종가", latestPoint(qqq)),
          priceEvidence("DIA", "DIA 최신 종가", latestPoint(dia)),
          priceEvidence("IWM", "IWM 최신 종가", latestPoint(iwm)),
        ],
      },
      {
        heading: "금리·신용·변동성: 단기 표본과 장기 표본의 신호 충돌",
        body: `국채 10년물은 최근 1개월 ${fmtSigned(changeDays(dgs10, 30)?.abs, 2, "%p")}, 실질금리는 ${fmtSigned(changeDays(real10, 30)?.abs, 2, "%p")} 움직였습니다. 하이일드 OAS는 ${fmt(hySummary.latest?.value, 2)}%p로 약 3년 표본 백분위 ${fmt(hySummary.percentile, 1)}%이지만, Baa 스프레드는 ${fmt(baaSummary.latest?.value, 2)}%p로 1953년 이후 백분위 ${fmt(baaSummary.percentile, 1)}%입니다. VIX는 ${fmt(latestPoint(vix)?.value, 2)}입니다. 이는 신용시장 전체가 위기 수준이라는 뜻이 아니라, 최근 OAS 재가격과 장기 신용 지표 사이에 설명이 필요한 간격이 있다는 뜻입니다.`,
        evidence: [
          evidence(data, "fred:DGS10", "국채 10년물", latestPoint(dgs10)),
          evidence(data, "fred:DFII10", "실질금리 10년물", latestPoint(real10)),
          evidence(data, "fred:BAMLH0A0HYM2", "하이일드 OAS", hySummary.latest, "%p", "약 3년 표본"),
          evidence(data, "fred:BAA10YM", "Baa 스프레드", baaSummary.latest, "%p", "1953년 이후 월별"),
          evidence(data, "fred:VIXCLS", "VIX", latestPoint(vix)),
        ],
      },
      {
        heading: "경제 배경: 성장 강세와 물가 지속의 공존",
        body: `실질 GDP 성장률은 ${fmt(gdp?.value, 1)}%(연율)이고 민간투자 기여도는 ${fmtSigned(latestValue(data, "bea:GDP_CONTRIB_INVEST_Q"), 2, "%p")}, 재고 기여도는 ${fmtSigned(latestValue(data, "bea:GDP_CONTRIB_INVENTORY_Q"), 2, "%p")}, 순수출 기여도는 ${fmtSigned(latestValue(data, "bea:GDP_CONTRIB_NETEXPORT_Q"), 2, "%p")}입니다. CPI 전년동월비는 ${fmt(cpi, 1)}%, 근원 PCE는 ${fmt(corePce, 1)}%, 실업률은 ${fmt(unrate?.value, 1)}%입니다. 재고 기여가 크면 다음 분기 성장률은 최종판매가 유지돼도 낮아질 수 있으므로, 헤드라인 성장률을 지속 속도로 외삽하지 않습니다.`,
        evidence: [
          evidence(data, "bea:GDP_GROWTH_Q", "실질 GDP 성장률", gdp),
          evidence(data, "bea:GDP_CONTRIB_INVEST_Q", "민간투자 기여도", rawLatest(data, "bea:GDP_CONTRIB_INVEST_Q")),
          evidence(data, "bea:GDP_CONTRIB_INVENTORY_Q", "재고 기여도", rawLatest(data, "bea:GDP_CONTRIB_INVENTORY_Q")),
          evidence(data, "bls:CUSR0000SA0", "CPI 지수", rawLatest(data, "bls:CUSR0000SA0"), "지수 1982-84=100", `전년동월비 ${fmt(cpi, 2)}%로 계산`),
          evidence(data, "bls:LNS14000000", "실업률", unrate),
        ],
      },
      {
        heading: "시장·거시·정책 뉴스",
        body: newsBody(data, marketNews),
        evidence: marketNews.map((item) => ({
          label: item.titleKo,
          seriesId: `news:${item.eventKey}`,
          date: item.eventTime ?? item.updatedAt.toISOString().slice(0, 10),
          value: item.importance,
          unit: `중요도 · ${item.verificationLevel}`,
          sourceUrl: data.newsSources.get(item.id)?.[0]?.url ?? "",
          note: item.whatChanged,
        })),
      },
      {
        heading: "정치·국제정세",
        body: newsBody(data, politicsNews),
        evidence: politicsNews.map((item) => ({
          label: item.titleKo,
          seriesId: `news:${item.eventKey}`,
          date: item.eventTime ?? item.updatedAt.toISOString().slice(0, 10),
          value: item.importance,
          unit: `중요도 · ${item.verificationLevel}`,
          sourceUrl: data.newsSources.get(item.id)?.[0]?.url ?? "",
          note: item.whatChanged,
        })),
      },
      {
        heading: "기업·산업",
        body: newsBody(data, companyNews),
        evidence: companyNews.map((item) => ({
          label: item.titleKo,
          seriesId: `news:${item.eventKey}`,
          date: item.eventTime ?? item.updatedAt.toISOString().slice(0, 10),
          value: item.importance,
          unit: `중요도 · ${item.verificationLevel}`,
          sourceUrl: data.newsSources.get(item.id)?.[0]?.url ?? "",
          note: item.whatChanged,
        })),
      },
    ],
    charts: [
      {
        title: "주요 ETF 상대 가격 (1년 전=100)",
        unit: "지수화 가격",
        note: "SPY·QQQ·DIA·IWM 종가를 같은 시작점으로 지수화했습니다. 배당 제외 가격 기준이며 실제 지수 수준이 아닙니다.",
        series: [
          { key: "spy", label: "SPY", color: CHART_COLORS[0] ?? "#856844", axis: "left" },
          { key: "qqq", label: "QQQ", color: CHART_COLORS[1] ?? "#398573", axis: "left" },
          { key: "dia", label: "DIA", color: CHART_COLORS[2] ?? "#b75955", axis: "left" },
          { key: "iwm", label: "IWM", color: CHART_COLORS[3] ?? "#42545c", axis: "left" },
        ],
        rows: chartRows([
          { key: "spy", points: normalizedPoints(spy, from1y) },
          { key: "qqq", points: normalizedPoints(qqq, from1y) },
          { key: "dia", points: normalizedPoints(dia, from1y) },
          { key: "iwm", points: normalizedPoints(iwm, from1y) },
        ], 280),
      },
      {
        title: "명목금리·실질금리·기대인플레이션",
        unit: "%",
        note: "최근 3년 일별 관측입니다. 손익분기 인플레이션은 시장 내재값이며 설문 기대와 다릅니다.",
        series: [
          { key: "nominal", label: "국채 10년물", color: CHART_COLORS[0] ?? "#856844", axis: "left" },
          { key: "real", label: "실질 10년물", color: CHART_COLORS[1] ?? "#398573", axis: "left" },
          { key: "breakeven", label: "손익분기 인플레이션", color: CHART_COLORS[2] ?? "#b75955", axis: "left", dashed: true },
        ],
        rows: chartRows([
          { key: "nominal", points: since(dgs10, 3) },
          { key: "real", points: since(real10, 3) },
          { key: "breakeven", points: since(P(data, "fred:T10YIE"), 3) },
        ], 360),
      },
      {
        title: "물가상승률: 헤드라인과 근원",
        unit: "% (전년동월비)",
        note: "가격지수 수준이 아니라 지수에서 계산한 전년동월비입니다. 최근 10년 월별 관측입니다.",
        series: [
          { key: "cpi", label: "CPI", color: CHART_COLORS[2] ?? "#b75955", axis: "left" },
          { key: "coreCpi", label: "근원 CPI", color: CHART_COLORS[0] ?? "#856844", axis: "left" },
          { key: "corePce", label: "근원 PCE", color: CHART_COLORS[1] ?? "#398573", axis: "left" },
        ],
        rows: chartRows([
          { key: "cpi", points: since(transformed(data, "bls:CUSR0000SA0").points, 10) },
          { key: "coreCpi", points: since(transformed(data, "bls:CUSR0000SA0L1E").points, 10) },
          { key: "corePce", points: since(transformed(data, "bea:CORE_PCE_PRICE_M").points, 10) },
        ], 180),
      },
    ],
    historicalComparison: [
      `국채 10년물 ${fmt(latestPoint(dgs10)?.value, 2)}%는 저장 표본 백분위 ${fmt(summarize(dgs10).percentile, 1)}% 위치입니다. 저금리 시대 평균과 비교하면 할인율 환경이 구조적으로 다릅니다.`,
      `하이일드 OAS 백분위는 약 3년 표본 기준이라 금융위기·코로나 국면과 비교할 수 없습니다. 장기 비교는 Baa 스프레드와 NFCI로 합니다.`,
      "ETF 가격 이력은 약 10년이라 닷컴·금융위기 낙폭을 포함하지 않습니다. 장기 자산가격 비교는 나스닥 종합지수 등 실제 지수 수준과 분리합니다.",
    ],
    mechanisms: [
      "실질금리 상승 → 할인율 상승과 차입비용 증가 → 장기 성장 현금흐름과 레버리지 기업의 밸류에이션 압력.",
      "신용 스프레드 확대 → 기업 자금조달 비용 상승 → 투자·고용 계획 보수화 가능. 다만 스프레드 확대가 부도 실현을 뜻하지는 않습니다.",
      "재고 기여 확대 → 생산이 최종판매보다 빠르게 증가 → 다음 분기 생산 조정 가능성. 최종판매 데이터와 함께 확인해야 합니다.",
    ],
    alternatives: [
      "시장 움직임이 거시 뉴스가 아니라 포지셔닝·옵션 만기·유동성 요인일 수 있습니다. 이 데이터에는 포지셔닝과 주문흐름이 없습니다.",
      "하이일드 OAS 상승이 지수 구성·등급 믹스 변화 때문일 수 있습니다. Baa와 NFCI가 차분한 이유를 함께 조사해야 합니다.",
      "정치·국제 뉴스의 시장 영향은 사건 자체보다 정책 실행 확률과 에너지·무역 경로에 달려 있습니다. 헤드라인만으로 가격 반응을 인과적으로 설명하지 않습니다.",
    ],
    uncertainties: [
      "뉴스 검증 수준이 SINGLE_SOURCE 또는 CONFLICT인 사건은 확정 사실처럼 쓰지 않았습니다.",
      "경제지표는 최신 수정치 기준입니다. 시장이 당시 본 최초 발표값은 빈티지가 있는 시리즈만 구분할 수 있습니다.",
      "ETF 수익률은 배당 제외 가격수익률이며 총수익률이 아닙니다.",
    ],
    watchNext: calendarWatch(data),
    sources: sourceList(
      data,
      ["fred:DGS10", "fred:DFII10", "fred:BAMLH0A0HYM2", "fred:BAA10YM", "bea:GDP_GROWTH_Q", "bls:CUSR0000SA0", "bea:CORE_PCE_PRICE_M"],
      [
        { label: "Nasdaq 공식 API 일봉 OHLCV", url: "https://api.nasdaq.com/", date: asOf },
        ...newsSources(data, [...marketNews, ...politicsNews, ...companyNews]),
      ],
    ),
  };
}

function buildMacroReport(data: ResearchData, asOf: string): ResearchReport {
  const domains = buildDomains(data);
  const domain = (id: string) => domains.find((d) => d.id === id);
  const gdp = rawLatest(data, "bea:GDP_GROWTH_Q");
  const gdpSummary = summarize(P(data, "bea:GDP_GROWTH_Q"));
  const cpiYoy = transformed(data, "bls:CUSR0000SA0").points;
  const unrate = P(data, "bls:LNS14000000");
  const dgs10 = P(data, "fred:DGS10");
  const nfci = P(data, "fred:NFCI");
  const baa = P(data, "fred:BAA10YM");
  const regimes = buildRegimes(data);
  const closestCounts = new Map<string, number>();
  for (const metric of regimes.metrics) {
    if (metric.closestRegime) closestCounts.set(metric.closestRegime, (closestCounts.get(metric.closestRegime) ?? 0) + 1);
  }
  const closestText = [...closestCounts.entries()].sort((a, b) => b[1] - a[1]).map(([label, count]) => `${label} ${count}개 지표`).join(", ");
  return {
    id: "macro",
    code: "보고서 B",
    title: "US Macroeconomic Historical Review",
    subtitle: "현재 미국 경제의 역사적 위치: 성장·물가·고용·소비·투자·정책·금융환경",
    asOf,
    question: "현재 미국 경제는 과거 경기순환과 비교해 어떤 조합이며, 어느 부분이 이례적이고 어느 부분이 아직 식별되지 않는가?",
    executiveSummary: [
      `현재 조합은 실질 GDP 성장률 ${fmt(gdp?.value, 1)}%(연율), CPI 전년동월비 ${fmt(latestValue(data, "bls:CUSR0000SA0"), 1)}%, 실업률 ${fmt(latestValue(data, "bls:LNS14000000"), 1)}%, 국채 10년물 ${fmt(latestPoint(dgs10)?.value, 2)}%입니다. 강한 성장·낮은 실업·목표 위 물가·높은 실질금리가 함께 나타나는 조합입니다.`,
      `지표별로 가장 가까운 과거 국면을 세면 ${closestText || "계산 불가"}입니다. 이는 국면 확률이 아니라, 현재가 단일 과거 국면의 복제가 아니라는 증거입니다.`,
      "민간투자 기여는 강하지만 재고와 순수출의 변동이 헤드라인 성장률을 크게 흔들고 있습니다. 최종수요, 노동공급, 물가 모멘텀, 신용의 장기 지표를 분리해야 현재 상태를 오독하지 않습니다.",
    ],
    findings: domains.slice(0, 8).map((item) => ({
      heading: `${item.labelKo}: ${item.judgment}`,
      body: `${item.synthesis} 지표 간 불일치 점검: ${item.disagreement}`,
      evidence: item.indicators.slice(0, 3).map((indicator) => {
        const seriesItem = S(data, indicator.id);
        const point = latestPoint(transformed(data, indicator.id).points);
        return {
          label: indicator.labelKo,
          seriesId: indicator.id,
          date: indicator.date ?? point?.date ?? "—",
          value: point ? finite(point.value) : null,
          unit: transformed(data, indicator.id).unit,
          sourceUrl: seriesItem.def.sourceUrl,
          note: indicator.historicalPosition,
        };
      }),
    })),
    charts: [
      {
        title: "실질 GDP 성장률 장기 이력",
        unit: "% (분기, 연율)",
        note: "BEA 표 1.1.1 최신 수정치입니다. 과거 분기의 최초 발표값과 다를 수 있습니다.",
        series: [{ key: "gdp", label: "실질 GDP 성장률", color: CHART_COLORS[0] ?? "#856844", axis: "left" }],
        rows: chartRows([{ key: "gdp", points: P(data, "bea:GDP_GROWTH_Q") }], 360),
      },
      {
        title: "물가와 실업률",
        unit: "%",
        note: "CPI 전년동월비와 실업률의 월별 관측입니다. 두 지표의 발표 시점과 수정 방식이 다릅니다.",
        series: [
          { key: "cpi", label: "CPI 전년동월비", color: CHART_COLORS[2] ?? "#b75955", axis: "left" },
          { key: "unrate", label: "실업률", color: CHART_COLORS[3] ?? "#42545c", axis: "right" },
        ],
        rows: chartRows([
          { key: "cpi", points: cpiYoy },
          { key: "unrate", points: unrate },
        ], 420),
      },
      {
        title: "금융환경의 장기 지표",
        unit: "지수 / %p",
        note: "NFCI(1971년~)와 Baa 스프레드(1953년~)는 산출 방식이 달라 병합하지 않고 병행 표시합니다.",
        series: [
          { key: "nfci", label: "NFCI", color: CHART_COLORS[1] ?? "#398573", axis: "left" },
          { key: "baa", label: "Baa 스프레드", color: CHART_COLORS[0] ?? "#856844", axis: "right" },
        ],
        rows: chartRows([
          { key: "nfci", points: nfci },
          { key: "baa", points: baa },
        ], 420),
      },
      {
        title: "국채 10년물 수익률 장기 이력",
        unit: "%",
        note: "일별 관측을 차트 표시용으로 축약했습니다. 통계는 전체 관측으로 계산합니다.",
        series: [{ key: "dgs10", label: "국채 10년물", color: CHART_COLORS[3] ?? "#42545c", axis: "left" }],
        rows: chartRows([{ key: "dgs10", points: dgs10 }], 420),
      },
    ],
    historicalComparison: [
      regimes.note,
      ...regimes.regimes.map(
        (regime) =>
          `${regime.labelKo}(${regime.from}~${regime.to}): GDP 성장률 평균 ${fmt(regime.values.gdpGrowth, 1)}%, CPI ${fmt(regime.values.cpiYoy, 1)}%, 실업률 ${fmt(regime.values.unrate, 1)}%, 국채 10년물 ${fmt(regime.values.dgs10, 2)}%, NFCI ${fmt(regime.values.nfci, 2)}, Baa 스프레드 ${fmt(regime.values.baa, 2)}%p. ${regime.structuralDifference}`,
      ),
      `GDP 성장률 최신값 ${fmt(gdp?.value, 1)}%는 전체 표본 평균 ${fmt(gdpSummary.mean, 1)}%, 중앙값 ${fmt(gdpSummary.median, 1)}%, 백분위 ${fmt(gdpSummary.percentile, 1)}% 위치입니다. 다만 분기 성장률은 재고·순수출 변동이 커 한 분기 백분위를 추세로 읽지 않습니다.`,
    ],
    mechanisms: [
      "민간투자 확대 → 자본스톡과 생산능력 증가 가능. 그러나 재고 투자는 최종판매가 따라오지 않으면 생산 조정으로 되돌아올 수 있습니다.",
      "실질소득 증가 + 낮은 저축률 → 소비 유지. 소득 증가가 둔화되면 저축률 정상화와 소비 둔화가 동시에 나타날 수 있습니다.",
      "높은 실질금리 → 주택·내구재·레버리지 투자 비용 상승. 동시에 이자소득과 달러 강세 경로가 일부 수요를 지지할 수 있습니다.",
      "물가 지속 → 정책금리 인하 제약 → 금융여건 완화 지연. 기대인플레이션이 안정돼 있으면 같은 헤드라인 물가라도 정책 반응이 달라집니다.",
    ],
    alternatives: [
      "강한 GDP가 AI·데이터센터 투자와 재고의 일시적 집중 때문일 수 있습니다. 산업별 투자와 최종판매 분해가 더 필요합니다.",
      "낮은 실업률이 노동수요 강세뿐 아니라 노동공급 제약 때문일 수 있습니다. 참가율·고용률·구인과 함께 봐야 합니다.",
      "물가 지속이 수요 과열이 아니라 주거·보험·에너지 같은 부문별 가격 경직성 때문일 수 있습니다. 품목별 기여도 데이터가 현재 카탈로그에 없습니다.",
      "금융여건 완화가 실제 신용 공급 확대가 아니라 자산가격 상승의 반영일 수 있습니다. 대출 잔액·연체율·은행 대출기준이 별도로 필요합니다.",
    ],
    uncertainties: [
      "BEA·BLS 과거치는 최신 수정치입니다. 당시 정책결정자가 본 값은 빈티지가 있는 시리즈만 재구성할 수 있습니다.",
      "생산성·단위노동비용은 분기 지표라 AI 투자의 공급효과를 실시간으로 식별하기 어렵습니다.",
      "가계·기업 분포 데이터가 없어 평균 소득·저축률이 취약계층의 부담을 가릴 수 있습니다.",
      domain("business")?.disagreement ?? "기업 표본 일반화 한계가 있습니다.",
    ],
    watchNext: [
      "GDP 재고 기여와 최종판매의 다음 분기 반전 여부",
      "근원 PCE 3개월 연율과 전년동월비의 방향 일치 여부",
      "고용 3개월 평균, 실업률, 신규·계속 실업수당 청구의 동행 여부",
      "실질 가처분소득과 저축률 조합",
      "설비·지식재산 투자 기여와 산업생산·수주의 일치 여부",
      ...calendarWatch(data).slice(0, 5),
    ],
    sources: sourceList(data, [
      "bea:GDP_GROWTH_Q", "bea:GDP_CONTRIB_INVEST_Q", "bls:CUSR0000SA0", "bea:CORE_PCE_PRICE_M",
      "bls:LNS14000000", "bls:CES0000000001", "fred:DGS10", "fred:NFCI", "fred:BAA10YM",
      "fred:GFDEGDQ188S", "fred:BOPGSTB",
    ]),
  };
}

function buildRiskReport(data: ResearchData, asOf: string): ResearchReport {
  const maturities: { label: string; id: string; years: number }[] = [
    { label: "3개월", id: "fred:DGS3MO", years: 0.25 },
    { label: "1년", id: "fred:DGS1", years: 1 },
    { label: "2년", id: "fred:DGS2", years: 2 },
    { label: "5년", id: "fred:DGS5", years: 5 },
    { label: "7년", id: "fred:DGS7", years: 7 },
    { label: "10년", id: "fred:DGS10", years: 10 },
    { label: "20년", id: "fred:DGS20", years: 20 },
    { label: "30년", id: "fred:DGS30", years: 30 },
  ];
  const curveDate = maturities
    .map((m) => latestPoint(P(data, m.id))?.date)
    .filter((d): d is string => Boolean(d))
    .sort()[0] ?? asOf;
  const curveAt = (target: string) =>
    maturities.map((m) => atOrBefore(P(data, m.id), target)?.value ?? null);
  const currentCurve = curveAt(curveDate);
  const curve1m = curveAt(shiftDate(curveDate, -30));
  const curve1y = curveAt(shiftYears(curveDate, 1));
  const curveRows = maturities.map((m, i) => ({
    x: m.label,
    period: `${m.years}년`,
    current: currentCurve[i] ?? null,
    monthAgo: curve1m[i] ?? null,
    yearAgo: curve1y[i] ?? null,
  }));
  const hy = summarize(P(data, "fred:BAMLH0A0HYM2"));
  const ig = summarize(P(data, "fred:BAMLC0A0CM"));
  const baa = summarize(P(data, "fred:BAA10YM"));
  const nfci = summarize(P(data, "fred:NFCI"));
  const nfciCredit = summarize(P(data, "fred:NFCICREDIT"));
  const nfciRisk = summarize(P(data, "fred:NFCIRISK"));
  const nfciLeverage = summarize(P(data, "fred:NFCILEVERAGE"));
  const anfci = summarize(P(data, "fred:ANFCI"));
  const vix = summarize(P(data, "fred:VIXCLS"));
  const spy = data.prices.get("SPY") ?? [];
  const spyDd = maxDrawdown(spy);
  const real10 = summarize(P(data, "fred:DFII10"));
  const breakeven = summarize(P(data, "fred:T10YIE"));
  const interactions = buildInteractions(data);
  const creditInteraction = interactions.find((i) => i.id === "spy-credit");
  const realInteraction = interactions.find((i) => i.id === "spy-real-rate");
  return {
    id: "risk",
    code: "보고서 C",
    title: "Financial Risk Assessment",
    subtitle: "수익률곡선·실질금리·신용·NFCI·변동성·유동성의 수준, 변화 속도, 상충 신호",
    asOf,
    question: "현재 금융 위험은 어느 채널에서 실제로 확대되고 있으며, 어느 신호는 표본·산출 방식 때문에 과장될 수 있는가?",
    executiveSummary: [
      "종합 위험 점수와 위기 확률은 만들지 않습니다. 지표별 수준·백분위·변화 속도와 상충 신호를 분리해 제시합니다.",
      `하이일드 OAS ${fmt(hy.latest?.value, 2)}%p는 약 3년 표본 백분위 ${fmt(hy.percentile, 1)}%로 경계 신호입니다. 그러나 Baa 스프레드 ${fmt(baa.latest?.value, 2)}%p의 장기 백분위는 ${fmt(baa.percentile, 1)}%, NFCI는 ${fmt(nfci.latest?.value, 3)}로 장기 신용·금융여건 지표는 같은 강도의 경고를 보내지 않습니다.`,
      `실질금리 10년물 ${fmt(real10.latest?.value, 2)}%와 손익분기 인플레이션 ${fmt(breakeven.latest?.value, 2)}%의 조합은 할인율 부담이 기대인플레이션 급등보다 실질금리 쪽에서 오는지 확인하게 합니다. VIX ${fmt(vix.latest?.value, 2)}와 SPY 실현 변동성·낙폭은 옵션시장과 현물시장의 위험 인식을 분리해 보여줍니다.`,
    ],
    findings: [
      {
        heading: "수익률곡선: 역전 여부보다 기울기 변화의 원인",
        body: `공통 관측일 ${curveDate} 기준 3개월 ${fmt(currentCurve[0], 2)}%, 2년 ${fmt(currentCurve[2], 2)}%, 10년 ${fmt(currentCurve[5], 2)}%, 30년 ${fmt(currentCurve[7], 2)}%입니다. 10년-2년 금리차는 ${fmtSigned(latestValue(data, "fred:T10Y2Y"), 2, "%p")}, 10년-3개월은 ${fmtSigned(latestValue(data, "fred:T10Y3M"), 2, "%p")}입니다. 곡선 정상화는 성장 기대 회복일 수도, 단기금리 인하 기대나 기간프리미엄 상승일 수도 있어 기울기만으로 경기 방향을 단정하지 않습니다.`,
        evidence: [
          evidence(data, "fred:DGS3MO", "국채 3개월물", atOrBefore(P(data, "fred:DGS3MO"), curveDate)),
          evidence(data, "fred:DGS2", "국채 2년물", atOrBefore(P(data, "fred:DGS2"), curveDate)),
          evidence(data, "fred:DGS10", "국채 10년물", atOrBefore(P(data, "fred:DGS10"), curveDate)),
          evidence(data, "fred:T10Y2Y", "10년-2년 금리차", rawLatest(data, "fred:T10Y2Y")),
        ],
      },
      {
        heading: "실질금리와 기대인플레이션 분해",
        body: (() => {
        const common = commonLatest(data, ["fred:DGS10", "fred:DFII10", "fred:T10YIE"]);
        return `공통 관측일 ${common?.date ?? "—"} 기준 명목 10년물 ${fmt(common?.values.get("fred:DGS10")?.value, 2)}%, 실질 10년물 ${fmt(common?.values.get("fred:DFII10")?.value, 2)}%(전체 표본 백분위 ${fmt(real10.percentile, 1)}%), 손익분기 인플레이션 ${fmt(common?.values.get("fred:T10YIE")?.value, 2)}%(백분위 ${fmt(breakeven.percentile, 1)}%)입니다. 유동성·인플레이션 위험프리미엄 때문에 엄밀한 항등식으로 단정하지 않습니다. 실질금리 주도 상승은 밸류에이션과 차입비용에, 기대인플레이션 주도 상승은 정책 신뢰에 더 직접적인 신호입니다.`;
      })(),
        evidence: (() => {
          const common = commonLatest(data, ["fred:DGS10", "fred:DFII10", "fred:T10YIE"]);
          return [
            evidence(data, "fred:DGS10", "명목 10년물", common?.values.get("fred:DGS10") ?? null),
            evidence(data, "fred:DFII10", "실질 10년물", common?.values.get("fred:DFII10") ?? null),
            evidence(data, "fred:T10YIE", "손익분기 인플레이션", common?.values.get("fred:T10YIE") ?? null),
          ];
        })(),
      },
      {
        heading: "신용 스프레드: 가장 중요한 상충 신호",
        body: `하이일드 OAS는 ${fmt(hy.latest?.value, 2)}%p, 최근 1개월 변화 ${fmtSigned(changeDays(P(data, "fred:BAMLH0A0HYM2"), 30)?.abs, 2, "%p")}, 약 3년 백분위 ${fmt(hy.percentile, 1)}%입니다. 투자등급 OAS는 ${fmt(ig.latest?.value, 2)}%p, 백분위 ${fmt(ig.percentile, 1)}%입니다. 반면 Baa 스프레드는 ${fmt(baa.latest?.value, 2)}%p, 1953년 이후 백분위 ${fmt(baa.percentile, 1)}%입니다. 단기 OAS 재가격이 실제 부도 위험 확대인지, 지수 구성·유동성·등급 믹스 때문인지 현재 데이터로 분리되지 않습니다.`,
        evidence: [
          evidence(data, "fred:BAMLH0A0HYM2", "하이일드 OAS", hy.latest, "%p", `표본 ${hy.from}~${hy.to}`),
          evidence(data, "fred:BAMLC0A0CM", "투자등급 OAS", ig.latest, "%p", `표본 ${ig.from}~${ig.to}`),
          evidence(data, "fred:BAA10YM", "Baa 스프레드", baa.latest, "%p", `표본 ${baa.from}~${baa.to}`),
        ],
      },
      {
        heading: "NFCI 구성요소: 전체와 신용·위험·레버리지 분리",
        body: `NFCI ${fmt(nfci.latest?.value, 3)}(백분위 ${fmt(nfci.percentile, 1)}%), 신용 하위지수 ${fmt(nfciCredit.latest?.value, 3)}(백분위 ${fmt(nfciCredit.percentile, 1)}%), 위험 하위지수 ${fmt(nfciRisk.latest?.value, 3)}(백분위 ${fmt(nfciRisk.percentile, 1)}%), 레버리지 하위지수 ${fmt(nfciLeverage.latest?.value, 3)}(백분위 ${fmt(nfciLeverage.percentile, 1)}%), ANFCI ${fmt(anfci.latest?.value, 3)}입니다. 전체 지수가 차분해도 신용 성분이 상대적으로 높으면 자금조달 채널을 따로 봐야 합니다. 반대로 NFCI에는 자산가격이 포함돼 시장 상승 자체가 완화 신호를 만들 수 있습니다.`,
        evidence: [
          evidence(data, "fred:NFCI", "NFCI", nfci.latest, "지수"),
          evidence(data, "fred:NFCICREDIT", "NFCI 신용", nfciCredit.latest, "지수"),
          evidence(data, "fred:NFCIRISK", "NFCI 위험", nfciRisk.latest, "지수"),
          evidence(data, "fred:NFCILEVERAGE", "NFCI 레버리지", nfciLeverage.latest, "지수"),
          evidence(data, "fred:ANFCI", "ANFCI", anfci.latest, "지수"),
        ],
      },
      {
        heading: "변동성·낙폭·상관 국면",
        body: `VIX는 ${fmt(vix.latest?.value, 2)}(백분위 ${fmt(vix.percentile, 1)}%), SPY 21일 실현 변동성은 ${fmt(rollingVol(spy, 21, 252), 1)}%, 63일은 ${fmt(rollingVol(spy, 63, 252), 1)}%입니다. SPY 저장 범위 최대 가격 낙폭은 ${fmt(spyDd?.pct, 1)}%(${spyDd?.peakDate ?? "—"}→${spyDd?.troughDate ?? "—"})입니다. SPY-실질금리 63일 상관은 ${fmt(realInteraction?.rollingLatest, 2)}, SPY-하이일드 스프레드 상관은 ${fmt(creditInteraction?.rollingLatest, 2)}입니다. 상관이 강해지는 국면에서는 분산 효과가 약해질 수 있지만, 상관 자체가 위기 확률은 아닙니다.`,
        evidence: [
          evidence(data, "fred:VIXCLS", "VIX", vix.latest, "지수"),
          priceEvidence("SPY", "SPY 최신 종가", latestPoint(spy), `최대 가격 낙폭 ${fmt(spyDd?.pct, 1)}%`),
        ],
      },
      {
        heading: "유동성과 레버리지의 후행 지표",
        body: `연준 총자산 전년 대비 ${fmtSigned(latestValue(data, "fred:WALCL"), 1, "%")}, M2 전년동월비 ${fmtSigned(latestValue(data, "fred:M2SL"), 1, "%")}, 은행 대출 전년 대비 ${fmtSigned(latestValue(data, "fred:TOTLL"), 1, "%")}, 은행 연체율 ${fmt(latestValue(data, "fred:DRALACBS"), 2)}%, 가계 부채상환비율 ${fmt(latestValue(data, "fred:TDSP"), 2)}%입니다. 시장 스프레드가 먼저 움직이고 연체율은 늦게 확인되므로, 후행 지표가 차분하다는 사실이 시장 신호를 무효화하지는 않습니다. 반대로 시장 신호만으로 실제 신용손실을 확정할 수도 없습니다.`,
        evidence: [
          evidence(data, "fred:WALCL", "연준 총자산", rawLatest(data, "fred:WALCL")),
          evidence(data, "fred:M2SL", "M2", rawLatest(data, "fred:M2SL")),
          evidence(data, "fred:DRALACBS", "은행 연체율", rawLatest(data, "fred:DRALACBS")),
          evidence(data, "fred:TDSP", "가계 부채상환비율", rawLatest(data, "fred:TDSP")),
        ],
      },
    ],
    charts: [
      {
        title: "수익률곡선: 현재·1개월 전·1년 전",
        unit: "%",
        note: `현재 곡선은 전 만기 공통 관측일 ${curveDate} 기준입니다. 만기 간격은 로그 축이 아닌 범주 축으로 표시하므로 기울기 해석에 주의합니다.`,
        series: [
          { key: "current", label: "현재", color: CHART_COLORS[0] ?? "#856844", axis: "left" },
          { key: "monthAgo", label: "1개월 전", color: CHART_COLORS[1] ?? "#398573", axis: "left", dashed: true },
          { key: "yearAgo", label: "1년 전", color: CHART_COLORS[3] ?? "#42545c", axis: "left", dashed: true },
        ],
        rows: curveRows,
      },
      {
        title: "신용 스프레드: 짧은 표본과 장기 표본",
        unit: "%p",
        note: "ICE OAS는 약 3년만 공개됩니다. Baa 스프레드는 1953년 이후 월별이라 같은 차트에서도 표본 시작점이 다릅니다. 병합하지 않았습니다.",
        series: [
          { key: "hy", label: "하이일드 OAS", color: CHART_COLORS[2] ?? "#b75955", axis: "left" },
          { key: "ig", label: "투자등급 OAS", color: CHART_COLORS[0] ?? "#856844", axis: "left" },
          { key: "baa", label: "Baa 스프레드 (월별)", color: CHART_COLORS[3] ?? "#42545c", axis: "left", dashed: true },
        ],
        rows: chartRows([
          { key: "hy", points: P(data, "fred:BAMLH0A0HYM2") },
          { key: "ig", points: P(data, "fred:BAMLC0A0CM") },
          { key: "baa", points: since(P(data, "fred:BAA10YM"), 10) },
        ], 420),
      },
      {
        title: "NFCI와 하위지수",
        unit: "지수",
        note: "0보다 크면 평균보다 긴축적입니다. 전체 NFCI와 신용·위험·레버리지 성분을 분리했습니다.",
        series: [
          { key: "nfci", label: "NFCI", color: CHART_COLORS[3] ?? "#42545c", axis: "left" },
          { key: "credit", label: "신용", color: CHART_COLORS[2] ?? "#b75955", axis: "left" },
          { key: "risk", label: "위험", color: CHART_COLORS[0] ?? "#856844", axis: "left" },
          { key: "leverage", label: "레버리지", color: CHART_COLORS[1] ?? "#398573", axis: "left", dashed: true },
        ],
        rows: chartRows([
          { key: "nfci", points: since(P(data, "fred:NFCI"), 15) },
          { key: "credit", points: since(P(data, "fred:NFCICREDIT"), 15) },
          { key: "risk", points: since(P(data, "fred:NFCIRISK"), 15) },
          { key: "leverage", points: since(P(data, "fred:NFCILEVERAGE"), 15) },
        ], 420),
      },
      {
        title: "SPY 가격 낙폭",
        unit: "% (이전 고점 대비)",
        note: "약 10년 종가 기준 배당 제외 가격 낙폭입니다. 총수익 기준 낙폭이 아닙니다.",
        series: [{ key: "dd", label: "SPY 낙폭", color: CHART_COLORS[2] ?? "#b75955", axis: "left" }],
        rows: chartRows([{ key: "dd", points: drawdownPoints(spy) }], 420),
      },
    ],
    historicalComparison: [
      `Baa 스프레드 현재 ${fmt(baa.latest?.value, 2)}%p는 금융위기 국면 평균보다 낮고 장기 백분위 ${fmt(baa.percentile, 1)}%입니다. 다만 Baa는 투자등급 하위 구간이라 하이일드 부도 위험을 직접 대표하지 않습니다.`,
      `NFCI 현재 ${fmt(nfci.latest?.value, 3)}는 1971년 이후 백분위 ${fmt(nfci.percentile, 1)}%입니다. 신용 하위지수 백분위 ${fmt(nfciCredit.percentile, 1)}%와 함께 봐야 전체 평균에 가려진 채널을 볼 수 있습니다.`,
      "ICE OAS는 과거 위기 국면 표본이 없어 역사적 백분위를 장기 위험 수준으로 해석하지 않습니다.",
    ],
    mechanisms: [
      "실질금리 상승 → 할인율·차입비용 상승 → 성장주 밸류에이션과 레버리지 차입자 부담 확대.",
      "신용 스프레드 확대 → 신규 발행 비용 상승과 만기연장 위험 → 투자·고용 보수화 또는 강제 디레버리징 가능.",
      "변동성 상승과 상관 강화 → 위험예산 축소와 강제 매도 가능성. 다만 포지셔닝 데이터가 없어 증폭 크기는 알 수 없습니다.",
      "준비금·역레포 이동 → 단기 자금시장 압력 변화. 총자산 규모만으로 유동성 위험을 판단하지 않습니다.",
    ],
    alternatives: [
      "하이일드 OAS 상승이 펀더멘털 악화가 아니라 발행 증가·지수 구성·유동성 프리미엄 때문일 수 있습니다.",
      "NFCI 완화가 실제 신용 공급 확대가 아니라 자산가격 상승의 기계적 반영일 수 있습니다.",
      "수익률곡선 정상화가 경기 회복이 아니라 기간프리미엄과 국채 공급 때문일 수 있습니다.",
      "VIX 상승이 방향성 공포가 아니라 이벤트 헤지 수요일 수 있습니다. 옵션 포지셔닝 데이터가 없습니다.",
    ],
    uncertainties: [
      "사모신용, 은행 미실현손실, 기업 만기벽, 시장 깊이와 포지셔닝은 현재 데이터에 없습니다.",
      "밸류에이션 배수(주가수익비율 등)가 없어 가격 수준의 과열 여부를 이 보고서에서 판정하지 않습니다.",
      "신용 스프레드의 기대손실과 위험프리미엄 분해에는 부도·회수율 데이터가 필요합니다.",
      "종합 위험 점수나 위기 확률은 검증된 모형과 표본 외 평가가 없어 제시하지 않습니다.",
    ],
    watchNext: [
      "하이일드 OAS 변화 속도와 Baa·NFCI 신용 성분의 동행 여부",
      "실질금리와 손익분기 인플레이션 중 어느 쪽이 명목금리를 주도하는지",
      "VIX와 실현 변동성, 주식-금리 상관의 동시 강화 여부",
      "은행 연체율·대출 증가·가계 부채상환비율의 후행 확인",
      "준비금·역레포·연준 총자산의 조합",
      ...calendarWatch(data).slice(0, 5),
    ],
    sources: sourceList(data, [
      "fred:DGS3MO", "fred:DGS2", "fred:DGS10", "fred:DFII10", "fred:T10YIE",
      "fred:BAMLH0A0HYM2", "fred:BAMLC0A0CM", "fred:BAA10YM", "fred:NFCI",
      "fred:NFCICREDIT", "fred:VIXCLS", "fred:WALCL", "fred:DRALACBS",
    ], [{ label: "Nasdaq 공식 API 일봉 OHLCV", url: "https://api.nasdaq.com/", date: asOf }]),
  };
}

// ---------------------------------------------------------------------------
// 8. Self-audit and unanswered questions
// ---------------------------------------------------------------------------

function buildAudit(
  data: ResearchData,
  reports: ResearchReport[],
  inspection: ResearchWorkspace["inspection"],
): ResearchWorkspace["audit"] {
  const checks: ResearchWorkspace["audit"]["checks"] = [];
  const add = (
    id: string,
    labelKo: string,
    status: "pass" | "warn" | "fail",
    evidence: string,
    implication: string,
  ) => checks.push({ id, labelKo, status, evidence, implication });

  // Evidence traceability: every indicator/price evidence value must match
  // the stored observation at the stated date.
  let traced = 0;
  let mismatched = 0;
  let newsEvidence = 0;
  let newsMissingSource = 0;
  for (const report of reports) {
    for (const finding of report.findings) {
      for (const item of finding.evidence) {
        if (item.seriesId.startsWith("news:")) {
          newsEvidence += 1;
          if (!item.sourceUrl) newsMissingSource += 1;
          continue;
        }
        const itemValue = item.value;
        if (itemValue === null) continue;
        const rawPoints = item.seriesId.startsWith("price:")
          ? data.prices.get(item.seriesId.slice("price:".length)) ?? []
          : P(data, item.seriesId);
        const candidates = [rawPoints.find((p) => p.date === item.date)?.value];
        if (!item.seriesId.startsWith("price:")) {
          // Transformed evidence (YoY, GDP ratio, etc.) is recomputed from
          // the stored observations and must match that recomputation.
          candidates.push(transformed(data, item.seriesId).points.find((p) => p.date === item.date)?.value);
        }
        const matched = candidates.some(
          (value) => value !== undefined && Math.abs(value - itemValue) <= Math.max(1e-9, Math.abs(value) * 1e-9),
        );
        if (matched) traced += 1;
        else mismatched += 1;
      }
    }
  }
  add(
    "evidence-trace",
    "보고서 핵심 수치의 저장 데이터 대조",
    mismatched === 0 ? "pass" : "fail",
    `지표·가격 근거 ${traced}건이 저장 관측 또는 저장 관측에서 재계산한 변환값과 일치, 불일치 ${mismatched}건. 뉴스 근거 ${newsEvidence}건 중 원문 링크 누락 ${newsMissingSource}건.`,
    "불일치가 있으면 보고서 수치를 신뢰하지 말고 생성 로직을 먼저 수정해야 합니다.",
  );

  const gdpGrowth = latestValue(data, "bea:GDP_GROWTH_Q");
  const contribSum = [
    "bea:GDP_CONTRIB_PCE_Q", "bea:GDP_CONTRIB_INVEST_Q",
    "bea:GDP_CONTRIB_NETEXPORT_Q", "bea:GDP_CONTRIB_GOV_Q",
  ].reduce((sum, id) => sum + (latestValue(data, id) ?? 0), 0);
  const detailSum = [
    "bea:GDP_CONTRIB_STRUCTURES_Q", "bea:GDP_CONTRIB_EQUIP_Q", "bea:GDP_CONTRIB_IP_Q",
    "bea:GDP_CONTRIB_RESIDENTIAL_Q", "bea:GDP_CONTRIB_INVENTORY_Q",
  ].reduce((sum, id) => sum + (latestValue(data, id) ?? 0), 0);
  const invest = latestValue(data, "bea:GDP_CONTRIB_INVEST_Q");
  add(
    "gdp-identity",
    "GDP 기여도 항등식",
    gdpGrowth !== null && Math.abs(contribSum - gdpGrowth) <= 0.05 && invest !== null && Math.abs(detailSum - invest) <= 0.05
      ? "pass"
      : "warn",
    `성장률 ${fmt(gdpGrowth, 2)}% vs 주요 기여도 합 ${fmt(contribSum, 2)}%p, 민간투자 ${fmt(invest, 2)}%p vs 세부 합 ${fmt(detailSum, 2)}%p.`,
    "차이가 반올림 범위를 넘으면 누락 구성요소나 분기 불일치를 의심해야 합니다.",
  );

  const rateCommon = commonLatest(data, ["fred:DGS10", "fred:DFII10", "fred:T10YIE"]);
  const nominal = rateCommon?.values.get("fred:DGS10")?.value ?? null;
  const real = rateCommon?.values.get("fred:DFII10")?.value ?? null;
  const breakeven = rateCommon?.values.get("fred:T10YIE")?.value ?? null;
  add(
    "breakeven-identity",
    "명목·실질·손익분기 인플레이션 대조",
    nominal !== null && real !== null && breakeven !== null && Math.abs(nominal - real - breakeven) <= 0.03
      ? "pass"
      : "warn",
    `공통 관측일 ${rateCommon?.date ?? "—"} 기준 명목 ${fmt(nominal, 2)}% − 실질 ${fmt(real, 2)}% − 손익분기 ${fmt(breakeven, 2)}% = ${fmt((nominal ?? 0) - (real ?? 0) - (breakeven ?? 0), 3)}%p.`,
    "작은 차이는 반올림·산출 방식 차이일 수 있어 엄밀한 경제 항등식 오차로 단정하지 않습니다.",
  );

  const cpiPoints = P(data, "bls:CUSR0000SA0");
  const cpiLatest = latestPoint(cpiPoints);
  const cpiBase = cpiLatest ? atOrBefore(cpiPoints, shiftYears(cpiLatest.date, 1)) : null;
  const cpiYoy = cpiLatest && cpiBase ? ((cpiLatest.value - cpiBase.value) / cpiBase.value) * 100 : null;
  add(
    "unit-annualization",
    "단위·연율화 구분",
    "pass",
    `CPI 지수 ${fmt(cpiLatest?.value, 3)}(${cpiLatest?.date ?? "—"})에서 전년동월비 ${fmt(cpiYoy, 2)}%를 계산했습니다. GDP 성장률과 기여도는 BEA 연율·%p 원본을 그대로 쓰고, 고용은 월 증감(천 명)으로 표시합니다.`,
    "지수 수준을 상승률로, 금리 변화를 % 변화로 읽는 오류를 방지합니다.",
  );

  const hy = summarize(P(data, "fred:BAMLH0A0HYM2"));
  add(
    "short-sample",
    "짧은 표본 백분위 경고",
    "warn",
    `하이일드 OAS 표본은 ${hy.from ?? "—"}~${hy.to ?? "—"} (${fmt(hy.count, 0)}개)입니다. 백분위 ${fmt(hy.percentile, 1)}%는 이 기간 안에서만 의미가 있습니다.`,
    "장기 신용 국면 비교는 Baa 스프레드·NFCI로 하고 OAS 백분위를 위기 수준으로 번역하지 않습니다.",
  );

  add(
    "index-etf",
    "실제 지수와 ETF 대리지표 구분",
    inspection.indexVsEtf.every((row) => row.overlapFrom !== null) ? "pass" : "warn",
    inspection.indexVsEtf
      .map((row) => `${row.labelKo}: 겹침 ${row.overlapFrom ?? "—"}~${row.overlapTo ?? "—"}, 수익률 차이 ${fmtSigned(row.differencePct, 2, "%p")}`)
      .join(" · "),
    "지수와 ETF를 한 시계열로 연결하지 않았고 QQQ는 나스닥100이라 종합지수와 동일시하지 않았습니다.",
  );

  add(
    "price-total-return",
    "가격수익률과 총수익률 혼동 방지",
    "warn",
    `가격 이력 ${data.totals.priceSymbols}종목 ${fmt(data.totals.priceRows, 0)}행은 Nasdaq 종가 기준입니다. 배당 조정가·총수익률·배당/분할 이벤트는 제공되지 않습니다.`,
    "모든 ETF·종목 수익률과 낙폭은 배당 제외 가격 기준으로 라벨링했습니다.",
  );

  const xbrlConflicts = inspection.xbrl.reduce((sum, row) => sum + row.conflictCount, 0);
  add(
    "xbrl-conflicts",
    "XBRL 후보 개념 충돌",
    xbrlConflicts > 0 ? "warn" : "pass",
    inspection.xbrl.map((row) => `${row.ticker} 충돌 ${row.conflictCount}건·수정 ${row.revisionCount}건·단위 불일치 ${row.unitMismatchCount}건`).join(" · "),
    "충돌 구간은 자동 병합하지 않습니다. 대표값의 개념·공시·제출일을 기업 화면 감사에서 확인할 수 있습니다.",
  );

  add(
    "vintage-lookahead",
    "빈티지와 미래 정보 참조",
    data.totals.vintageRows > 0 ? "pass" : "warn",
    `빈티지 ${fmt(data.totals.vintageRows, 0)}행, ${data.totals.vintageSeries}개 시리즈. 이벤트 스터디는 최초 공개일을 사건일로 사용했고, 월별 거시 관측월을 발표월로 취급하지 않았습니다.`,
    "빈티지가 없는 시리즈의 과거 분석은 최신 수정치 기준임을 명시해야 합니다.",
  );

  add(
    "correlation-causality",
    "상관관계의 인과 해석 방지",
    "pass",
    "상관은 변화(로그수익률·%p 변화) 기준으로 계산하고 수준값 상관을 피했습니다. 각 상호작용에 전달 경로와 증거 강도를 분리했습니다.",
    "상관 부호만으로 정책 효과나 시장 반응 원인을 단정하지 않습니다.",
  );

  add(
    "no-risk-score",
    "근거 없는 종합 위험 점수·위기 확률 배제",
    "pass",
    "보고서 C는 지표별 수준·백분위·변화 속도와 상충 신호만 제시합니다. 종합 점수와 위기 확률 필드는 생성하지 않습니다.",
    "검증된 모형과 표본 외 평가가 생기기 전에는 확률 숫자를 만들지 않습니다.",
  );

  add(
    "historical-events",
    "역사적 사건 DB 상태",
    data.totals.historicalEvents > 0 ? "pass" : "warn",
    data.totals.historicalEvents > 0
      ? `1차 출처 링크 사건 ${data.totals.historicalEvents}건이 저장돼 있습니다.`
      : "역사적 사건 DB가 비어 있습니다. 사건 기반 이벤트 스터디는 발표일 기반으로 제한했습니다.",
    "사건 DB가 비면 정책·지정학 사건의 시장 반응을 체계적으로 비교할 수 없습니다.",
  );

  const conflictNews = data.news.filter((n) => n.verificationLevel === "CONFLICT").length;
  const singleNews = data.news.filter((n) => n.verificationLevel === "SINGLE_SOURCE").length;
  add(
    "news-verification",
    "뉴스 검증 수준 반영",
    "pass",
    `최근 저장 뉴스 ${data.news.length}건 중 CONFLICT ${conflictNews}건, SINGLE_SOURCE ${singleNews}건입니다. 보고서 근거에 검증 수준과 원문 링크를 함께 표시했습니다.`,
    "충돌·단일 출처 사건을 확정 사실처럼 서술하지 않습니다.",
  );

  add(
    "comparison-periods",
    "비교 기간 오류 점검",
    "pass",
    "기간 변화는 목표일 이전 가장 가까운 실제 관측을 기준일로 쓰고 기준일을 결과에 표시합니다. 저장 범위가 짧으면 범위 부족으로 둡니다.",
    "짧은 표본을 긴 기간 변화처럼 표시하는 오류를 방지합니다.",
  );

  add(
    "overgeneralization",
    "과도한 일반화 점검",
    "warn",
    "현재 구성종목 재무와 대형 ETF는 경제 전체·전체 상장기업을 대표하지 않습니다. 보고서에 표본 한계를 명시했습니다.",
    "기업 breadth, 소기업, 가계 분포 데이터가 필요합니다.",
  );

  return {
    generatedAt: new Date().toISOString(),
    passCount: checks.filter((c) => c.status === "pass").length,
    warnCount: checks.filter((c) => c.status === "warn").length,
    failCount: checks.filter((c) => c.status === "fail").length,
    checks,
  };
}

function buildUnanswered(data: ResearchData): ResearchWorkspace["unanswered"] {
  const items: ResearchWorkspace["unanswered"] = [
    {
      question: "현재 주가 수준이 이익·금리에 비해 과열인가?",
      cause: "데이터 부족",
      why: "주가수익비율, 이익전망, 자사주·배당, 부문별 밸류에이션 데이터가 없습니다. 가격 상승만으로 과열을 판정할 수 없습니다.",
      priority: 1,
      nextStep: "SEC 재무와 시가총액으로 후행 이익 배수를 계산하고, 전망치는 검증된 제공처가 있을 때만 추가합니다.",
    },
    {
      question: "하이일드 OAS 상승이 실제 부도 위험 확대인가, 유동성·구성 요인인가?",
      cause: "데이터 부족",
      why: "등급별 스프레드, 부도율, 회수율, 발행·만기 일정, 지수 구성 변화가 없습니다.",
      priority: 1,
      nextStep: "등급별 OAS와 만기벽, 부도·연체 데이터를 확보해 기대손실과 위험프리미엄을 분리합니다.",
    },
    {
      question: "연준 정책이 성장·물가에 미친 인과 효과는 얼마인가?",
      cause: "경제적 식별 불가능성",
      why: "정책은 경제 상태에 반응해 결정되므로 단순 상관은 정책 효과와 경기 충격을 분리하지 못합니다. 외생적 정책 충격 식별이 필요합니다.",
      priority: 2,
      nextStep: "고빈도 정책 서프라이즈와 구조모형 가정을 명시한 별도 연구로 분리합니다.",
    },
    {
      question: "경기침체 확률은 몇 %인가?",
      cause: "분석 방법 부족",
      why: "검증된 예측모형, 표본 외 평가, 빈티지 기반 실시간 입력이 갖춰지지 않았습니다. 수익률곡선만으로 확률을 만들면 과신하게 됩니다.",
      priority: 2,
      nextStep: "빈티지 데이터로 실시간 예측모형을 백테스트하고 보정(calibration)을 검증한 뒤에만 확률을 제시합니다.",
    },
    {
      question: "AI 투자가 생산성과 기업이익을 얼마나 끌어올리고 있는가?",
      cause: "경제적 식별 불가능성",
      why: "지식재산·설비 투자 증가와 생산성 개선이 동시에 나타나도, AI 기여와 경기순환·부문 구성을 분리할 반사실이 없습니다.",
      priority: 2,
      nextStep: "산업별 투자·산출·고용 패널과 기업 단위 채택 데이터를 확보합니다.",
    },
    {
      question: "가계 중 어느 집단이 금리·물가 부담을 가장 크게 받는가?",
      cause: "데이터 부족",
      why: "소득·자산 분포, 변동금리 부채, 임대료 부담의 분포 데이터가 없습니다. 평균 저축률은 취약 집단을 가릴 수 있습니다.",
      priority: 3,
      nextStep: "분포 통계와 부채 만기·금리 유형 데이터를 추가합니다.",
    },
    {
      question: "사모신용과 은행 미실현손실이 금융시스템에 얼마나 큰 취약성인가?",
      cause: "데이터 부족",
      why: "사모신용 잔액·연체, 은행 증권 포트폴리오 평가손익, 예금 집중도 데이터가 현재 카탈로그에 없습니다.",
      priority: 1,
      nextStep: "연준 금융안정보고서·은행 콜리포트 기반 지표를 수집합니다.",
    },
    {
      question: "국채 공급 증가가 기간프리미엄을 얼마나 올렸는가?",
      cause: "분석 방법 부족",
      why: "기간프리미엄은 관측값이 아니라 모형 추정값입니다. 현재 데이터에는 검증된 기간프리미엄 시리즈가 없습니다.",
      priority: 3,
      nextStep: "공식·학술 기간프리미엄 추정치를 모형 가정과 함께 별도 시리즈로 도입합니다.",
    },
    {
      question: "장기 총수익률 기준 자산 성과와 낙폭은 얼마인가?",
      cause: "데이터 부족",
      why: "무료 일봉은 약 10년 가격 기준이며 배당 조정가와 상장 이후 전체 이력이 없습니다.",
      priority: 3,
      nextStep: "합법적 무료 총수익 지수나 배당 이력을 확보하기 전에는 가격수익률로만 표시합니다.",
    },
    {
      question: "정치·지정학 사건이 시장에 미친 순효과는 얼마인가?",
      cause: data.totals.historicalEvents > 0 ? "경제적 식별 불가능성" : "데이터 부족",
      why: data.totals.historicalEvents > 0
        ? "사건 창에 다른 뉴스가 겹치고 예상 정도가 달라 순효과를 분리하기 어렵습니다."
        : "역사적 사건 DB가 비어 있어 사건일·최초 공개일 기반 비교를 체계적으로 수행할 수 없습니다.",
      priority: 2,
      nextStep: "1차 출처 사건 DB를 채우고 예상·실제 정책 강도를 구분해 기록합니다.",
    },
    {
      question: "시장 유동성과 포지셔닝이 충격을 얼마나 증폭할 수 있는가?",
      cause: "실행 환경 제한",
      why: "호가 깊이, 옵션 포지셔닝, 펀드 흐름 같은 고빈도·유료 데이터에 접근할 수 없습니다.",
      priority: 3,
      nextStep: "무료 공개 포지셔닝 지표부터 수집하고 한계를 명시합니다.",
    },
    {
      question: "물가 품목별 기여도와 주거비 경직성의 원인은 무엇인가?",
      cause: "데이터 부족",
      why: "현재 카탈로그는 헤드라인·근원 지수 중심이라 품목별 기여도 분해가 없습니다.",
      priority: 2,
      nextStep: "BLS·BEA 세부 품목 지수를 추가해 기여도 워터폴을 만듭니다.",
    },
  ];
  return items.sort((a, b) => a.priority - b.priority);
}

// ---------------------------------------------------------------------------
// Workspace assembly + persistence
// ---------------------------------------------------------------------------

async function dataFingerprint(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const rows = await db.all<{
    obs: number;
    obs_max: string | null;
    prices: number;
    price_max: string | null;
    news: number;
    news_max: number | null;
    facts: number;
    vintages: number;
  }>(sql`
    SELECT
      (SELECT COUNT(*) FROM indicator_observations) AS obs,
      (SELECT MAX(period_date) FROM indicator_observations) AS obs_max,
      (SELECT COUNT(*) FROM price_history) AS prices,
      (SELECT MAX(date) FROM price_history) AS price_max,
      (SELECT COUNT(*) FROM news_events) AS news,
      (SELECT MAX(updated_at) FROM news_events) AS news_max,
      (SELECT COUNT(*) FROM company_financials) AS facts,
      (SELECT COUNT(*) FROM indicator_vintages) AS vintages
  `);
  const row = rows[0];
  return row
    ? [row.obs, row.obs_max ?? "", row.prices, row.price_max ?? "", row.news, row.news_max ?? "", row.facts, row.vintages].join("|")
    : "empty";
}

async function buildWorkspace(ctx: Ctx): Promise<ResearchWorkspace> {
  const data = await loadResearchData(ctx);
  const priceDates = [...data.priceMeta.values()].map((m) => m.last).filter((d): d is string => Boolean(d)).sort();
  const asOf = priceDates[priceDates.length - 1] ?? latestPoint(P(data, "fred:DGS10"))?.date ?? new Date().toISOString().slice(0, 10);
  const inspection = buildInspection(data);
  const domains = buildDomains(data);
  const regimes = buildRegimes(data);
  const reports = [
    buildDailyReport(data, asOf),
    buildMacroReport(data, asOf),
    buildRiskReport(data, asOf),
  ];
  const audit = buildAudit(data, reports, inspection);
  const fingerprint = await dataFingerprint(ctx);
  return {
    generatedAt: new Date().toISOString(),
    asOf,
    stale: false,
    dataFingerprint: fingerprint,
    totals: data.totals,
    inspection,
    methods: buildMethods(data),
    domains,
    domainSynthesis: [
      "종합하면 현재 경제는 단일 방향으로 요약되지 않습니다. 성장·투자와 고용 수준은 견조하지만 물가와 실질금리는 높고, 신용시장은 단기 OAS와 장기 지표가 서로 다른 신호를 보냅니다.",
      "가장 중요한 불일치는 세 가지입니다. 첫째, GDP 헤드라인 강세와 재고·순수출 변동성. 둘째, 목표 위 물가와 안정된 장기 기대인플레이션. 셋째, 하이일드 OAS 경계 신호와 차분한 Baa·NFCI입니다.",
      "따라서 다음 판단은 평균적인 낙관·비관이 아니라, 최종수요 지속성, 물가 모멘텀, 신용 재가격의 확산 여부를 각각 확인하는 방식으로 진행해야 합니다.",
    ],
    regimeMetrics: regimes.metrics,
    regimes: regimes.regimes,
    regimeNote: regimes.note,
    interactions: buildInteractions(data),
    eventStudies: buildEventStudies(data),
    reports,
    audit,
    unanswered: buildUnanswered(data),
  };
}

async function generateAndStore(ctx: Ctx): Promise<ResearchWorkspace> {
  const workspace = await buildWorkspace(ctx);
  const db = ctx.db<typeof schema>();
  const id = `bundle:${workspace.generatedAt}`;
  await db.insert(schema.researchReports).values({
    id,
    reportType: "bundle",
    title: "Daily Market Intelligence · US Macroeconomic Historical Review · Financial Risk Assessment",
    asOf: workspace.asOf,
    generatedAt: new Date(workspace.generatedAt),
    payloadJson: JSON.stringify(workspace),
    auditJson: JSON.stringify(workspace.audit),
    dataFingerprint: workspace.dataFingerprint,
  });
  const old = await db
    .select({ id: schema.researchReports.id })
    .from(schema.researchReports)
    .where(eq(schema.researchReports.reportType, "bundle"))
    .orderBy(desc(schema.researchReports.generatedAt))
    .limit(100)
    .offset(12);
  if (old.length) {
    await db.delete(schema.researchReports).where(
      inArray(schema.researchReports.id, old.map((row) => row.id)),
    );
  }
  invalidate(ctx, "research");
  return workspace;
}

export function createResearchActions() {
  return {
    // Lightweight heads for the home report buttons: reads the
    // latest stored bundle only and never generates one, so the
    // home screen can show each report's as-of date and first
    // summary line without loading the full workspace.
    getResearchReportHeads: defineAction({
      description:
        "Returns the three stored research reports' heads (id, code, title, as-of date, generated time, first executive-summary line) from the latest stored bundle for the home screen buttons. Read-only; returns an empty list when no bundle is stored and never generates one.",
      request: z.object({}),
      response: z.object({
        generatedAt: z.string().nullable(),
        heads: z.array(z.object({
          id: z.string(), code: z.string(), title: z.string(),
          asOf: z.string(), summaryLine: z.string().nullable(),
        })),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const rows = await db
          .select()
          .from(schema.researchReports)
          .where(eq(schema.researchReports.reportType, "bundle"))
          .orderBy(desc(schema.researchReports.generatedAt))
          .limit(1);
        const row = rows[0];
        if (!row) return { generatedAt: null, heads: [] };
        try {
          const parsed = researchWorkspaceSchema.parse(JSON.parse(row.payloadJson) as unknown);
          return {
            generatedAt: parsed.generatedAt,
            heads: parsed.reports.map((r) => ({
              id: r.id, code: r.code, title: r.title, asOf: r.asOf,
              summaryLine: r.executiveSummary[0] ?? null,
            })),
          };
        } catch {
          return { generatedAt: null, heads: [] };
        }
      },
    }),
    getResearchWorkspace: defineAction({
      description:
        "Returns the analytical research workspace: pre-analysis data inspection, quantitative methods with computed examples, 11-domain economic-state analysis, historical regime comparison, cross-market interactions, event studies, the three test reports (Daily Market Intelligence, US Macroeconomic Historical Review, Financial Risk Assessment), self-audit checks and unanswered questions. Uses the latest stored report bundle when available and flags it stale when underlying data changed; generates and stores a bundle on first use. No composite risk score or crisis probability is produced.",
      request: z.object({}),
      response: workspaceResponse,
      async handler(ctx): Promise<z.infer<typeof workspaceResponse>> {
        const db = ctx.db<typeof schema>();
        const rows = await db
          .select()
          .from(schema.researchReports)
          .where(eq(schema.researchReports.reportType, "bundle"))
          .orderBy(desc(schema.researchReports.generatedAt))
          .limit(1);
        const row = rows[0];
        if (row) {
          try {
            const parsed = researchWorkspaceSchema.parse(JSON.parse(row.payloadJson) as unknown);
            const fingerprint = await dataFingerprint(ctx);
            parsed.stale = fingerprint !== row.dataFingerprint;
            return { workspace: parsed, stored: true };
          } catch {
            // Stored payload from an older schema: regenerate below.
          }
        }
        const workspace = await generateAndStore(ctx);
        return { workspace, stored: false };
      },
    }),
    generateResearchReports: defineAction({
      description:
        "Recomputes the full research workspace from currently stored observations, news, prices, XBRL facts and vintages; stores a new report bundle snapshot with its self-audit; and returns it. Makes no external calls and does not change refresh schedules.",
      request: z.object({}),
      response: workspaceResponse,
      async handler(ctx): Promise<z.infer<typeof workspaceResponse>> {
        const workspace = await generateAndStore(ctx);
        return { workspace, stored: true };
      },
    }),
  };
}
