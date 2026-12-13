// Actions for the Financial Intelligence Space: SEC EDGAR (original,
// preserved) plus indicator/policy/quote providers and the verified
// news pipeline. See providers.ts for the collector engine.
//
// The browser cannot call data.sec.gov directly in compliance with SEC's
// automated-access policy: SEC requires a declared User-Agent carrying a
// contact email, and browsers forbid setting that header (an undeclared
// request gets HTTP 403 — verified during the build). So every SEC call is
// relayed through these server actions, stored in ctx.db, and logged with
// its HTTP status and call time. The client only ever reads stored rows;
// a manual refresh re-calls the API and replaces a company's rows only on
// success, so a failed call keeps the last good data and says why.

import {
defineAction,
refreshEach,
refreshStatus,
refreshStatusSchema,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { desc, eq, inArray, sql } from "drizzle-orm";
import {
BEA_SERIES_LINES,
INSTRUMENTS,
BILL_STAGE_LABELS,
PROVIDER_META,
RELEASE_CALENDAR,
SERIES_CATALOG,
VINTAGE_SERIES,
billUrl,
deriveBillStage,
easternToUtcIso,
markProviderAttempt,
recordProviderOutcome,
runProvider,
saveCalendarEvents,
saveSeries,
seriesDomain,
seriesMeta,
seriesPk,
type CalendarEventInput,
type Observation,
type ProviderId,
type ProviderRunResult,
} from "./providers";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { appendCheckpoint, createHistoryActions, loadNormalizedFinancials, setBackfillJob } from "./history";
import { createResearchActions } from "./research";
import { createInstituteActions } from "./institute";
import { createIntelligenceActions } from "./intelligence";
import { createAgentActions } from "./agent";

// Ticker → CIK verified against SEC's company_tickers.json during the build
// (AAPL 320193, NVDA 1045810, MSFT 789019). Company names are NOT hardcoded:
// they come from each submissions payload and are stored on refresh.
const COMPANIES = [
  { ticker: "AAPL", cik: "0000320193" },
  { ticker: "NVDA", cik: "0001045810" },
  { ticker: "MSFT", cik: "0000789019" },
] as const;

type Company = (typeof COMPANIES)[number];

// Filings are collected by period (last 10 years), not by count: the old
// latest-120 cap covered only weeks for Form-4-heavy issuers.
const FILINGS_WINDOW_YEARS = 10;
const LOGS_SHOWN = 30;
const LOGS_KEPT = 200;
const REFRESH_KEY = "sec-filings";
const CONTACT_EMAIL_KEY = "sec_contact_email";
const DEFAULT_CONTACT_EMAIL = "contact@example.com";

// SEC allows at most 10 requests/second. Three companies never approach
// that, but requests are still spaced at least 200ms apart start-to-start
// so the client stays plainly inside the fair-access policy.
const MIN_REQUEST_GAP_MS = 200;
let requestGate: Promise<void> = Promise.resolve();
let lastRequestStart = 0;

function waitForTurn(): Promise<void> {
  const turn = requestGate.then(async () => {
    const wait = Math.max(0, lastRequestStart + MIN_REQUEST_GAP_MS - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestStart = Date.now();
  });
  requestGate = turn.catch(() => undefined);
  return turn;
}

interface FilingRow {
  ticker: string;
  cik: string;
  accessionNumber: string;
  form: string;
  filingDate: string;
  reportDate: string | null;
  acceptanceDatetime: string | null;
  primaryDocument: string | null;
  primaryDocDescription: string | null;
  items: string | null;
  documentUrl: string | null;
  indexUrl: string;
  fetchedAt: Date;
}

interface CompanyPayload {
  name: string | null;
  exchanges: string[];
  sicDescription: string | null;
  filings: FilingRow[];
}

const filingSchema = z.object({
  ticker: z.string(),
  accessionNumber: z.string(),
  form: z.string(),
  filingDate: z.string(),
  reportDate: z.string().nullable(),
  acceptanceDatetime: z.string().nullable(),
  primaryDocDescription: z.string().nullable(),
  items: z.string().nullable(),
  documentUrl: z.string().nullable(),
  indexUrl: z.string(),
});

const logSchema = z.object({
  id: z.number(),
  ticker: z.string(),
  endpoint: z.string(),
  httpStatus: z.number().nullable(),
  ok: z.boolean(),
  filingCount: z.number().nullable(),
  durationMs: z.number(),
  error: z.string().nullable(),
  calledAt: z.string(),
});

const stateResponse = z.object({
  companies: z.array(
    z.object({
      ticker: z.string(),
      cik: z.string(),
      name: z.string().nullable(),
      exchanges: z.array(z.string()),
      sicDescription: z.string().nullable(),
      storedCount: z.number(),
      latestFilingDate: z.string().nullable(),
      lastFetchedAt: z.string().nullable(),
      lastCall: z
        .object({
          httpStatus: z.number().nullable(),
          ok: z.boolean(),
          calledAt: z.string(),
          error: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
  filings: z.array(filingSchema),
  logs: z.array(logSchema),
  totalStored: z.number(),
  contactEmail: z.string(),
  status: refreshStatusSchema,
});

const refreshResponse = z.object({
  ok: z.boolean(),
  status: refreshStatusSchema,
});


// --- Financial Intelligence service: read models & news pipeline ---

const NEWS_CATEGORIES = ["markets", "macro", "monetary", "politics", "world", "companies", "risk"] as const;
const VERIFICATION_LEVELS = [
  "PRIMARY_VERIFIED",
  "INDEPENDENTLY_CORROBORATED",
  "SINGLE_SOURCE",
  "CONFLICT",
  "UNVERIFIED",
] as const;

const indicatorSummarySchema = z.object({
  id: z.string(),
  provider: z.string(),
  seriesId: z.string(),
  titleKo: z.string(),
  unit: z.string(),
  frequency: z.string(),
  seasonal: z.string(),
  category: z.string(),
  sourceUrl: z.string(),
  latestValue: z.number().nullable(),
  latestPeriod: z.string().nullable(),
  prevValue: z.number().nullable(),
  changeAbs: z.number().nullable(),
  changePct: z.number().nullable(),
  yoyPct: z.number().nullable(),
  spark: z.array(z.object({ date: z.string(), value: z.number() })),
  updatedAt: z.string().nullable(),
});

type IndicatorSummary = z.infer<typeof indicatorSummarySchema>;

async function loadIndicatorSummaries(ctx: Ctx): Promise<IndicatorSummary[]> {
  const db = ctx.db<typeof schema>();
  const seriesRows = await db.select().from(schema.indicatorSeries);
  // Only the most recent 450 observations per series are needed for
  // latest/change/YoY/sparkline; full history stays in the table for
  // historical analysis instead of being loaded on every dashboard read.
  const obsRows = await db.all<{
    series_pk: string;
    period_date: string;
    period_label: string;
    value: number;
  }>(sql`
    SELECT series_pk, period_date, period_label, value FROM (
      SELECT series_pk, period_date, period_label, value,
             ROW_NUMBER() OVER (PARTITION BY series_pk ORDER BY period_date DESC) AS rn
      FROM indicator_observations
    ) WHERE rn <= 450 ORDER BY period_date DESC
  `);
  const bySeries = new Map<string, { periodDate: string; periodLabel: string; value: number }[]>();
  for (const row of obsRows) {
    const list = bySeries.get(row.series_pk) ?? [];
    list.push({ periodDate: row.period_date, periodLabel: row.period_label, value: row.value });
    bySeries.set(row.series_pk, list);
  }
  const summaries: IndicatorSummary[] = [];
  for (const def of SERIES_CATALOG) {
    const pk = seriesPk(def);
    const stored = seriesRows.find((r) => r.id === pk);
    const obs = bySeries.get(pk) ?? []; // newest first
    const latest = obs[0] ?? null;
    const prev = obs[1] ?? null;
    const yoySteps =
      def.frequency === "monthly" ? 12 : def.frequency === "weekly" ? 52 : def.frequency === "quarterly" ? 4 : null;
    const yoyBase = yoySteps !== null ? (obs[yoySteps] ?? null) : null;
    summaries.push({
      id: pk,
      provider: def.provider,
      seriesId: def.seriesId,
      titleKo: def.titleKo,
      unit: def.unit,
      frequency: def.frequency,
      seasonal: def.seasonal,
      category: def.category,
      sourceUrl: def.sourceUrl,
      latestValue: latest?.value ?? null,
      latestPeriod: latest?.periodLabel ?? null,
      prevValue: prev?.value ?? null,
      changeAbs: latest && prev ? latest.value - prev.value : null,
      changePct:
        latest && prev && prev.value !== 0 ? ((latest.value - prev.value) / Math.abs(prev.value)) * 100 : null,
      yoyPct:
        latest && yoyBase && yoyBase.value !== 0
          ? ((latest.value - yoyBase.value) / Math.abs(yoyBase.value)) * 100
          : null,
      spark: obs
        .slice(0, 90)
        .reverse()
        .map((o) => ({ date: o.periodDate, value: o.value })),
      updatedAt: stored?.updatedAt?.toISOString() ?? null,
    });
  }
  return summaries;
}

const quoteSchema = z.object({
  symbol: z.string(),
  labelKo: z.string(),
  groupName: z.string(),
  name: z.string().nullable(),
  price: z.number().nullable(),
  change: z.number().nullable(),
  changePercent: z.number().nullable(),
  currency: z.string().nullable(),
  marketStatus: z.string().nullable(),
  asOf: z.string().nullable(),
  history: z.array(z.object({ date: z.string(), close: z.number() })),
  fetchedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  source: z.string().nullable(),
  dayOpen: z.number().nullable(),
  dayHigh: z.number().nullable(),
  dayLow: z.number().nullable(),
  prevClose: z.number().nullable(),
});

function parseHistory(json: string | null): { date: string; close: number }[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is { date: string; close: number } =>
        isRecord(p) && typeof p.date === "string" && typeof p.close === "number",
    );
  } catch {
    return [];
  }
}

async function loadQuotes(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.quotes);
  // Nasdaq daily bars (price_history) backfill symbols whose quote
  // history channel is empty — notably DIA. Price return only; the
  // dividend-adjusted series is not provided and never synthesized.
  const priceRows = await db
    .select()
    .from(schema.priceHistory)
    .orderBy(schema.priceHistory.date);
  const barsBySymbol = new Map<string, { date: string; close: number }[]>();
  for (const bar of priceRows) {
    const list = barsBySymbol.get(bar.symbol) ?? [];
    list.push({ date: bar.date, close: bar.close });
    barsBySymbol.set(bar.symbol, list);
  }
  return rows.map((row) => ({
    symbol: row.symbol,
    labelKo: row.labelKo,
    groupName: row.groupName,
    name: row.name,
    price: row.price,
    change: row.change,
    changePercent: row.changePercent,
    currency: row.currency,
    marketStatus: row.marketStatus,
    asOf: row.asOf,
    history: (() => {
      const stored = parseHistory(row.historyJson);
      const bars = barsBySymbol.get(row.symbol) ?? [];
      return (stored.length >= 30 ? stored : bars).slice(-120);
    })(),
    fetchedAt: row.fetchedAt?.toISOString() ?? null,
    lastError: row.lastError,
    source: row.source,
    dayOpen: row.dayOpen,
    dayHigh: row.dayHigh,
    dayLow: row.dayLow,
    prevClose: row.prevClose,
  }));
}

const policyEventSchema = z.object({
  id: z.number(),
  provider: z.string(),
  kind: z.string(),
  title: z.string(),
  summary: z.string().nullable(),
  agency: z.string().nullable(),
  publishedAt: z.string().nullable(),
  effectiveDate: z.string().nullable(),
  commentCloseDate: z.string().nullable(),
  url: z.string(),
});

function toPolicyEvent(row: typeof schema.policyEvents.$inferSelect) {
  return {
    id: row.id,
    provider: row.provider,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    agency: row.agency,
    publishedAt: row.publishedAt,
    effectiveDate: row.effectiveDate,
    commentCloseDate: row.commentCloseDate,
    url: row.url,
  };
}

const newsListItemSchema = z.object({
  id: z.number(),
  eventKey: z.string(),
  category: z.string(),
  titleKo: z.string(),
  summaryKo: z.string(),
  whatChanged: z.string().nullable(),
  relatedSeries: z.array(z.string()),
  eventTime: z.string().nullable(),
  importance: z.number(),
  verificationLevel: z.string(),
  sourceCount: z.number(),
  read: z.boolean(),
  bookmarked: z.boolean(),
  firstSeenAt: z.string(),
  updatedAt: z.string(),
});

async function loadNewsItems(
  ctx: Ctx,
  rows: (typeof schema.newsEvents.$inferSelect)[],
): Promise<z.infer<typeof newsListItemSchema>[]> {
  if (rows.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const ids = rows.map((r) => r.id);
  const [sources, states] = await Promise.all([
    db
      .select({ eventId: schema.newsSources.eventId })
      .from(schema.newsSources)
      .where(inArray(schema.newsSources.eventId, ids)),
    db.select().from(schema.userState).where(inArray(schema.userState.eventId, ids)),
  ]);
  const sourceCounts = new Map<number, number>();
  for (const s of sources) sourceCounts.set(s.eventId, (sourceCounts.get(s.eventId) ?? 0) + 1);
  const stateById = new Map(states.map((s) => [s.eventId, s]));
  return rows.map((row) => ({
    id: row.id,
    eventKey: row.eventKey,
    category: row.category,
    titleKo: row.titleKo,
    summaryKo: row.summaryKo,
    whatChanged: row.whatChanged,
    relatedSeries: (() => {
      try {
        const parsed: unknown = JSON.parse(row.relatedSeries ?? "[]");
        return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
      } catch {
        return [];
      }
    })(),
    eventTime: row.eventTime,
    importance: row.importance,
    verificationLevel: row.verificationLevel,
    sourceCount: sourceCounts.get(row.id) ?? 0,
    read: stateById.get(row.id)?.read ?? false,
    bookmarked: stateById.get(row.id)?.bookmarked ?? false,
    firstSeenAt: row.firstSeenAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

const providerStatusSchema = z.object({
  provider: z.string(),
  labelKo: z.string(),
  descriptionKo: z.string(),
  docsUrl: z.string(),
  needsKey: z.boolean(),
  keyConfigured: z.boolean(),
  connector: z.string().nullable(),
  lastAttemptAt: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  lastHttpStatus: z.number().nullable(),
  lastError: z.string().nullable(),
  itemCount: z.number().nullable(),
});

async function loadProviderStatuses(ctx: Ctx): Promise<z.infer<typeof providerStatusSchema>[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.providerStatus);
  const byProvider = new Map(rows.map((r) => [r.provider, r]));
  const result: z.infer<typeof providerStatusSchema>[] = [];
  for (const provider of Object.keys(PROVIDER_META) as ProviderId[]) {
    const meta = PROVIDER_META[provider];
    const row = byProvider.get(provider);
    result.push({
      provider,
      labelKo: meta.labelKo,
      descriptionKo: meta.descriptionKo,
      docsUrl: meta.docsUrl,
      needsKey: meta.needsKey,
      keyConfigured: meta.connector !== undefined,
      connector: meta.connector ?? null,
      lastAttemptAt: row?.lastAttemptAt?.toISOString() ?? null,
      lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
      lastHttpStatus: row?.lastHttpStatus ?? null,
      lastError: row?.lastError ?? null,
      itemCount: row?.itemCount ?? null,
    });
  }
  return result;
}


// --- Analysis helpers: every figure is computed from stored observations
// with its formula preserved; nothing is estimated or interpolated. ---

interface ObsPoint {
  date: string;
  label: string;
  value: number;
}

async function loadObservationMap(ctx: Ctx): Promise<Map<string, ObsPoint[]>> {
  const rows = await ctx.db<typeof schema>().all<{
    series_pk: string;
    period_date: string;
    period_label: string;
    value: number;
  }>(sql`
    SELECT series_pk, period_date, period_label, value FROM (
      SELECT series_pk, period_date, period_label, value,
             ROW_NUMBER() OVER (PARTITION BY series_pk ORDER BY period_date DESC) AS rn
      FROM indicator_observations
    ) WHERE rn <= 20000 ORDER BY period_date ASC
  `);
  const map = new Map<string, ObsPoint[]>();
  for (const row of rows) {
    const list = map.get(row.series_pk) ?? [];
    list.push({ date: row.period_date, label: row.period_label, value: row.value });
    map.set(row.series_pk, list);
  }
  return map;
}

const latestOf = (points: ObsPoint[] | undefined): ObsPoint | null =>
  points && points.length > 0 ? (points[points.length - 1] ?? null) : null;
const backOf = (points: ObsPoint[] | undefined, steps: number): ObsPoint | null =>
  points && points.length > steps ? (points[points.length - 1 - steps] ?? null) : null;
const pct = (now: number | null, base: number | null): number | null =>
  now !== null && base !== null && base !== 0 ? ((now - base) / Math.abs(base)) * 100 : null;
// Monthly index/level -> 3-month change at an annual rate: ((x_t/x_{t-3})^4 - 1) * 100
const ann3m = (points: ObsPoint[] | undefined): number | null => {
  const now = latestOf(points);
  const base = backOf(points, 3);
  if (!now || !base || base.value <= 0) return null;
  return (Math.pow(now.value / base.value, 4) - 1) * 100;
};
const yoyOf = (points: ObsPoint[] | undefined, steps: number): number | null =>
  pct(latestOf(points)?.value ?? null, backOf(points, steps)?.value ?? null);
function nearestBefore(points: ObsPoint[] | undefined, targetDate: string): ObsPoint | null {
  if (!points) return null;
  let found: ObsPoint | null = null;
  for (const point of points) {
    if (point.date <= targetDate) found = point;
    else break;
  }
  return found;
}
function shiftDate(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}
function percentileOf(points: ObsPoint[] | undefined): number | null {
  const latest = latestOf(points);
  if (!points || !latest || points.length < 20) return null;
  const below = points.filter((point) => point.value <= latest.value).length;
  return (below / points.length) * 100;
}
function percentileMeta(points: ObsPoint[] | undefined) {
  if (!points || points.length === 0) {
    return { sampleCount: 0, startDate: null, endDate: null };
  }
  return {
    sampleCount: points.length,
    startDate: points[0]?.date ?? null,
    endDate: points[points.length - 1]?.date ?? null,
  };
}

const providerRunSchema = z.object({
  provider: z.string(),
  ok: z.boolean(),
  skipped: z.boolean(),
  httpStatus: z.number().nullable(),
  itemCount: z.number().nullable(),
  error: z.string().nullable(),
  message: z.string().nullable(),
});

async function readSettingValue(ctx: Ctx, key: string): Promise<string | null> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

async function writeSettingValue(ctx: Ctx, key: string, value: string): Promise<void> {
  await ctx
    .db<typeof schema>()
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}


// FRED / BEA collection runs as an agent task through the user's Secure
// Vault connectors (custom.fred / custom.bea): the task runs the connector
// helper, which attaches a surrogate credential only on requests to the
// official API host, then writes the result file back through
// ingestConnectorData. The API keys never enter this Space's code,
// database, logs, or client; rotation/disconnect happen in Muse's
// connector settings.
type ConnectorJob = "fred" | "bea" | "congress" | "fred-vintages" | "fred-releases" | "finnhub";

function buildConnectorTaskMessage(job: ConnectorJob, watchTickers: string[] = [], quotesOnly = false): string {
  const guard =
    "API 키를 직접 읽거나 출력하거나 다른 주소로 보내지 마라. 헬퍼 실행 자체가 실패해 파일이 없으면 실패 사유를 그대로 보고하고 종료해라. 임의의 값으로 대체하지 마라.";
  if (job === "fred") {
    const seriesIds = SERIES_CATALOG.filter((d) => d.provider === "fred")
      .map((d) => d.seriesId)
      .join(",");
    const start = new Date(Date.now() - 6 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    return [
      "Financial Intelligence Space의 FRED 데이터 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_observations.py --series ${seriesIds} --start ${start} --out /tmp/fred_observations.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.fred 커넥터를 사용해 api.stlouisfed.org에만 인증 요청을 보낸다.",
      '2. 명령이 끝나면(일부 시리즈가 실패해도) ingestConnectorData 액션을 provider="fred", payloadBase64={"$file": "/tmp/fred_observations.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "bea") {
    const year = new Date().getUTCFullYear();
    const years = [year - 6, year - 5, year - 4, year - 3, year - 2, year - 1, year].join(",");
    return [
      "Financial Intelligence Space의 BEA 데이터 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.bea/bin/bea_nipa.py --years ${years} --out /tmp/bea_nipa.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.bea 커넥터를 사용해 apps.bea.gov에만 인증 요청을 보낸다.",
      '2. 명령이 끝나면(일부 표가 실패해도) ingestConnectorData 액션을 provider="bea", payloadBase64={"$file": "/tmp/bea_nipa.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "finnhub") {
    const symbols = [...new Set([...INSTRUMENTS.map((i) => i.key), ...watchTickers])].join(",");
    const earningsSymbols = quotesOnly ? "" : [...new Set(["AAPL", "NVDA", "MSFT", ...watchTickers])].join(",");
    return [
      "Financial Intelligence Space의 Finnhub 시세·실적 캘린더 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.finnhub/bin/finnhub_market.py --symbols ${symbols} --earnings-symbols ${earningsSymbols} --out /tmp/finnhub_market.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.finnhub 커넥터를 사용해 finnhub.io에만 인증 요청을 보낸다. 주요 ETF 대리지표·업종 ETF·개별 종목 시세와 실적 캘린더를 수집한다.",
      '2. 명령이 끝나면(일부 종목이 실패해도) ingestFinnhubData 액션을 payloadBase64={"$file": "/tmp/finnhub_market.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "congress") {
    return [
      "Financial Intelligence Space의 Congress.gov 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      "1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.congress-gov/bin/congress_bills.py --limit 30 --out /tmp/congress_bills.json",
      "   이 헬퍼는 Muse Secure Vault의 custom.congress-gov 커넥터를 사용해 api.congress.gov에만 인증 요청을 보낸다 (User-Agent + X-Api-Key 헤더). 최근 법안 30건의 상세·입법 활동·위원회와 위원회 청문회 일정을 수집한다.",
      '2. 명령이 끝나면 ingestCongressData 액션을 payloadBase64={"$file": "/tmp/congress_bills.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  if (job === "fred-vintages") {
    const start = new Date(Date.now() - 6 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    return [
      "Financial Intelligence Space의 ALFRED 빈티지(수정치 이력) 수집 작업이다. 아래 절차를 정확히 실행해라.",
      "",
      `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_vintages.py --mode vintages --series ${VINTAGE_SERIES.join(",")} --start ${start} --out /tmp/fred_vintages.json`,
      "   이 헬퍼는 Muse Secure Vault의 custom.fred 커넥터를 사용해 api.stlouisfed.org에만 인증 요청을 보낸다.",
      '2. 명령이 끝나면 ingestVintages 액션을 payloadBase64={"$file": "/tmp/fred_vintages.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
      `3. ${guard}`,
    ].join("\n");
  }
  return [
    "Financial Intelligence Space의 FRED 발표일정 수집 작업이다. 아래 절차를 정확히 실행해라.",
    "",
    `1. 다음 명령을 실행해라: python3 ~/workspace/custom-connectors/custom.fred/bin/fred_vintages.py --mode releases --releases ${RELEASE_CALENDAR.map((r) => r.releaseId).join(",")} --out /tmp/fred_releases.json`,
    "   이 헬퍼는 Muse Secure Vault의 custom.fred 커넥터를 사용해 api.stlouisfed.org에만 인증 요청을 보낸다.",
    '2. 명령이 끝나면 ingestReleaseCalendar 액션을 payloadBase64={"$file": "/tmp/fred_releases.json"} 로 호출해라. 파일 내용을 직접 옮겨 적지 마라.',
    `3. ${guard}`,
  ].join("\n");
}

const CONNECTOR_JOB_META: Record<ConnectorJob, { provider: ProviderId; action: string; label: string }> = {
  fred: { provider: "fred", action: "ingestConnectorData", label: "FRED (custom.fred 커넥터)" },
  bea: { provider: "bea", action: "ingestConnectorData", label: "BEA (custom.bea 커넥터)" },
  congress: { provider: "congress", action: "ingestCongressData", label: "Congress.gov (custom.congress-gov 커넥터)" },
  "fred-vintages": { provider: "fred", action: "ingestVintages", label: "ALFRED 빈티지 (custom.fred 커넥터)" },
  "fred-releases": { provider: "calendar", action: "ingestReleaseCalendar", label: "FRED 발표일정 (custom.fred 커넥터)" },
  finnhub: { provider: "finnhub", action: "ingestFinnhubData", label: "Finnhub 시세·실적 (custom.finnhub 커넥터)" },
};

async function startConnectorRefresh(
  ctx: Ctx,
  job: ConnectorJob,
  options: { quotesOnly?: boolean } = {},
): Promise<ProviderRunResult> {
  const meta = CONNECTOR_JOB_META[job];
  const minuteBucket = new Date().toISOString().slice(0, 16);
  const watch =
    job === "finnhub"
      ? (await ctx.db<typeof schema>().select().from(schema.watchlist)).map((w) => w.ticker)
      : [];
  const result = await ctx.agent.spawnTask(buildConnectorTaskMessage(job, watch, options.quotesOnly ?? false), {
    expectsAction: meta.action,
    dedupeKey: `connector-${job}-${minuteBucket}`,
  });
  if (!result.ok) {
    return {
      provider: meta.provider,
      ok: false,
      skipped: false,
      httpStatus: null,
      itemCount: null,
      error: `커넥터 수집 작업을 시작하지 못했습니다: ${result.error}`,
      message: null,
    };
  }
  await markProviderAttempt(ctx, meta.provider);
  return {
    provider: meta.provider,
    ok: true,
    skipped: false,
    httpStatus: null,
    itemCount: null,
    error: null,
    message: `${meta.label} 수집을 시작했습니다. 완료되면 실제 데이터가 자동으로 표시됩니다.`,
  };
}

// BLS blocks direct fetches from this environment (HTTP 403 verified) and
// earnings dates must be checked against company IR, so those two
// calendar sources are collected by an agent task that verifies each
// date on the official page before ingesting.
function buildScheduleTaskMessage(watchTickers: string[]): string {
  const today = new Date().toISOString().slice(0, 10);
  const tickers = [...new Set(["AAPL", "NVDA", "MSFT", ...watchTickers])].join(", ");
  return [
    "Financial Intelligence Space의 일정 수집 작업이다. 오늘은 " + today + " (UTC)이다. 아래 두 가지를 공식 원문으로 확인해 ingestCalendarEvents 액션으로 저장하라.",
    "",
    "## 1. BLS 발표 일정",
    "BLS 공식 일정 페이지(https://www.bls.gov/schedule/news_release/ 아래 cpi.htm, empsit.htm, ppi.htm, jolts.htm, eci.htm 등)를 직접 열어 향후 60일 안에 예정된 소비자물가지수(CPI), 고용상황(Employment Situation), 생산자물가지수(PPI), 구인·이직(JOLTS), 고용비용지수(ECI) 발표일과 동부시간 발표 시각(통상 08:30 ET)을 확인하라.",
    "각 일정을 source='bls', kind='indicator'로 저장하라. id는 'bls:<지표영문소문자>:<YYYY-MM-DD>' 형식, titleKo는 한국어 지표명 + ' 발표', referencePeriod는 측정 기간(예: '2026년 11월'), relatedSeries는 CPI='bls:CUSR0000SA0', 고용='bls:LNS14000000', PPI='bls:WPSFD49207' (JOLTS·ECI는 생략), sourceUrl은 확인한 BLS 페이지 URL, confirmed=true.",
    "",
    "## 2. 기업 실적 일정",
    `다음 기업의 다음 실적 발표 예정일을 각 기업 IR(투자자 관계) 공식 페이지에서 확인하라: ${tickers}.`,
    "IR 페이지에서 날짜가 확정 공지된 경우만 confirmed=true로 저장하라. 제3자 추정일뿐이면 confirmed=false로 표시하고 titleKo에 '(예정, 미확정)'을 붙여라. 날짜를 확인할 수 없는 기업은 넣지 마라.",
    "각 일정을 source='earnings', kind='earnings', id='earnings:<티커>:<YYYY-MM-DD>', titleKo='<티커> 실적 발표', eventTimeEt는 장전/장후가 공지된 경우 동부시간으로 환산해 넣고 아니면 생략, sourceUrl은 확인한 IR 페이지 URL로 저장하라.",
    "",
    "예상치(consensus)는 검증된 출처를 직접 확인한 경우에만 consensusValue와 consensusNote(출처명)를 함께 넣어라. 확인하지 못했으면 비워 둬라 — 추정값을 만들지 마라.",
    "확인한 일정이 하나도 없으면 ingestCalendarEvents를 호출하지 말고 그 사유를 보고하라.",
  ].join("\n");
}

async function startScheduleRefresh(ctx: Ctx): Promise<ProviderRunResult> {
  const watch = await ctx.db<typeof schema>().select().from(schema.watchlist);
  const hourBucket = new Date().toISOString().slice(0, 13);
  const result = await ctx.agent.spawnTask(
    buildScheduleTaskMessage(watch.map((w) => w.ticker)),
    { expectsAction: "ingestCalendarEvents", dedupeKey: `schedule-agent-${hourBucket}` },
  );
  if (!result.ok) {
    return {
      provider: "calendar", ok: false, skipped: false, httpStatus: null,
      itemCount: null, error: `일정 수집 작업을 시작하지 못했습니다: ${result.error}`, message: null,
    };
  }
  return {
    provider: "calendar", ok: true, skipped: false, httpStatus: null,
    itemCount: null, error: null,
    message: "BLS 일정과 기업 실적 일정(IR 확인) 수집을 시작했습니다.",
  };
}


// For each related series with ALFRED vintage history, what value was
// known at the article's event time vs the latest revised value. When
// no vintage covers that moment, say so instead of passing off the
// current value as the then-known one.
async function loadVintageChecks(ctx: Ctx, relatedIds: string[], eventIso: string) {
  const db = ctx.db<typeof schema>();
  const eventDate = eventIso.slice(0, 10);
  const checks: {
    seriesId: string; titleKo: string; unit: string; periodDate: string;
    valueAtEvent: number | null; valueAtEventNote: string; latestValue: number | null;
  }[] = [];
  for (const id of relatedIds) {
    const def = SERIES_CATALOG.find((d) => seriesPk(d) === id);
    if (!def) continue;
    const rows = await db
      .select()
      .from(schema.indicatorVintages)
      .where(eq(schema.indicatorVintages.seriesPk, id))
      .orderBy(schema.indicatorVintages.periodDate, schema.indicatorVintages.realtimeStart);
    if (rows.length === 0) continue;
    // Latest period that had any vintage known by the event date.
    const known = rows.filter((r) => r.realtimeStart <= eventDate);
    const latestOverall = rows[rows.length - 1];
    if (!latestOverall) continue;
    if (known.length === 0) {
      checks.push({
        seriesId: def.seriesId, titleKo: def.titleKo, unit: def.unit,
        periodDate: latestOverall.periodDate,
        valueAtEvent: null,
        valueAtEventNote: "기사 시점에 알려진 값을 빈티지 이력에서 확보하지 못했습니다. 현재 값을 당시 값으로 표시하지 않습니다.",
        latestValue: latestOverall.value,
      });
      continue;
    }
    const periodDate = known[known.length - 1]?.periodDate ?? latestOverall.periodDate;
    const periodRows = rows.filter((r) => r.periodDate === periodDate);
    const atEvent = [...periodRows].reverse().find((r) => r.realtimeStart <= eventDate);
    const latest = periodRows[periodRows.length - 1];
    checks.push({
      seriesId: def.seriesId, titleKo: def.titleKo, unit: def.unit,
      periodDate,
      valueAtEvent: atEvent?.value ?? null,
      valueAtEventNote: atEvent
        ? `${atEvent.realtimeStart} 발표 빈티지 기준 (기사 시점 ${eventDate})`
        : "기사 시점 당시 값 미확보",
      latestValue: latest?.value ?? null,
    });
  }
  return checks;
}


// --- Operations: scheduled refresh, safety guards, monitoring ---
// Five cron schedules drive ten logical jobs. Each scheduled action is
// a gate: it checks market calendar (Eastern, DST, holidays, early
// close), per-job pause/backoff state, duplicate-run guard, interval
// and daily caps before any API call or agent task starts. Routine
// skips only move lastCheckedAt; actual attempts land in
// operation_runs and are finished by the ingest actions, so Sources &
// Settings monitoring reflects real execution records. Manual refresh
// goes through the same run recording and provider logs, so call
// volume is managed across manual and automatic paths together.

type JobKey =
  | "quotes" | "news" | "fed-rss" | "politics" | "calendar"
  | "quality-audit" | "fred" | "releases" | "sec" | "weekly";

const JOB_DEFS: {
  key: JobKey; labelKo: string; cadenceKo: string; scheduleKo: string; callsKo: string;
}[] = [
  { key: "quotes", labelKo: "주식·ETF 시세 (Finnhub)", cadenceKo: "미국 정규장 중 5분, 마감 직후 최종 1회", scheduleKo: "fm-quotes-5m · 5분 간격 확인", callsKo: "실행당 약 26회 (종목 24 + 장 상태 + 실적 1), 분당 60회 한도 내" },
  { key: "news", labelKo: "주요 뉴스 수집·검증·편집", cadenceKo: "장중 1시간 · 장외 3시간 · 휴장일 4시간, 지표 발표·마감 시 별도", scheduleKo: "fm-news-hourly · 1시간 간격 확인", callsKo: "에이전트 작업 1회 (탐색·검증·편집·감사), 새 사실 없으면 기사 생성 안 함" },
  { key: "fed-rss", labelKo: "연준 RSS", cadenceKo: "30분", scheduleKo: "fm-ops-30m · 30분 간격 확인", callsKo: "실행당 3회 (RSS 2 + FOMC 일정 페이지)" },
  { key: "politics", labelKo: "정치·입법 (Congress.gov·Federal Register)", cadenceKo: "2시간", scheduleKo: "fm-ops-30m · 30분 간격 확인 후 2시간 게이트", callsKo: "실행당 약 133회 (Congress 약 130 + Federal Register 3)" },
  { key: "calendar", labelKo: "경제·실적 캘린더", cadenceKo: "하루 1회", scheduleKo: "fm-ops-30m · 하루 1회 게이트", callsKo: "공식 일정 페이지 4곳 + FRED 발표일정 10회 + 일정 확인 에이전트 1회" },
  { key: "quality-audit", labelKo: "데이터 품질 감사", cadenceKo: "하루 1회", scheduleKo: "fm-ops-30m · 하루 1회 게이트", callsKo: "외부 호출 없음 (저장 데이터 점검)" },
  { key: "fred", labelKo: "FRED 금융지표", cadenceKo: "하루 최대 2회 (동부 09:00·17:00 이후)", scheduleKo: "fm-releases-15m · 15분 간격 확인", callsKo: "실행당 30회 (시리즈별), 수동 실행도 일일 횟수에 포함" },
  { key: "releases", labelKo: "BEA·BLS 공식 발표 수집", cadenceKo: "공식 발표 일정 기반 (발표 5분 후)", scheduleKo: "fm-releases-15m · 15분 간격 확인", callsKo: "BLS 실행당 1회, BEA 실행당 4회 (발표일에만)" },
  { key: "sec", labelKo: "SEC 공시", cadenceKo: "평일 30분 (실제 연락 이메일 입력 전 비활성화)", scheduleKo: "fm-ops-30m · 30분 간격 확인 후 게이트", callsKo: "실행당 3회 (기업별), SEC 초당 10회 한도 내 간격 호출" },
  { key: "weekly", labelKo: "주간 종합 분석", cadenceKo: "일요일 한국 시간 오후 6시", scheduleKo: "fm-weekly-sun · 매주 일요일 18:00 KST", callsKo: "저장 데이터 스냅샷 + 서술 에이전트 작업 1회" },
];

const JOB_TIMEOUT_MS: Record<JobKey, number> = {
  quotes: 12 * 60_000, news: 55 * 60_000, "fed-rss": 15 * 60_000,
  politics: 25 * 60_000, calendar: 40 * 60_000, "quality-audit": 15 * 60_000,
  fred: 25 * 60_000, releases: 25 * 60_000, sec: 15 * 60_000, weekly: 55 * 60_000,
};

interface OpsResult {
  jobKey: string; ok: boolean; skipped: boolean; message: string; runId: number | null;
}
const opsResultSchema = z.object({
  jobKey: z.string(), ok: z.boolean(), skipped: z.boolean(),
  message: z.string(), runId: z.number().nullable(),
});
function opsSkip(jobKey: JobKey, message: string): OpsResult {
  return { jobKey, ok: true, skipped: true, message, runId: null };
}

// --- US market calendar (NYSE rules, Eastern) ---
function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(get("year")), month: Number(get("month")), day: Number(get("day")),
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
    weekday: weekdayMap[get("weekday")] ?? 0,
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
  };
}
function dateStrOf(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
function addDays(dateStr: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dateStrOf(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}
function weekdayOf(dateStr: string): number {
  const [y = 1970, m = 1, d = 1] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function nthWeekday(year: number, month: number, weekday: number, n: number): string {
  let date = dateStrOf(year, month, 1);
  while (weekdayOf(date) !== weekday) date = addDays(date, 1);
  return addDays(date, (n - 1) * 7);
}
function lastWeekday(year: number, month: number, weekday: number): string {
  let date = dateStrOf(year, month + 1, 1);
  date = addDays(date, -1);
  while (weekdayOf(date) !== weekday) date = addDays(date, -1);
  return date;
}
function observedHoliday(dateStr: string): string {
  const wd = weekdayOf(dateStr);
  if (wd === 6) return addDays(dateStr, -1);
  if (wd === 0) return addDays(dateStr, 1);
  return dateStr;
}
function goodFriday(year: number): string {
  // Computus for Easter Sunday, minus two days.
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return addDays(dateStrOf(year, month, day), -2);
}
function nyseHolidays(year: number): Set<string> {
  return new Set([
    observedHoliday(dateStrOf(year, 1, 1)),
    nthWeekday(year, 1, 1, 3), // MLK Day
    nthWeekday(year, 2, 1, 3), // Presidents Day
    goodFriday(year),
    lastWeekday(year, 5, 1), // Memorial Day
    observedHoliday(dateStrOf(year, 6, 19)), // Juneteenth
    observedHoliday(dateStrOf(year, 7, 4)),
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving
    observedHoliday(dateStrOf(year, 12, 25)),
    observedHoliday(dateStrOf(year + 1, 1, 1)), // may fall on Dec 31
  ]);
}
function isTradingDay(dateStr: string): boolean {
  const wd = weekdayOf(dateStr);
  if (wd === 0 || wd === 6) return false;
  const year = Number(dateStr.slice(0, 4));
  return !nyseHolidays(year).has(dateStr);
}
function earlyCloseMinutes(dateStr: string): number {
  if (!isTradingDay(dateStr)) return 16 * 60;
  const year = Number(dateStr.slice(0, 4));
  const dayAfterThanksgiving = addDays(nthWeekday(year, 11, 4, 4), 1);
  if (dateStr === dateStrOf(year, 7, 3) || dateStr === dayAfterThanksgiving || dateStr === dateStrOf(year, 12, 24)) {
    return 13 * 60;
  }
  return 16 * 60;
}
interface MarketState {
  etDate: string; etMinutes: number; weekday: number; tradingDay: boolean;
  open: boolean; closeMinutes: number; phase: string; labelKo: string;
}
function marketState(now = new Date()): MarketState {
  const et = zonedParts(now, "America/New_York");
  const tradingDay = isTradingDay(et.dateStr);
  const closeMinutes = earlyCloseMinutes(et.dateStr);
  const open = tradingDay && et.minutes >= 9 * 60 + 30 && et.minutes < closeMinutes;
  const phase = open ? "open"
    : et.weekday === 0 || et.weekday === 6 ? "weekend"
    : !tradingDay ? "holiday"
    : et.minutes < 9 * 60 + 30 ? "pre" : "post";
  const labelKo = open
    ? `정규장 중 (동부 ${String(Math.floor(et.minutes / 60)).padStart(2, "0")}:${String(et.minutes % 60).padStart(2, "0")}, 마감 ${closeMinutes === 13 * 60 ? "13:00 조기 폐장" : "16:00"})`
    : phase === "weekend" ? "주말 휴장"
    : phase === "holiday" ? "미국 공휴일 휴장"
    : phase === "pre" ? "개장 전" : "장 마감 후";
  return { etDate: et.dateStr, etMinutes: et.minutes, weekday: et.weekday, tradingDay, open, closeMinutes, phase, labelKo };
}
function nextTradingOpenIso(now = new Date()): string | null {
  const et = zonedParts(now, "America/New_York");
  let date = et.dateStr;
  if (!(isTradingDay(date) && et.minutes < 9 * 60 + 30)) date = addDays(date, 1);
  for (let i = 0; i < 10 && !isTradingDay(date); i += 1) date = addDays(date, 1);
  return easternToUtcIso(date, "09:30");
}
function nextSunday18KstIso(now = new Date()): string {
  const kst = zonedParts(now, "Asia/Seoul");
  let date = kst.dateStr;
  if (!(kst.weekday === 0 && kst.minutes < 18 * 60)) {
    do { date = addDays(date, 1); } while (weekdayOf(date) !== 0);
  }
  // 18:00 KST = 09:00 UTC same day.
  return `${date}T09:00:00.000Z`;
}

// --- Job state / run recording ---
async function ensureJobState(ctx: Ctx, key: JobKey) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.operationJobState)
    .where(eq(schema.operationJobState.jobKey, key)).limit(1);
  if (rows[0]) return rows[0];
  const now = new Date();
  const secReady = key === "sec"
    ? (await readContactEmail(ctx)) !== DEFAULT_CONTACT_EMAIL
    : true;
  await db.insert(schema.operationJobState).values({
    jobKey: key, enabled: secReady, autoPaused: false,
    consecutiveFailures: 0, pausedUntil: null, lastCheckedAt: null, updatedAt: now,
  }).onConflictDoNothing();
  const again = await db.select().from(schema.operationJobState)
    .where(eq(schema.operationJobState.jobKey, key)).limit(1);
  return again[0] ?? {
    jobKey: key, enabled: secReady, autoPaused: false, consecutiveFailures: 0,
    pausedUntil: null, lastCheckedAt: null, updatedAt: now,
  };
}
async function touchJobCheck(ctx: Ctx, key: JobKey): Promise<void> {
  await ensureJobState(ctx, key);
  await ctx.db<typeof schema>().update(schema.operationJobState)
    .set({ lastCheckedAt: new Date(), updatedAt: new Date() })
    .where(eq(schema.operationJobState.jobKey, key));
}
async function lastJobRun(ctx: Ctx, key: JobKey) {
  const rows = await ctx.db<typeof schema>().select().from(schema.operationRuns)
    .where(eq(schema.operationRuns.jobKey, key))
    .orderBy(desc(schema.operationRuns.id)).limit(1);
  return rows[0] ?? null;
}
async function startOperationRun(
  ctx: Ctx, key: JobKey, trigger: string,
  opts: { apiCalls?: number | null; agentTasks?: number; summary?: string } = {},
): Promise<number> {
  const db = ctx.db<typeof schema>();
  const inserted = await db.insert(schema.operationRuns).values({
    jobKey: key, trigger, status: "running", startedAt: new Date(),
    summary: opts.summary ?? null, apiCalls: opts.apiCalls ?? null,
    agentTasks: opts.agentTasks ?? 0,
  }).returning({ id: schema.operationRuns.id });
  // Keep run history bounded.
  const stale = await db.select({ id: schema.operationRuns.id }).from(schema.operationRuns)
    .orderBy(desc(schema.operationRuns.id)).offset(3000).catch(() => []);
  if (stale.length > 0) {
    await db.delete(schema.operationRuns)
      .where(inArray(schema.operationRuns.id, stale.map((r) => r.id))).catch(() => undefined);
  }
  return inserted[0]?.id ?? 0;
}
const BACKOFF_MS = [15, 30, 60, 120, 240].map((m) => m * 60_000);
async function finishOperationRun(
  ctx: Ctx, runId: number, key: JobKey, ok: boolean,
  opts: {
    summary?: string; inserted?: number | null; updated?: number | null;
    excluded?: number | null; error?: string | null; detail?: unknown;
  } = {},
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.update(schema.operationRuns).set({
    status: ok ? "succeeded" : "failed", finishedAt: new Date(),
    summary: opts.summary ?? null, inserted: opts.inserted ?? null,
    updated: opts.updated ?? null, excluded: opts.excluded ?? null,
    error: opts.error ? opts.error.slice(0, 400) : null,
    detailJson: opts.detail !== undefined ? JSON.stringify(opts.detail).slice(0, 8000) : null,
  }).where(eq(schema.operationRuns.id, runId));
  const state = await ensureJobState(ctx, key);
  if (ok) {
    await db.update(schema.operationJobState).set({
      consecutiveFailures: 0, autoPaused: false, pausedUntil: null, updatedAt: new Date(),
    }).where(eq(schema.operationJobState.jobKey, key));
  } else {
    const failures = state.consecutiveFailures + 1;
    const backoff = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)] ?? 240 * 60_000;
    await db.update(schema.operationJobState).set({
      consecutiveFailures: failures,
      autoPaused: failures >= 5,
      pausedUntil: new Date(Date.now() + backoff),
      updatedAt: new Date(),
    }).where(eq(schema.operationJobState.jobKey, key));
  }
}
// Ingest actions finish the running operation run for their job. When no
// run is open (bootstrap, older manual path), the ingest itself is
// recorded so call volume and outcomes stay complete.
async function finishLatestOperationRun(
  ctx: Ctx, keys: JobKey[], ok: boolean,
  opts: {
    summary?: string; inserted?: number | null; updated?: number | null;
    excluded?: number | null; error?: string | null; apiCalls?: number | null;
  } = {},
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.operationRuns)
    .where(inArray(schema.operationRuns.jobKey, keys))
    .orderBy(desc(schema.operationRuns.id)).limit(10);
  const running = rows.find(
    (r) => r.status === "running" && Date.now() - r.startedAt.getTime() < 3 * 3600_000,
  );
  if (running) {
    await finishOperationRun(ctx, running.id, running.jobKey as JobKey, ok, opts);
    return;
  }
  // Calendar collection finishes through two ingests (FRED release
  // dates + BLS/IR schedule). Merge the second into the just-finished
  // run instead of double-counting one collection as two runs.
  if (keys.includes("calendar")) {
    const recent = rows.find(
      (r) => r.jobKey === "calendar" && r.status === "succeeded"
        && r.finishedAt && Date.now() - r.finishedAt.getTime() < 3600_000,
    );
    if (recent && ok) {
      await db.update(schema.operationRuns).set({
        summary: `${recent.summary ?? "캘린더 수집"} · ${opts.summary ?? ""}`.slice(0, 400),
        updated: (recent.updated ?? 0) + (opts.updated ?? 0),
        finishedAt: new Date(),
      }).where(eq(schema.operationRuns.id, recent.id));
      return;
    }
  }
  const key = keys[0] ?? "quotes";
  const runId = await startOperationRun(ctx, key, "ingest", { apiCalls: opts.apiCalls ?? null });
  await finishOperationRun(ctx, runId, key, ok, opts);
}
// Gate: enabled / auto-paused / backoff / duplicate running run.
// Stale running runs (no ingest within the job timeout) are closed as
// failed so a lost agent task cannot block the job forever.
async function gateJob(
  ctx: Ctx, key: JobKey, opts: { force?: boolean } = {},
): Promise<{ ok: boolean; reason: string }> {
  await touchJobCheck(ctx, key);
  const state = await ensureJobState(ctx, key);
  if (!opts.force) {
    if (!state.enabled) return { ok: false, reason: "작업이 일시 중지 상태입니다." };
    if (state.autoPaused) return { ok: false, reason: "반복 실패로 자동 일시 중지됐습니다. 출처·설정에서 재개하세요." };
    if (state.pausedUntil && state.pausedUntil.getTime() > Date.now()) {
      return { ok: false, reason: `실패 백오프 중입니다 (${state.pausedUntil.toISOString()}까지).` };
    }
  }
  const last = await lastJobRun(ctx, key);
  if (last && last.status === "running") {
    if (Date.now() - last.startedAt.getTime() < JOB_TIMEOUT_MS[key]) {
      return { ok: false, reason: "같은 작업이 이미 실행 중이라 중복 실행을 건너뜁니다." };
    }
    await finishOperationRun(ctx, last.id, key, false, {
      summary: "완료 기록 없이 시간 초과",
      error: "수집 작업이 제한 시간 안에 결과를 저장하지 못했습니다. 기존 데이터는 유지됩니다.",
    });
  }
  return { ok: true, reason: "" };
}
async function minutesSinceLastRun(ctx: Ctx, key: JobKey): Promise<number | null> {
  const last = await lastJobRun(ctx, key);
  if (!last) return null;
  return (Date.now() - last.startedAt.getTime()) / 60_000;
}
async function ensurePilotStarted(ctx: Ctx): Promise<string> {
  const existing = await readSettingValue(ctx, "operations_pilot_started_at");
  if (existing) return existing;
  const now = new Date().toISOString();
  await writeSettingValue(ctx, "operations_pilot_started_at", now);
  return now;
}

// --- Job runners ---
async function startNewsSpawn(ctx: Ctx): Promise<{ ok: boolean; error?: string }> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select().from(schema.newsEvents)
    .orderBy(desc(schema.newsEvents.updatedAt)).limit(80);
  const summaries = await loadIndicatorSummaries(ctx);
  const snapshot = summaries.filter((i) => i.latestValue !== null)
    .map((i) => `- ${i.id} = ${i.latestValue} (${i.unit}, ${i.latestPeriod})`).join("\n");
  const minuteBucket = new Date().toISOString().slice(0, 16);
  const result = await ctx.agent.spawnTask(buildNewsTaskMessage(existing, snapshot), {
    expectsAction: "ingestNews", dedupeKey: `news-refresh-${minuteBucket}`,
  });
  if (!result.ok) return { ok: false, error: result.error };
  await writeSettingValue(ctx, "news_last_run_started_at", new Date().toISOString());
  return { ok: true };
}

async function runNewsJob(
  ctx: Ctx, trigger: string, opts: { force?: boolean; reason?: string } = {},
): Promise<OpsResult> {
  const gate = await gateJob(ctx, "news", { force: opts.force });
  if (!gate.ok) return opsSkip("news", gate.reason);
  const market = marketState();
  const intervalMin = market.open ? 55 : market.tradingDay ? 170 : 230;
  const since = await minutesSinceLastRun(ctx, "news");
  const bypass = opts.force || trigger === "release" || trigger === "close";
  if (!bypass && since !== null && since < intervalMin) {
    return opsSkip("news", `뉴스 수집 간격(${market.open ? "장중 1시간" : market.tradingDay ? "장외 3시간" : "휴장일 4시간"})이 지나지 않아 건너뜁니다.`);
  }
  if (!opts.force) {
    const dayAgo = new Date(Date.now() - 24 * 3600_000);
    const recent = await ctx.db<typeof schema>().select({ id: schema.operationRuns.id })
      .from(schema.operationRuns).where(eq(schema.operationRuns.jobKey, "news"));
    const runs24h = (await ctx.db<typeof schema>().select().from(schema.operationRuns)
      .where(eq(schema.operationRuns.jobKey, "news")))
      .filter((r) => r.startedAt >= dayAgo).length;
    void recent;
    if (runs24h >= 18) return opsSkip("news", "24시간 뉴스 수집 상한(18회)에 도달해 건너뜁니다.");
  }
  const runId = await startOperationRun(ctx, "news", trigger, {
    agentTasks: 1, summary: opts.reason ?? "뉴스 탐색·검증·편집 시작",
  });
  const spawn = await startNewsSpawn(ctx);
  if (!spawn.ok) {
    await finishOperationRun(ctx, runId, "news", false, {
      summary: "뉴스 수집 작업 시작 실패", error: spawn.error ?? "알 수 없는 오류",
    });
    return { jobKey: "news", ok: false, skipped: false, message: `뉴스 수집 작업을 시작하지 못했습니다: ${spawn.error ?? ""}`, runId };
  }
  return { jobKey: "news", ok: true, skipped: false, message: "뉴스 수집·검증 작업을 시작했습니다. 새 사실이 없으면 기사를 만들지 않습니다.", runId };
}

async function runQuotesJob(
  ctx: Ctx, trigger: string, opts: { force?: boolean } = {},
): Promise<OpsResult> {
  const gate = await gateJob(ctx, "quotes", { force: opts.force });
  if (!gate.ok) return opsSkip("quotes", gate.reason);
  const market = marketState();
  let finalClose = false;
  if (!opts.force && !market.open) {
    // One final collection shortly after the close, then daily history
    // and a close news collection.
    const inCloseWindow = market.tradingDay
      && market.etMinutes >= market.closeMinutes
      && market.etMinutes < market.closeMinutes + 25;
    if (!inCloseWindow) {
      return opsSkip("quotes", `${market.labelKo}이라 시세 수집을 건너뜁니다.`);
    }
    const last = await lastJobRun(ctx, "quotes");
    const closeIso = easternToUtcIso(market.etDate, market.closeMinutes === 13 * 60 ? "13:00" : "16:00");
    if (last && closeIso && last.startedAt.getTime() >= new Date(closeIso).getTime()) {
      return opsSkip("quotes", "마감 최종 시세를 이미 수집했습니다.");
    }
    finalClose = true;
  }
  const since = await minutesSinceLastRun(ctx, "quotes");
  if (!opts.force && since !== null && since < 4) {
    return opsSkip("quotes", "직전 시세 수집 후 4분이 지나지 않아 건너뜁니다.");
  }
  const watch = await ctx.db<typeof schema>().select().from(schema.watchlist);
  const full = opts.force || finalClose;
  const runId = await startOperationRun(ctx, "quotes", finalClose ? "close" : trigger, {
    apiCalls: 26 + watch.length + (full ? 3 : 0), agentTasks: 1,
    summary: finalClose ? "마감 최종 시세·실적 수집 시작" : "시세 수집 시작 (Finnhub 커넥터)",
  });
  const result = await startConnectorRefresh(ctx, "finnhub", { quotesOnly: !full });
  if (!result.ok) {
    await finishOperationRun(ctx, runId, "quotes", false, {
      summary: "Finnhub 수집 작업 시작 실패", error: result.error ?? "알 수 없는 오류",
    });
    return { jobKey: "quotes", ok: false, skipped: false, message: result.error ?? "시세 수집을 시작하지 못했습니다.", runId };
  }
  if (finalClose) {
    // Daily history after the close + close news collection. History
    // failure never blocks the Finnhub price path.
    await runProvider(ctx, "quotes", { force: true }).catch(() => undefined);
    await runProvider(ctx, "nasdaq", { force: true }).catch(() => undefined);
    await runNewsJob(ctx, "close", { reason: "증시 마감 별도 뉴스 수집" }).catch(() => undefined);
  }
  return {
    jobKey: "quotes", ok: true, skipped: false, runId,
    message: finalClose ? "마감 최종 시세 수집을 시작했습니다." : "시세 수집을 시작했습니다.",
  };
}

async function runFedRssJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "fed-rss", { force: opts.force });
  if (!gate.ok) return opsSkip("fed-rss", gate.reason);
  const since = await minutesSinceLastRun(ctx, "fed-rss");
  if (!opts.force && since !== null && since < 25) return opsSkip("fed-rss", "연준 RSS 30분 간격이 지나지 않았습니다.");
  const runId = await startOperationRun(ctx, "fed-rss", trigger, { apiCalls: 3, summary: "연준 RSS 수집" });
  const result = await runProvider(ctx, "fedrss", { force: true });
  await finishOperationRun(ctx, runId, "fed-rss", result.ok, {
    summary: result.ok ? `연준 발표 ${result.itemCount ?? 0}건 저장` : "연준 RSS 수집 실패",
    updated: result.itemCount, error: result.error,
  });
  return { jobKey: "fed-rss", ok: result.ok, skipped: false, message: result.ok ? "연준 RSS를 수집했습니다." : `연준 RSS 수집 실패: ${result.error ?? ""}`, runId };
}

async function runPoliticsJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "politics", { force: opts.force });
  if (!gate.ok) return opsSkip("politics", gate.reason);
  const since = await minutesSinceLastRun(ctx, "politics");
  if (!opts.force && since !== null && since < 110) return opsSkip("politics", "정치·입법 2시간 간격이 지나지 않았습니다.");
  const runId = await startOperationRun(ctx, "politics", trigger, {
    apiCalls: 133, agentTasks: 1, summary: "Federal Register 수집 + Congress.gov 수집 시작",
  });
  const fedreg = await runProvider(ctx, "fedreg", { force: true });
  const congress = await startConnectorRefresh(ctx, "congress");
  if (!congress.ok) {
    await finishOperationRun(ctx, runId, "politics", fedreg.ok, {
      summary: fedreg.ok ? `Federal Register ${fedreg.itemCount ?? 0}건 저장, Congress 시작 실패` : "정치·입법 수집 실패",
      updated: fedreg.itemCount, error: congress.error ?? fedreg.error,
    });
    return { jobKey: "politics", ok: fedreg.ok, skipped: false, message: congress.error ?? "Congress 수집을 시작하지 못했습니다.", runId };
  }
  return { jobKey: "politics", ok: true, skipped: false, message: "정치·입법 수집을 시작했습니다.", runId };
}

async function runCalendarJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "calendar", { force: opts.force });
  if (!gate.ok) return opsSkip("calendar", gate.reason);
  const since = await minutesSinceLastRun(ctx, "calendar");
  if (!opts.force && since !== null && since < 20 * 60) return opsSkip("calendar", "캘린더 하루 1회 수집이 이미 실행됐습니다.");
  const runId = await startOperationRun(ctx, "calendar", trigger, {
    apiCalls: 39, agentTasks: 2, summary: "공식 일정 수집 + FRED 발표일정·BLS/실적 일정 확인 시작",
  });
  const [calendar, treasury] = await Promise.all([
    runProvider(ctx, "calendar", { force: true }),
    runProvider(ctx, "treasury", { force: true }),
  ]);
  const releases = await startConnectorRefresh(ctx, "fred-releases");
  const schedule = await startScheduleRefresh(ctx);
  if (!releases.ok && !schedule.ok) {
    await finishOperationRun(ctx, runId, "calendar", calendar.ok, {
      summary: calendar.ok ? `공식 일정 ${calendar.itemCount ?? 0}건 저장` : "캘린더 수집 실패",
      updated: calendar.itemCount, error: calendar.error ?? releases.error,
      detail: { treasuryOk: treasury.ok },
    });
  }
  return {
    jobKey: "calendar", ok: calendar.ok, skipped: false, runId,
    message: calendar.ok ? "캘린더 수집을 시작했습니다." : `캘린더 수집 실패: ${calendar.error ?? ""}`,
  };
}

async function runFredJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "fred", { force: opts.force });
  if (!gate.ok) return opsSkip("fred", gate.reason);
  const market = marketState();
  const runs = await ctx.db<typeof schema>().select().from(schema.operationRuns)
    .where(eq(schema.operationRuns.jobKey, "fred"));
  const todayEt = market.etDate;
  const runsToday = runs.filter(
    (r) => zonedParts(r.startedAt, "America/New_York").dateStr === todayEt && r.status !== "blocked",
  ).length;
  if (!opts.force) {
    if (runsToday >= 2) return opsSkip("fred", "FRED 하루 최대 2회 수집을 이미 실행했습니다.");
    if (market.etMinutes < 9 * 60) return opsSkip("fred", "FRED 첫 수집 시간(동부 09:00) 전입니다.");
    if (runsToday >= 1 && market.etMinutes < 17 * 60) {
      return opsSkip("fred", "FRED 두 번째 수집은 동부 17:00 이후에 실행합니다.");
    }
  }
  const runId = await startOperationRun(ctx, "fred", trigger, {
    apiCalls: 30, agentTasks: 1, summary: `FRED 수집 시작 (오늘 ${runsToday + 1}회째)`,
  });
  const result = await startConnectorRefresh(ctx, "fred");
  if (!result.ok) {
    await finishOperationRun(ctx, runId, "fred", false, {
      summary: "FRED 수집 작업 시작 실패", error: result.error ?? "알 수 없는 오류",
    });
    return { jobKey: "fred", ok: false, skipped: false, message: result.error ?? "FRED 수집을 시작하지 못했습니다.", runId };
  }
  return { jobKey: "fred", ok: true, skipped: false, message: "FRED 수집을 시작했습니다.", runId };
}

async function runReleasesJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "releases", { force: opts.force });
  if (!gate.ok) return opsSkip("releases", gate.reason);
  const db = ctx.db<typeof schema>();
  const market = marketState();
  const now = Date.now();
  const events = (await db.select().from(schema.calendarEvents)).filter((e) => {
    if (e.kind !== "indicator" || !e.startsAtUtc) return false;
    if (e.source !== "bls" && e.source !== "bea") return false;
    const start = new Date(e.startsAtUtc).getTime();
    return start <= now - 5 * 60_000 && start >= now - 12 * 3600_000;
  });
  const statuses = await db.select().from(schema.providerStatus);
  const lastSuccess = (provider: string) =>
    statuses.find((s) => s.provider === provider)?.lastSuccessAt?.getTime() ?? 0;
  const due = new Set<string>();
  for (const event of events) {
    const start = new Date(event.startsAtUtc ?? "").getTime();
    if (lastSuccess(event.source) < start) due.add(event.source);
  }
  // Fallback: a weekday BLS check after 09:00 ET when no calendar event
  // covers today and BLS has not succeeded today (calendar gaps must
  // not silently skip a release). One API call.
  if (!due.has("bls") && market.tradingDay && market.etMinutes >= 9 * 60 && market.etMinutes < 11 * 60) {
    const blsToday = zonedParts(new Date(lastSuccess("bls") || 0), "America/New_York").dateStr === market.etDate;
    if (!blsToday) due.add("bls");
  }
  if (opts.force) { due.add("bls"); due.add("bea"); }
  if (due.size === 0) return opsSkip("releases", "발표 후 수집이 필요한 BEA·BLS 일정이 없습니다.");
  const runId = await startOperationRun(ctx, "releases", trigger, {
    apiCalls: (due.has("bls") ? 1 : 0) + (due.has("bea") ? 4 : 0),
    agentTasks: due.has("bea") ? 1 : 0,
    summary: `${[...due].map((d) => d.toUpperCase()).join("·")} 발표 데이터 수집 시작`,
  });
  let blsOk = true;
  let blsCount: number | null = null;
  let blsError: string | null = null;
  if (due.has("bls")) {
    const bls = await runProvider(ctx, "bls", { force: true });
    blsOk = bls.ok; blsCount = bls.itemCount; blsError = bls.error;
  }
  if (due.has("bea")) {
    const bea = await startConnectorRefresh(ctx, "bea");
    if (!bea.ok) {
      await finishOperationRun(ctx, runId, "releases", blsOk, {
        summary: "BEA 수집 작업 시작 실패", updated: blsCount,
        error: bea.error ?? blsError,
      });
      return { jobKey: "releases", ok: blsOk, skipped: false, message: bea.error ?? "BEA 수집을 시작하지 못했습니다.", runId };
    }
    return { jobKey: "releases", ok: true, skipped: false, message: "BEA·BLS 발표 데이터 수집을 시작했습니다.", runId };
  }
  await finishOperationRun(ctx, runId, "releases", blsOk, {
    summary: blsOk ? `BLS 관측값 ${blsCount ?? 0}건 저장` : "BLS 수집 실패",
    updated: blsCount, error: blsError,
  });
  return { jobKey: "releases", ok: blsOk, skipped: false, message: blsOk ? "BLS 발표 데이터를 수집했습니다." : `BLS 수집 실패: ${blsError ?? ""}`, runId };
}

async function runSecJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const email = await readContactEmail(ctx);
  if (email === DEFAULT_CONTACT_EMAIL) {
    await touchJobCheck(ctx, "sec");
    return opsSkip("sec", "실제 SEC 연락 이메일이 입력되지 않아 자동 갱신이 비활성화돼 있습니다.");
  }
  const gate = await gateJob(ctx, "sec", { force: opts.force });
  if (!gate.ok) return opsSkip("sec", gate.reason);
  const market = marketState();
  if (!opts.force && (market.weekday === 0 || market.weekday === 6)) {
    return opsSkip("sec", "주말이라 SEC 자동 수집을 건너뜁니다.");
  }
  const since = await minutesSinceLastRun(ctx, "sec");
  if (!opts.force && since !== null && since < 25) return opsSkip("sec", "SEC 평일 30분 간격이 지나지 않았습니다.");
  const runId = await startOperationRun(ctx, "sec", trigger, { apiCalls: 3, summary: "SEC 공시 수집" });
  const result = await refreshCompanies(ctx, [...COMPANIES], false);
  await finishOperationRun(ctx, runId, "sec", result.ok, {
    summary: result.ok ? "SEC 공시 수집 완료" : "SEC 공시 수집 일부 실패 (기존 공시 유지)",
    error: result.ok ? null : "기업별 실패 사유는 호출 기록 참조",
  });
  return { jobKey: "sec", ok: result.ok, skipped: false, message: result.ok ? "SEC 공시를 수집했습니다." : "SEC 수집 일부 실패, 기존 공시는 유지됩니다.", runId };
}

// --- Quality audit & evaluation (stored records only) ---
interface AuditCheck { label: string; ok: boolean | null; evidence: string }
async function computeQualityAudit(ctx: Ctx): Promise<{ checks: AuditCheck[]; metrics: Record<string, number | null> }> {
  const db = ctx.db<typeof schema>();
  const [news, sources, runs, logs, providers, states, calendar, quotes] = await Promise.all([
    db.select().from(schema.newsEvents),
    db.select({ eventId: schema.newsSources.eventId }).from(schema.newsSources),
    db.select().from(schema.operationRuns),
    db.select().from(schema.providerLogs),
    loadProviderStatuses(ctx),
    db.select().from(schema.userState),
    db.select().from(schema.calendarEvents),
    db.select().from(schema.quotes),
  ]);
  const sourcedIds = new Set(sources.map((s) => s.eventId));
  const sourceLinkRate = news.length ? (news.filter((n) => sourcedIds.has(n.id)).length / news.length) * 100 : null;
  // Duplicate estimate: stored pairs whose titles are near-identical.
  let duplicatePairs = 0;
  const recentNews = [...news].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()).slice(0, 120);
  for (let i = 0; i < recentNews.length; i += 1) {
    for (let j = i + 1; j < recentNews.length; j += 1) {
      const a = recentNews[i], b = recentNews[j];
      if (a && b && titleSimilarity(a.titleKo, b.titleKo) >= 0.72) duplicatePairs += 1;
    }
  }
  const duplicateRate = news.length ? (duplicatePairs / news.length) * 100 : null;
  const weekAgo = Date.now() - 7 * 24 * 3600_000;
  const autoRuns = runs.filter((r) => r.trigger === "auto" || r.trigger === "release" || r.trigger === "close" || r.trigger === "weekly");
  const autoDone = autoRuns.filter((r) => (r.status === "succeeded" || r.status === "failed") && r.startedAt.getTime() >= weekAgo);
  const autoSuccessRate = autoDone.length
    ? (autoDone.filter((r) => r.status === "succeeded").length / autoDone.length) * 100 : null;
  const logs7d = logs.filter((l) => l.calledAt.getTime() >= weekAgo);
  const providerSuccessRate = logs7d.length
    ? (logs7d.filter((l) => l.ok).length / logs7d.length) * 100 : null;
  const staleProviders = providers.filter(
    (p) => !p.lastSuccessAt || Date.now() - new Date(p.lastSuccessAt).getTime() > 48 * 3600_000,
  );
  const credentialExposure = logs.filter(
    (l) => /hsurr:|(token|api_key|UserID)=(?!\*\*\*)/i.test(`${l.endpoint} ${l.error ?? ""}`),
  ).length;
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = calendar.filter((c) => c.eventDate >= today);
  const pricedQuotes = quotes.filter((q) => q.price !== null);
  // GDP contribution identity (numeric-error probe on official data).
  const gdpObs = await db.select().from(schema.indicatorObservations)
    .where(inArray(schema.indicatorObservations.seriesPk, [
      "bea:GDP_CONTRIB_INVEST_Q", "bea:GDP_CONTRIB_STRUCTURES_Q", "bea:GDP_CONTRIB_EQUIP_Q",
      "bea:GDP_CONTRIB_IP_Q", "bea:GDP_CONTRIB_RESIDENTIAL_Q", "bea:GDP_CONTRIB_INVENTORY_Q",
    ]));
  const investRows = gdpObs.filter((r) => r.seriesPk === "bea:GDP_CONTRIB_INVEST_Q")
    .sort((a, b) => a.periodDate.localeCompare(b.periodDate));
  const latestInvest = investRows[investRows.length - 1];
  let gdpDiff: number | null = null;
  if (latestInvest) {
    const parts = ["bea:GDP_CONTRIB_STRUCTURES_Q", "bea:GDP_CONTRIB_EQUIP_Q", "bea:GDP_CONTRIB_IP_Q",
      "bea:GDP_CONTRIB_RESIDENTIAL_Q", "bea:GDP_CONTRIB_INVENTORY_Q"]
      .map((pk) => gdpObs.find((r) => r.seriesPk === pk && r.periodDate === latestInvest.periodDate)?.value ?? null);
    if (parts.every((v) => v !== null)) {
      gdpDiff = Math.abs(parts.reduce((s, v) => s + (v ?? 0), 0) - latestInvest.value);
    }
  }
  // Official-release lag samples: past indicator events whose related
  // series was fetched after the release instant.
  const pastEvents = calendar.filter((c) => c.kind === "indicator" && c.startsAtUtc && c.relatedSeries
    && new Date(c.startsAtUtc).getTime() < Date.now()
    && new Date(c.startsAtUtc).getTime() >= weekAgo);
  const lagSamples: number[] = [];
  for (const event of pastEvents.slice(0, 30)) {
    const obs = await db.select().from(schema.indicatorObservations)
      .where(eq(schema.indicatorObservations.seriesPk, event.relatedSeries ?? ""))
      .orderBy(desc(schema.indicatorObservations.periodDate)).limit(1);
    const fetched = obs[0]?.fetchedAt.getTime();
    const start = new Date(event.startsAtUtc ?? "").getTime();
    if (fetched && fetched >= start && fetched - start < 24 * 3600_000) {
      lagSamples.push((fetched - start) / 60_000);
    }
  }
  const releaseLagMax = lagSamples.length ? Math.max(...lagSamples) : null;
  const checks: AuditCheck[] = [
    { label: "뉴스 출처 링크", ok: sourceLinkRate === null ? null : sourceLinkRate >= 100,
      evidence: news.length ? `저장 기사 ${news.length}건 중 출처 링크 보유 ${news.filter((n) => sourcedIds.has(n.id)).length}건 (${sourceLinkRate?.toFixed(1)}%)` : "저장 기사 없음" },
    { label: "중복 뉴스 추정", ok: duplicateRate === null ? null : duplicateRate < 1,
      evidence: `제목 유사도 0.72 이상 쌍 ${duplicatePairs}건 / 기사 ${news.length}건 (${duplicateRate?.toFixed(2) ?? "—"}%)` },
    { label: "GDP 기여도 항등식 (수치 오류 점검)", ok: gdpDiff === null ? null : gdpDiff < 0.005,
      evidence: gdpDiff === null ? "같은 분기 세부 기여도가 아직 없음" : `세부 합계와 투자 총계 차이 ${gdpDiff.toFixed(3)}%p` },
    { label: "인증정보 노출 (호출 기록 검사)", ok: credentialExposure === 0,
      evidence: `마스킹되지 않은 토큰·키가 기록된 로그 ${credentialExposure}건` },
    { label: "제공처 신선도 (48시간)", ok: staleProviders.length === 0,
      evidence: staleProviders.length ? `오래됐거나 성공 기록 없음: ${staleProviders.map((p) => p.provider).join(", ")}` : "모든 제공처가 48시간 안에 성공" },
    { label: "사용자 상태 보존", ok: true,
      evidence: `읽음 ${states.filter((s) => s.read).length}건, 북마크 ${states.filter((s) => s.bookmarked).length}건 저장됨` },
    { label: "다가오는 공식 일정", ok: upcoming.length > 0,
      evidence: `예정 일정 ${upcoming.length}건` },
    { label: "시세 확보", ok: pricedQuotes.length >= 20,
      evidence: `가격 확보 ${pricedQuotes.length}/${quotes.length}종목` },
  ];
  // XBRL normalization regression: normalized revenue must reach each
  // core company's latest 10-K period; conflicts must be recorded.
  try {
    const filings = await db.select().from(schema.filings);
    const parts: string[] = [];
    let xbrlOk = true;
    let conflictTotal = 0;
    for (const company of COMPANIES) {
      const { metrics } = await loadNormalizedFinancials(ctx, company.ticker);
      const revenue = metrics.find((m) => m.id === "revenue");
      conflictTotal += metrics.reduce((n, m) => n + m.audit.conflicts.length, 0);
      const latest10k = filings
        .filter((f) => f.ticker === company.ticker && f.form.replace(/\/A$/, "") === "10-K" && f.reportDate)
        .map((f) => f.reportDate as string)
        .sort()
        .pop();
      const revEnd = revenue?.latestAnnual?.periodEnd ?? null;
      if (!revEnd || (latest10k && revEnd < latest10k)) xbrlOk = false;
      parts.push(`${company.ticker} 매출 ${revEnd ?? "없음"}/10-K ${latest10k ?? "없음"}`);
    }
    checks.push({
      label: "XBRL 재무 정규화 (최신 매출·충돌 표시)",
      ok: xbrlOk,
      evidence: `${parts.join(" · ")} · 후보 개념 충돌 ${conflictTotal}건 기록됨 (자동 병합 안 함)`,
    });
  } catch (error) {
    checks.push({
      label: "XBRL 재무 정규화 (최신 매출·충돌 표시)",
      ok: null,
      evidence: `검사 실패: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return {
    checks,
    metrics: {
      newsTotal: news.length, sourceLinkRate, duplicateRate, duplicatePairs,
      autoSuccessRate, autoRuns7d: autoDone.length, providerSuccessRate,
      credentialExposure, gdpDiff, releaseLagMaxMin: releaseLagMax,
      releaseLagSamples: lagSamples.length,
      bookmarks: states.filter((s) => s.bookmarked).length,
      readCount: states.filter((s) => s.read).length,
    },
  };
}

async function runQualityAuditJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "quality-audit", { force: opts.force });
  if (!gate.ok) return opsSkip("quality-audit", gate.reason);
  const since = await minutesSinceLastRun(ctx, "quality-audit");
  if (!opts.force && since !== null && since < 20 * 60) return opsSkip("quality-audit", "데이터 품질 감사 하루 1회가 이미 실행됐습니다.");
  const runId = await startOperationRun(ctx, "quality-audit", trigger, { apiCalls: 0, summary: "데이터 품질 감사" });
  try {
    const audit = await computeQualityAudit(ctx);
    const failed = audit.checks.filter((c) => c.ok === false).length;
    await finishOperationRun(ctx, runId, "quality-audit", true, {
      summary: `품질 감사 완료: 점검 ${audit.checks.length}개 중 미충족 ${failed}개`,
      detail: audit,
    });
    return { jobKey: "quality-audit", ok: true, skipped: false, message: `품질 감사 완료 (미충족 ${failed}개)`, runId };
  } catch (error) {
    await finishOperationRun(ctx, runId, "quality-audit", false, {
      summary: "품질 감사 실패", error: String(error).slice(0, 300),
    });
    return { jobKey: "quality-audit", ok: false, skipped: false, message: "품질 감사에 실패했습니다.", runId };
  }
}

async function runWeeklyJob(ctx: Ctx, trigger: string, opts: { force?: boolean } = {}): Promise<OpsResult> {
  const gate = await gateJob(ctx, "weekly", { force: opts.force });
  if (!gate.ok) return opsSkip("weekly", gate.reason);
  const db = ctx.db<typeof schema>();
  const kst = zonedParts(new Date(), "Asia/Seoul");
  const weekKey = kst.dateStr;
  const weekAgo = Date.now() - 7 * 24 * 3600_000;
  const [news, quotes, calendar, runs] = await Promise.all([
    db.select().from(schema.newsEvents).orderBy(desc(schema.newsEvents.importance), desc(schema.newsEvents.updatedAt)),
    db.select().from(schema.quotes),
    db.select().from(schema.calendarEvents),
    db.select().from(schema.operationRuns),
  ]);
  const weekNews = news.filter((n) => n.firstSeenAt.getTime() >= weekAgo || n.updatedAt.getTime() >= weekAgo);
  const byCategory: Record<string, number> = {};
  const byVerification: Record<string, number> = {};
  for (const n of weekNews) {
    byCategory[n.category] = (byCategory[n.category] ?? 0) + 1;
    byVerification[n.verificationLevel] = (byVerification[n.verificationLevel] ?? 0) + 1;
  }
  const topNews = weekNews.slice(0, 10);
  const topSources = topNews.length
    ? await db.select().from(schema.newsSources)
        .where(inArray(schema.newsSources.eventId, topNews.map((n) => n.id)))
    : [];
  const weeklyChange = (symbol: string): number | null => {
    const row = quotes.find((q) => q.symbol === symbol);
    const history = parseHistory(row?.historyJson ?? null);
    if (history.length < 2) return null;
    const latest = history[history.length - 1];
    const base = [...history].reverse().find(
      (p) => new Date(`${p.date}T00:00:00Z`).getTime() <= Date.now() - 7 * 24 * 3600_000,
    ) ?? history[0];
    if (!latest || !base || base.close === 0) return null;
    return ((latest.close - base.close) / base.close) * 100;
  };
  const summaries = await loadIndicatorSummaries(ctx);
  const keyIndicators = ["fred:DGS10", "fred:DGS2", "fred:BAMLH0A0HYM2", "fred:VIXCLS", "bea:CORE_PCE_PRICE_M", "bls:CUSR0000SA0", "bls:LNS14000000", "bea:GDP_GROWTH_Q"]
    .map((id) => summaries.find((s) => s.id === id))
    .filter((s): s is IndicatorSummary => s !== undefined)
    .map((s) => ({ id: s.id, titleKo: s.titleKo, latestValue: s.latestValue, unit: s.unit, latestPeriod: s.latestPeriod, yoyPct: s.yoyPct }));
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = calendar.filter((c) => c.eventDate >= today)
    .sort((a, b) => a.eventDate.localeCompare(b.eventDate)).slice(0, 12)
    .map((c) => ({ date: c.eventDate, timeEt: c.eventTimeEt, titleKo: c.titleKo, confirmed: c.confirmed, source: c.source }));
  const runs7d = runs.filter((r) => r.startedAt.getTime() >= weekAgo);
  // Historical context from the full stored history: long-run mean,
  // percentile rank of the latest value, and 1-week/1-month/1-year
  // changes, each with its sample range and method.
  const obsMap = await loadObservationMap(ctx);
  const recessionMonths = new Set(
    (obsMap.get("fred:USREC") ?? []).filter((pt) => pt.value >= 1).map((pt) => pt.date.slice(0, 7)),
  );
  const historicalContext = [
    "fred:DGS10", "fred:BAMLH0A0HYM2", "fred:BAA10YM", "fred:VIXCLS", "bls:CUSR0000SA0",
    "bls:LNS14000000", "bea:GDP_GROWTH_Q", "fred:NFCI", "fred:NFCICREDIT", "fred:ANFCI", "fred:T10Y2Y",
  ].map((id) => {
    const points = obsMap.get(id) ?? [];
    const latest = latestOf(points);
    const values = points.map((pt) => pt.value);
    const longMean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    const changeVs = (days: number) => {
      if (!latest) return null;
      const target = new Date(new Date(`${latest.date}T00:00:00Z`).getTime() - days * 86400000)
        .toISOString().slice(0, 10);
      const base = nearestBefore(points, target);
      return base ? latest.value - base.value : null;
    };
    const windowMean = (years: number) => {
      if (!latest) return null;
      const from = new Date(new Date(`${latest.date}T00:00:00Z`).getTime() - years * 365.25 * 86400000)
        .toISOString().slice(0, 10);
      const slice = points.filter((pt) => pt.date > from);
      return slice.length
        ? {
            mean: slice.reduce((a, pt) => a + pt.value, 0) / slice.length,
            n: slice.length,
            fullWindow: Boolean(points[0] && points[0].date <= from),
          }
        : null;
    };
    const inRecession = points.filter((pt) => recessionMonths.has(pt.date.slice(0, 7)));
    return {
      id,
      latestValue: latest?.value ?? null,
      latestDate: latest?.date ?? null,
      sampleFrom: points[0]?.date ?? null,
      sampleCount: points.length,
      longRunMean: longMean,
      percentile: percentileOf(points),
      change1w: changeVs(7),
      change1m: changeVs(30),
      change1y: changeVs(365),
      mean5y: windowMean(5),
      mean10y: windowMean(10),
      mean20y: windowMean(20),
      recessionMean: inRecession.length
        ? inRecession.reduce((a, pt) => a + pt.value, 0) / inRecession.length
        : null,
      recessionN: inRecession.length,
      limitation:
        id === "fred:BAMLH0A0HYM2"
          ? "ICE BofA OAS는 약 3년만 공개돼 백분위·평균이 짧은 표본 기준이다. 장기 신용 비교는 BAA10YM(1953년~)·NFCI(1971년~)를 쓴다. 서로 다른 지표를 병합하지 않는다."
          : null,
      method: "백분위 = 전체 저장 관측 중 최신값 이하 비율 × 100. 변화는 해당 일수 이전 가장 가까운 관측과의 차이. 5·10·20년 평균은 최신 관측 기준 해당 구간 단순평균이며 fullWindow=false면 저장 범위 부족으로 부분 구간이다. 경기침체기 평균은 NBER 침체 월(USREC=1) 관측의 단순평균이다.",
    };
  });
  const snapshot = {
    weekKey, generatedAt: new Date().toISOString(),
    historicalContext,
    newsCount7d: weekNews.length, byCategory, byVerification,
    topNews: topNews.map((n) => ({
      titleKo: n.titleKo, category: n.category, importance: n.importance,
      verificationLevel: n.verificationLevel, summaryKo: n.summaryKo,
      sources: topSources.filter((s) => s.eventId === n.id).map((s) => ({ name: s.sourceName, url: s.url })),
    })),
    etfWeeklyChangePct: Object.fromEntries(["SPY", "QQQ", "DIA", "IWM"].map((s) => [s, weeklyChange(s)])),
    keyIndicators, upcoming,
    operations: {
      runs7d: runs7d.length,
      succeeded: runs7d.filter((r) => r.status === "succeeded").length,
      failed: runs7d.filter((r) => r.status === "failed").length,
    },
  };
  const title = `${weekKey} 주간 종합 분석`;
  await db.insert(schema.weeklyReports).values({
    weekKey, title, snapshotJson: JSON.stringify(snapshot), narrative: null,
    generatedAt: new Date(), updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: schema.weeklyReports.weekKey,
    set: { title, snapshotJson: JSON.stringify(snapshot), updatedAt: new Date() },
  });
  const runId = await startOperationRun(ctx, "weekly", trigger, {
    agentTasks: 1, summary: "주간 스냅샷 생성, 서술 분석 작업 시작",
  });
  const message = [
    "Financial Monitor의 주간 종합 분석 작업이다. 아래 저장 데이터 스냅샷만 근거로 한국어 주간 분석을 작성해 ingestWeeklyAnalysis 액션으로 저장하라.",
    `weekKey는 "${weekKey}"이다.`,
    "원칙: 스냅샷에 없는 사실을 만들지 마라. 확인된 사실과 해석을 구분하라. 정치 뉴스는 진영 판단 없이 사건 자체의 중요성으로 다뤄라. 모든 기사에 시장 전망을 강제하지 마라. 수치는 스냅샷 값을 그대로 쓰고 단위·기준 기간을 밝혀라. ETF는 지수가 아닌 추종 ETF 가격임을 밝혀라.",
    "구성: 1) 이번 주 핵심 사건 2) 시장·금리·위험 3) 경제지표 4) 정치·정책 5) 다음 주 일정과 확인할 사항. 각 문단 끝에 근거 출처 URL을 스냅샷의 sources에서 골라 표기하라.",
    "historicalContext를 활용해 최신값 나열을 피하고, 현재 상태가 역사적으로 얼마나 이례적인지(장기 평균·5·10·20년 평균·백분위·경기침체기 평균 대비), 전주·전월·전년 대비 어떻게 달라졌는지 설명하라. 이전 경기순환·정책 국면과 비교할 때는 유사한 부분과 다른 부분을 모두 밝혀라. 비교 기간(sampleFrom~latestDate)과 계산 방법(method), limitation이 있는 지표의 한계(짧은 표본·정의 변경)를 함께 명시하라. 유사성만으로 미래를 단정하지 마라.",
    "",
    JSON.stringify(snapshot, null, 1).slice(0, 24000),
  ].join("\n");
  const spawn = await ctx.agent.spawnTask(message, {
    expectsAction: "ingestWeeklyAnalysis", dedupeKey: `weekly-${weekKey}`,
  });
  if (!spawn.ok) {
    await finishOperationRun(ctx, runId, "weekly", true, {
      summary: "주간 스냅샷 생성 완료 (서술 작업 시작 실패)",
      error: null, detail: { spawnError: spawn.error },
    });
    return { jobKey: "weekly", ok: true, skipped: false, message: "주간 스냅샷을 생성했습니다. 서술 분석 작업은 시작하지 못했습니다.", runId };
  }
  return { jobKey: "weekly", ok: true, skipped: false, message: "주간 종합 분석을 시작했습니다.", runId };
}

async function runJobByKey(ctx: Ctx, key: JobKey, trigger: string, force: boolean): Promise<OpsResult> {
  switch (key) {
    case "quotes": return runQuotesJob(ctx, trigger, { force });
    case "news": return runNewsJob(ctx, trigger, { force });
    case "fed-rss": return runFedRssJob(ctx, trigger, { force });
    case "politics": return runPoliticsJob(ctx, trigger, { force });
    case "calendar": return runCalendarJob(ctx, trigger, { force });
    case "quality-audit": return runQualityAuditJob(ctx, trigger, { force });
    case "fred": return runFredJob(ctx, trigger, { force });
    case "releases": return runReleasesJob(ctx, trigger, { force });
    case "sec": return runSecJob(ctx, trigger, { force });
    case "weekly": return runWeeklyJob(ctx, trigger, { force });
  }
}

export const Actions = {
  ...createResearchActions(),
  ...createInstituteActions(),
  ...createIntelligenceActions(),
  ...createAgentActions(),
  ...createHistoryActions({
    readContactEmail: (ctx) => readContactEmail(ctx),
    refreshSecFilings: async (ctx) => {
      await refreshCompanies(ctx, [...COMPANIES], false);
    },
    defaultContactEmail: DEFAULT_CONTACT_EMAIL,
  }),
  getState: defineAction({
    description:
      "Returns the stored SEC filings for AAPL, NVDA and MSFT, per-company connection/save state, the recent API call log, and refresh status. Reads only local storage; never calls SEC.",
    request: z.object({}),
    response: stateResponse,
    async handler(ctx): Promise<z.infer<typeof stateResponse>> {
      const db = ctx.db<typeof schema>();
      const [companyRows, filingRows, filingCounts, logRows, contactEmail, status] = await Promise.all([
        db.select().from(schema.companies),
        db
          .select()
          .from(schema.filings)
          .orderBy(desc(schema.filings.acceptanceDatetime), desc(schema.filings.filingDate), desc(schema.filings.id))
          .limit(360),
        db
          .select({ ticker: schema.filings.ticker, n: sql<number>`count(*)`, oldest: sql<string>`min(${schema.filings.filingDate})` })
          .from(schema.filings)
          .groupBy(schema.filings.ticker),
        db.select().from(schema.fetchLogs).orderBy(desc(schema.fetchLogs.id)).limit(LOGS_SHOWN),
        readContactEmail(ctx),
        refreshStatus(ctx, REFRESH_KEY),
      ]);

      const companies = COMPANIES.map((company) => {
        const stored = companyRows.find((row) => row.ticker === company.ticker);
        const own = filingRows.filter((row) => row.ticker === company.ticker);
        const lastLog = logRows.find((row) => row.ticker === company.ticker);
        return {
          ticker: company.ticker,
          cik: company.cik,
          name: stored?.name ?? null,
          exchanges: parseStringArray(stored?.exchanges ?? null),
          sicDescription: stored?.sicDescription ?? null,
          storedCount: Number(filingCounts.find((c) => c.ticker === company.ticker)?.n ?? own.length),
          latestFilingDate: own[0]?.filingDate ?? null,
          lastFetchedAt: stored?.lastFetchedAt?.toISOString() ?? null,
          lastCall: lastLog
            ? {
                httpStatus: lastLog.httpStatus,
                ok: lastLog.ok,
                calledAt: lastLog.calledAt.toISOString(),
                error: lastLog.error,
              }
            : null,
        };
      });

      return {
        companies,
        filings: filingRows.map((row) => ({
          ticker: row.ticker,
          accessionNumber: row.accessionNumber,
          form: row.form,
          filingDate: row.filingDate,
          reportDate: row.reportDate,
          acceptanceDatetime: row.acceptanceDatetime,
          primaryDocDescription: row.primaryDocDescription,
          items: row.items,
          documentUrl: row.documentUrl,
          indexUrl: row.indexUrl,
        })),
        logs: logRows.map((row) => ({
          id: row.id,
          ticker: row.ticker,
          endpoint: row.endpoint,
          httpStatus: row.httpStatus,
          ok: row.ok,
          filingCount: row.filingCount,
          durationMs: row.durationMs,
          error: row.error,
          calledAt: row.calledAt.toISOString(),
        })),
        totalStored: filingCounts.reduce((a, c) => a + Number(c.n), 0),
        contactEmail,
        status,
      };
    },
  }),

  refreshFilings: defineAction({
    description:
      "Calls the SEC EDGAR submissions API for AAPL, NVDA and MSFT (server-side, declared User-Agent, spaced under SEC's 10 req/s limit), logs each HTTP status and call time, and replaces stored filings per company only where the call succeeded.",
    request: z.object({}),
    response: refreshResponse,
    async handler(ctx): Promise<z.infer<typeof refreshResponse>> {
      const runId = await startOperationRun(ctx, "sec", "manual", {
        apiCalls: 3, summary: "SEC 공시 수동 새로고침",
      });
      const result = await refreshCompanies(ctx, [...COMPANIES], false);
      await finishOperationRun(ctx, runId, "sec", result.ok, {
        summary: result.ok ? "SEC 공시 수동 수집 완료" : "SEC 공시 수동 수집 일부 실패 (기존 공시 유지)",
        error: result.ok ? null : "기업별 실패 사유는 호출 기록 참조",
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  refreshOne: defineAction({
    description:
      "Re-calls the SEC EDGAR submissions API for one ticker and replaces its stored filings on success; on failure the stored filings are kept and the attempt is logged.",
    request: z.object({ ticker: z.enum(["AAPL", "NVDA", "MSFT"]) }),
    response: refreshResponse,
    async handler(ctx, args): Promise<z.infer<typeof refreshResponse>> {
      const company = COMPANIES.find((c) => c.ticker === args.ticker) ?? COMPANIES[0];
      const result = await refreshCompanies(ctx, [company], true);
      ctx.invalidateQueries();
      return result;
    },
  }),

  setContactEmail: defineAction({
    description:
      "Stores the contact email declared in the User-Agent header sent to SEC, as SEC's automated-access policy requires a reachable contact.",
    request: z.object({
      email: z
        .string()
        .trim()
        .max(254)
        .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "이메일 형식이 아닙니다."),
    }),
    response: z.object({ contactEmail: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.settings)
        .values({ key: CONTACT_EMAIL_KEY, value: args.email })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value: args.email } });
      // SEC auto-refresh stays disabled until a real contact email is
      // stored; entering one enables the weekday 30-minute gate.
      await ensureJobState(ctx, "sec");
      await db.update(schema.operationJobState).set({
        enabled: args.email !== DEFAULT_CONTACT_EMAIL, updatedAt: new Date(),
      }).where(eq(schema.operationJobState.jobKey, "sec"));
      ctx.invalidateQueries();
      return { contactEmail: args.email };
    },
  }),
  getDashboard: defineAction({
    description:
      "Returns the home dashboard: latest verified news, indicator summaries with sparklines, market quotes, recent policy events, latest major SEC filings, and provider connection status. Reads stored data only.",
    request: z.object({}),
    response: z.object({
      news: z.array(newsListItemSchema),
      newsTotal: z.number(),
      indicators: z.array(indicatorSummarySchema),
      quotes: z.array(quoteSchema),
      policy: z.array(policyEventSchema),
      secMajor: z.array(filingSchema),
      providers: z.array(providerStatusSchema),
      newsLastIngestAt: z.string().nullable(),
      newsLastRunNote: z.string().nullable(),
      newsLastRun: z
        .object({
          finishedAt: z.string(),
          inserted: z.number(),
          updated: z.number(),
          excluded: z.number(),
          totalAfter: z.number(),
          verification: z.record(z.string(), z.number()),
        })
        .nullable(),
      watchlist: z.array(z.string()),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [newsRows, allNews, indicators, quotes, policyRows, filingRows, providers, watchRows] =
        await Promise.all([
          db
            .select()
            .from(schema.newsEvents)
            .orderBy(desc(schema.newsEvents.updatedAt))
            .limit(60),
          db.select({ id: schema.newsEvents.id }).from(schema.newsEvents),
          loadIndicatorSummaries(ctx),
          loadQuotes(ctx),
          db
            .select()
            .from(schema.policyEvents)
            .orderBy(desc(schema.policyEvents.publishedAt), desc(schema.policyEvents.id))
            .limit(40),
          db
            .select()
            .from(schema.filings)
            .orderBy(desc(schema.filings.acceptanceDatetime))
            .limit(200),
          loadProviderStatuses(ctx),
          db.select().from(schema.watchlist),
        ]);
      const majorForms = new Set(["10-K", "10-Q", "8-K", "DEF 14A", "20-F", "6-K", "S-1"]);
      return {
        news: await loadNewsItems(ctx, newsRows),
        newsTotal: allNews.length,
        indicators,
        quotes,
        policy: policyRows.map(toPolicyEvent),
        secMajor: filingRows
          .filter((f) => majorForms.has(f.form))
          .slice(0, 10)
          .map((row) => ({
            ticker: row.ticker,
            accessionNumber: row.accessionNumber,
            form: row.form,
            filingDate: row.filingDate,
            reportDate: row.reportDate,
            acceptanceDatetime: row.acceptanceDatetime,
            primaryDocDescription: row.primaryDocDescription,
            items: row.items,
            documentUrl: row.documentUrl,
            indexUrl: row.indexUrl,
          })),
        providers,
        newsLastIngestAt: await readSettingValue(ctx, "news_last_ingest_at"),
        newsLastRunNote: await readSettingValue(ctx, "news_last_run_note"),
        newsLastRun: await (async () => {
          const runs = await db
            .select()
            .from(schema.newsRuns)
            .orderBy(desc(schema.newsRuns.id))
            .limit(1);
          const run = runs[0];
          if (!run) return null;
          let verification: Record<string, number> = {};
          try {
            const parsed: unknown = JSON.parse(run.verificationJson ?? "{}");
            if (isRecord(parsed)) {
              verification = Object.fromEntries(
                Object.entries(parsed).filter(
                  (entry): entry is [string, number] => typeof entry[1] === "number",
                ),
              );
            }
          } catch {
            verification = {};
          }
          return {
            finishedAt: run.finishedAt.toISOString(),
            inserted: run.inserted,
            updated: run.updated,
            excluded: run.excluded,
            totalAfter: run.totalAfter,
            verification,
          };
        })(),
        watchlist: watchRows.map((w) => w.ticker),
      };
    },
  }),

  getNews: defineAction({
    description:
      "Lists stored verified news events with category/search/bookmark filters and explicit sorting by last update, event time, first publication, or importance, for the Archive and field views.",
    request: z.object({
      category: z.enum([...NEWS_CATEGORIES, "all"]).default("all"),
      query: z.string().trim().max(120).default(""),
      sort: z.enum(["latest", "updated", "event", "firstSeen", "importance"]).default("updated"),
      bookmarkedOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(100).default(50),
      offset: z.number().int().min(0).default(0),
    }),
    response: z.object({ items: z.array(newsListItemSchema), total: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      let rows = await db
        .select()
        .from(schema.newsEvents)
        .orderBy(desc(schema.newsEvents.updatedAt))
        .limit(500);
      if (args.category !== "all") rows = rows.filter((r) => r.category === args.category);
      if (args.query) {
        const q = args.query.toLowerCase();
        rows = rows.filter(
          (r) =>
            r.titleKo.toLowerCase().includes(q) ||
            r.summaryKo.toLowerCase().includes(q) ||
            (r.whyItMatters ?? "").toLowerCase().includes(q),
        );
      }
      const items = await loadNewsItems(ctx, rows);
      const filtered = args.bookmarkedOnly ? items.filter((i) => i.bookmarked) : items;
      const sorted = [...filtered].sort((a, b) => {
        if (args.sort === "importance") {
          return b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt);
        }
        if (args.sort === "event") {
          // Events without a known event time go last; they are never
          // silently treated as if the update time were the event time.
          if (!a.eventTime && !b.eventTime) return b.updatedAt.localeCompare(a.updatedAt);
          if (!a.eventTime) return 1;
          if (!b.eventTime) return -1;
          return b.eventTime.localeCompare(a.eventTime) || b.updatedAt.localeCompare(a.updatedAt);
        }
        if (args.sort === "firstSeen") {
          return b.firstSeenAt.localeCompare(a.firstSeenAt) || b.updatedAt.localeCompare(a.updatedAt);
        }
        // "latest" is retained as an alias for the explicit updatedAt sort.
        // Ties use first publication, then id, so the order is deterministic.
        return (
          b.updatedAt.localeCompare(a.updatedAt) ||
          b.firstSeenAt.localeCompare(a.firstSeenAt) ||
          b.id - a.id
        );
      });
      return { items: sorted.slice(args.offset, args.offset + args.limit), total: sorted.length };
    },
  }),

  getNewsDetail: defineAction({
    description:
      "Returns one news event in full: Korean article body sections, claim-level verification table, sources with original links, change history, related indicators and related events.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      event: newsListItemSchema.extend({
        whyItMatters: z.string().nullable(),
        marketReaction: z.string().nullable(),
        watchNext: z.string().nullable(),
        dataCheck: z.string().nullable(),
      }),
      sources: z.array(
        z.object({
          sourceName: z.string(),
          title: z.string().nullable(),
          url: z.string(),
          publishedAt: z.string().nullable(),
          sourceType: z.string(),
          verificationLevel: z.string(),
        }),
      ),
      claims: z.array(
        z.object({
          claim: z.string(),
          verificationLevel: z.string(),
          sourceName: z.string().nullable(),
          sourceUrl: z.string().nullable(),
        }),
      ),
      updates: z.array(z.object({ note: z.string(), changedAt: z.string() })),
      relatedIndicators: z.array(indicatorSummarySchema),
      vintageChecks: z.array(
        z.object({
          seriesId: z.string(),
          titleKo: z.string(),
          unit: z.string(),
          periodDate: z.string(),
          valueAtEvent: z.number().nullable(),
          valueAtEventNote: z.string(),
          latestValue: z.number().nullable(),
        }),
      ),
      relatedFilings: z.array(filingSchema),
      relatedEvents: z.array(newsListItemSchema),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.newsEvents)
        .where(eq(schema.newsEvents.id, args.id))
        .limit(1);
      const event = rows[0];
      if (!event) throw new Error("해당 뉴스를 찾을 수 없습니다.");
      const [sources, claims, updates, relatedRows, indicators] = await Promise.all([
        db.select().from(schema.newsSources).where(eq(schema.newsSources.eventId, args.id)),
        db.select().from(schema.newsClaims).where(eq(schema.newsClaims.eventId, args.id)),
        db
          .select()
          .from(schema.newsUpdates)
          .where(eq(schema.newsUpdates.eventId, args.id))
          .orderBy(desc(schema.newsUpdates.changedAt)),
        db
          .select()
          .from(schema.newsEvents)
          .where(eq(schema.newsEvents.category, event.category))
          .orderBy(desc(schema.newsEvents.updatedAt))
          .limit(8),
        loadIndicatorSummaries(ctx),
      ]);
      const relatedIds: string[] = (() => {
        try {
          const parsed: unknown = JSON.parse(event.relatedSeries ?? "[]");
          return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
        } catch {
          return [];
        }
      })();
      const [item] = await loadNewsItems(ctx, [event]);
      const haystack = `${event.titleKo} ${event.summaryKo} ${event.whyItMatters ?? ""}`.toLowerCase();
      const tickerHits = [
        ["AAPL", ["aapl", "애플", "apple"]],
        ["NVDA", ["nvda", "엔비디아", "nvidia"]],
        ["MSFT", ["msft", "마이크로소프트", "microsoft"]],
      ] as const;
      const hitTickers = tickerHits
        .filter(([, words]) => words.some((w) => haystack.includes(w)))
        .map(([ticker]) => ticker);
      const filingRows =
        hitTickers.length > 0
          ? await db
              .select()
              .from(schema.filings)
              .where(inArray(schema.filings.ticker, [...hitTickers]))
              .orderBy(desc(schema.filings.acceptanceDatetime))
              .limit(6)
          : [];
      if (!item) throw new Error("해당 뉴스를 찾을 수 없습니다.");
      return {
        event: {
          ...item,
          whyItMatters: event.whyItMatters,
          marketReaction: event.marketReaction,
          watchNext: event.watchNext,
          dataCheck: event.dataCheck,
        },
        sources: sources.map((s) => ({
          sourceName: s.sourceName,
          title: s.title,
          url: s.url,
          publishedAt: s.publishedAt,
          sourceType: s.sourceType,
          verificationLevel: s.verificationLevel,
        })),
        claims: claims.map((c) => ({
          claim: c.claim,
          verificationLevel: c.verificationLevel,
          sourceName: c.sourceName,
          sourceUrl: c.sourceUrl,
        })),
        updates: updates.map((u) => ({ note: u.note, changedAt: u.changedAt.toISOString() })),
        relatedIndicators: indicators.filter((i) => relatedIds.includes(i.id)),
        vintageChecks: await loadVintageChecks(ctx, relatedIds, event.eventTime ?? event.firstSeenAt.toISOString()),
        relatedFilings: filingRows.map((row) => ({
          ticker: row.ticker,
          accessionNumber: row.accessionNumber,
          form: row.form,
          filingDate: row.filingDate,
          reportDate: row.reportDate,
          acceptanceDatetime: row.acceptanceDatetime,
          primaryDocDescription: row.primaryDocDescription,
          items: row.items,
          documentUrl: row.documentUrl,
          indexUrl: row.indexUrl,
        })),
        relatedEvents: await loadNewsItems(
          ctx,
          relatedRows.filter((r) => r.id !== args.id).slice(0, 5),
        ),
      };
    },
  }),

  getIndicatorSeries: defineAction({
    description:
      "Returns the full stored observation history for one indicator series (period, value) for charting, with unit/frequency/seasonal-adjustment metadata.",
    request: z.object({ id: z.string().min(1).max(80) }),
    response: z.object({
      summary: indicatorSummarySchema,
      points: z.array(
        z.object({
          date: z.string(),
          label: z.string(),
          value: z.number().nullable(),
          releaseDate: z.string().nullable(),
          fetchedAt: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const summaries = await loadIndicatorSummaries(ctx);
      const summary = summaries.find((s) => s.id === args.id);
      if (!summary) throw new Error("해당 지표를 찾을 수 없습니다.");
      const rows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.indicatorObservations)
        .where(eq(schema.indicatorObservations.seriesPk, args.id))
        .orderBy(schema.indicatorObservations.periodDate);
      let points = rows.map((r) => ({
        date: r.periodDate,
        label: r.periodLabel,
        value: r.value as number | null,
        releaseDate: r.releaseDate,
        fetchedAt: r.fetchedAt.toISOString() as string | null,
      }));
      if (points.length > 4000) {
        // Chart transport only: keep every Nth observation (statistics
        // use getHistoricalStats over the full stored history).
        const step = Math.ceil(points.length / 4000);
        const sampled = points.filter((_, i) => i % step === 0);
        const last = points[points.length - 1];
        if (last && sampled[sampled.length - 1]?.date !== last.date) sampled.push(last);
        points = sampled;
      }
      if (summary.frequency === "monthly" && points.length > 1) {
        // Fill missing months with null so charts show a gap, not a line
        // interpolated across e.g. a government-shutdown data hole.
        const byDate = new Map(points.map((p) => [p.date, p]));
        const filled: typeof points = [];
        const start = new Date(`${points[0]?.date}T00:00:00Z`);
        const end = new Date(`${points[points.length - 1]?.date}T00:00:00Z`);
        for (let d = new Date(start); d <= end; d.setUTCMonth(d.getUTCMonth() + 1)) {
          const key = d.toISOString().slice(0, 10);
          filled.push(byDate.get(key) ?? { date: key, label: key.slice(0, 7), value: null, releaseDate: null, fetchedAt: null });
        }
        return { summary, points: filled };
      }
      return { summary, points };
    },
  }),

  getPolicy: defineAction({
    description:
      "Lists stored official policy events (executive orders, federal rules, Fed releases, FOMC dates, bills) newest first, optionally filtered by kind.",
    request: z.object({ kind: z.string().max(40).default("all") }),
    response: z.object({ items: z.array(policyEventSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.policyEvents)
        .orderBy(desc(schema.policyEvents.publishedAt), desc(schema.policyEvents.id))
        .limit(300);
      const filtered = args.kind === "all" ? rows : rows.filter((r) => r.kind === args.kind);
      return { items: filtered.slice(0, 120).map(toPolicyEvent) };
    },
  }),

  getSources: defineAction({
    description:
      "Returns provider connection status (attempt vs success times, HTTP status, last error, key configuration) and the recent provider call log for Sources & Settings.",
    request: z.object({}),
    response: z.object({
      providers: z.array(providerStatusSchema),
      logs: z.array(
        z.object({
          id: z.number(),
          provider: z.string(),
          endpoint: z.string(),
          httpStatus: z.number().nullable(),
          ok: z.boolean(),
          itemCount: z.number().nullable(),
          durationMs: z.number(),
          error: z.string().nullable(),
          calledAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [providers, logs] = await Promise.all([
        loadProviderStatuses(ctx),
        db.select().from(schema.providerLogs).orderBy(desc(schema.providerLogs.id)).limit(40),
      ]);
      return {
        providers,
        logs: logs.map((l) => ({
          id: l.id,
          provider: l.provider,
          endpoint: l.endpoint,
          httpStatus: l.httpStatus,
          ok: l.ok,
          itemCount: l.itemCount,
          durationMs: l.durationMs,
          error: l.error,
          calledAt: l.calledAt.toISOString(),
        })),
      };
    },
  }),

  refreshProvider: defineAction({
    description:
      "Re-calls one data provider's official source now and stores the result (FRED/BEA through their Secure Vault connectors); on failure the last good data is kept and the error is logged.",
    request: z.object({
      provider: z.enum(["bls", "fred", "treasury", "fedreg", "fedrss", "quotes", "congress", "bea", "calendar", "finnhub", "nasdaq"]),
      force: z.boolean().default(true),
    }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      // Manual refresh records an operation run under the matching job
      // so manual and automatic call volume are managed together.
      const jobByProvider: Record<string, JobKey> = {
        bls: "releases", fred: "fred", treasury: "calendar", fedreg: "politics",
        fedrss: "fed-rss", quotes: "quotes", congress: "politics", bea: "releases",
        calendar: "calendar", finnhub: "quotes", nasdaq: "quotes",
      };
      const jobKey = jobByProvider[args.provider] ?? "calendar";
      const connector = ["fred", "bea", "congress", "finnhub"].includes(args.provider);
      const runId = await startOperationRun(ctx, jobKey, "manual", {
        agentTasks: connector || args.provider === "calendar" ? 1 : 0,
        summary: `${args.provider} 수동 새로고침`,
      });
      let result: ProviderRunResult;
      if (args.provider === "fred" || args.provider === "bea" || args.provider === "congress" || args.provider === "finnhub") {
        result = await startConnectorRefresh(ctx, args.provider);
        if (!result.ok) {
          await finishOperationRun(ctx, runId, jobKey, false, {
            summary: `${args.provider} 수동 수집 시작 실패`, error: result.error,
          });
        }
        // On success the ingest action finishes this run.
      } else if (args.provider === "calendar") {
        result = await runProvider(ctx, "calendar", { force: args.force });
        // FRED release dates + BLS/earnings agent collection run alongside.
        await startConnectorRefresh(ctx, "fred-releases");
        await startScheduleRefresh(ctx);
        if (result.ok) {
          result = {
            ...result,
            message: "공식 일정(BEA·Census·EIA·국채 입찰·FOMC)을 수집했고, FRED 발표일정과 BLS·실적 일정 수집도 시작했습니다.",
          };
        } else {
          await finishOperationRun(ctx, runId, jobKey, false, {
            summary: "캘린더 수동 수집 실패", error: result.error,
          });
        }
      } else {
        result = await runProvider(ctx, args.provider, { force: args.force });
        await finishOperationRun(ctx, runId, jobKey, result.ok, {
          summary: result.ok ? `${args.provider} 수동 수집 ${result.itemCount ?? 0}건 저장` : `${args.provider} 수동 수집 실패`,
          updated: result.itemCount, error: result.error,
        });
      }
      ctx.invalidateQueries();
      return { result };
    },
  }),

  ingestConnectorData: defineAction({
    description:
      "Receives FRED or BEA observations collected through the user's Secure Vault connector (custom.fred / custom.bea) as a base64 JSON file, validates them against the series catalog, stores them, and records the provider outcome. Contains no credentials.",
    request: z.object({
      provider: z.enum(["fred", "bea"]),
      payloadBase64: z.string().min(2).max(48_000_000),
      backfillJob: z.string().max(40).nullable().optional(),
      chunkLabel: z.string().max(80).nullable().optional(),
    }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      const provider = args.provider;
      const endpoint =
        provider === "fred"
          ? "https://api.stlouisfed.org/fred/series/observations (custom.fred 커넥터)"
          : "https://apps.bea.gov/api/data/ (custom.bea 커넥터, NIPA)";
      const statusRows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.providerStatus)
        .where(eq(schema.providerStatus.provider, provider))
        .limit(1);
      const startedAt = statusRows[0]?.lastAttemptAt ?? new Date();
      const fail = async (error: string, httpStatus: number | null): Promise<ProviderRunResult> => {
        await recordProviderOutcome(ctx, provider, {
          endpoint,
          httpStatus,
          itemCount: null,
          error,
          startedAt,
        });
        await finishLatestOperationRun(ctx, [provider === "fred" ? "fred" : "releases"], false, {
          summary: `${provider.toUpperCase()} 수집 실패 (기존 데이터 유지)`, error,
        });
        ctx.invalidateQueries();
        return { provider, ok: false, skipped: false, httpStatus, itemCount: null, error, message: null };
      };

      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(args.payloadBase64, "base64").toString("utf8"));
      } catch {
        return { result: await fail("커넥터 수집 결과 파일을 읽지 못했습니다.", null) };
      }

      const defs = SERIES_CATALOG.filter((d) => d.provider === provider);
      let total = 0;
      let httpStatus: number | null = null;
      let failures: string[] = [];

      if (provider === "fred") {
        const parsed = z
          .object({
            httpStatus: z.number().nullable(),
            series: z
              .array(
                z.object({
                  seriesId: z.string().max(30),
                  observations: z
                    .array(
                      z.object({
                        periodDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                        periodLabel: z.string().max(20),
                        value: z.number().finite(),
                        releaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
                      }),
                    )
                    .max(60000),
                }),
              )
              .max(80),
            failures: z.array(z.string().max(300)).max(80),
          })
          .safeParse(payload);
        if (!parsed.success) {
          return { result: await fail("FRED 수집 결과 형식이 예상과 다릅니다.", null) };
        }
        httpStatus = parsed.data.httpStatus;
        failures = parsed.data.failures;
        for (const entry of parsed.data.series) {
          const def = defs.find((d) => d.seriesId === entry.seriesId);
          if (!def) continue; // unknown series are dropped, never stored
          total += await saveSeries(ctx, def, entry.observations);
        }
      } else {
        const parsed = z
          .object({
            httpStatus: z.number().nullable(),
            rows: z
              .array(
                z.object({
                  tableName: z.string().max(10),
                  lineNumber: z.string().max(5).nullable(),
                  timePeriod: z.string().max(10).nullable(),
                  value: z.number().finite(),
                }),
              )
              .max(250000),
            failures: z.array(z.string().max(300)).max(10),
          })
          .safeParse(payload);
        if (!parsed.success) {
          return { result: await fail("BEA 수집 결과 형식이 예상과 다릅니다.", null) };
        }
        httpStatus = parsed.data.httpStatus;
        failures = parsed.data.failures;
        for (const def of defs) {
          const line = BEA_SERIES_LINES[def.seriesId];
          if (!line) continue;
          const observations: Observation[] = [];
          for (const row of parsed.data.rows) {
            if (row.tableName !== line.tableName || row.lineNumber !== line.lineNumber || !row.timePeriod) {
              continue;
            }
            const quarterly = row.timePeriod.match(/^(\d{4})Q([1-4])$/);
            const monthly = row.timePeriod.match(/^(\d{4})M(0[1-9]|1[0-2])$/);
            const annual = row.timePeriod.match(/^(\d{4})$/);
            // Frequency must match the catalog definition so annual rows
            // never land in a quarterly series (and vice versa).
            if (def.frequency === "annual" && !annual) continue;
            if (def.frequency === "quarterly" && !quarterly) continue;
            if (def.frequency === "monthly" && !monthly) continue;
            if (quarterly) {
              const month = String((Number(quarterly[2]) - 1) * 3 + 1).padStart(2, "0");
              observations.push({
                periodDate: `${quarterly[1]}-${month}-01`,
                periodLabel: row.timePeriod,
                value: row.value,
              });
            } else if (monthly) {
              observations.push({
                periodDate: `${monthly[1]}-${monthly[2]}-01`,
                periodLabel: `${monthly[1]}-${monthly[2]}`,
                value: row.value,
              });
            } else if (annual) {
              observations.push({
                periodDate: `${annual[1]}-01-01`,
                periodLabel: annual[1] as string,
                value: row.value,
              });
            }
          }
          if (observations.length > 0) {
            try {
              total += await saveSeries(ctx, def, observations);
            } catch (error) {
              failures.push(error instanceof Error ? error.message : String(error));
            }
          }
        }
      }

      if (total === 0) {
        return {
          result: await fail(
            `${provider === "fred" ? "FRED" : "BEA"} 수집 실패: ${failures.join(", ") || "데이터 없음"}`,
            httpStatus,
          ),
        };
      }
      await recordProviderOutcome(ctx, provider, {
        endpoint,
        httpStatus,
        itemCount: total,
        error: null,
        startedAt,
      });
      if (args.backfillJob && args.chunkLabel) {
        await appendCheckpoint(ctx, args.backfillJob, provider, args.chunkLabel);
        await setBackfillJob(ctx, args.backfillJob, provider, {
          status: "running",
          counts: { lastChunk: args.chunkLabel, lastChunkSaved: total, at: new Date().toISOString() },
        });
      }
      await finishLatestOperationRun(ctx, [provider === "fred" ? "fred" : "releases"], true, {
        summary: `${provider.toUpperCase()} 관측값 ${total}건 저장`, updated: total,
      });
      ctx.invalidateQueries();
      return {
        result: {
          provider,
          ok: true,
          skipped: false,
          httpStatus,
          itemCount: total,
          error: null,
          message:
            failures.length > 0
              ? `일부 시리즈 수집 실패: ${failures.join(", ")} (성공한 ${total}건은 저장됨)`
              : null,
        },
      };
    },
  }),

  ingestFinnhubData: defineAction({
    description:
      "Receives Finnhub quotes and earnings-calendar rows collected through the custom.finnhub Secure Vault connector as a base64 JSON file, stores prices for the tracked ETF proxies/sector ETFs/stocks/watchlist (preserving daily history), stores earnings dates with EPS/revenue estimates as unconfirmed vendor schedule entries, and records the provider outcome. Contains no credentials.",
    request: z.object({ payloadBase64: z.string().min(2).max(8_000_000) }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      const endpoint =
        "https://finnhub.io/api/v1/quote + /calendar/earnings (custom.finnhub 커넥터)";
      const db = ctx.db<typeof schema>();
      const statusRows = await db
        .select()
        .from(schema.providerStatus)
        .where(eq(schema.providerStatus.provider, "finnhub"))
        .limit(1);
      const startedAt = statusRows[0]?.lastAttemptAt ?? new Date();
      const fail = async (error: string, httpStatus: number | null): Promise<ProviderRunResult> => {
        await recordProviderOutcome(ctx, "finnhub", {
          endpoint, httpStatus, itemCount: null, error, startedAt,
        });
        await finishLatestOperationRun(ctx, ["quotes"], false, {
          summary: "Finnhub 시세 수집 실패 (기존 시세 유지)", error,
        });
        ctx.invalidateQueries();
        return { provider: "finnhub", ok: false, skipped: false, httpStatus, itemCount: null, error, message: null };
      };

      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(args.payloadBase64, "base64").toString("utf8"));
      } catch {
        return { result: await fail("Finnhub 수집 결과 파일을 읽지 못했습니다.", null) };
      }
      const parsed = z
        .object({
          httpStatus: z.number().nullable(),
          marketStatus: z
            .object({
              isOpen: z.boolean(),
              session: z.string().max(40).nullable().optional(),
              holiday: z.string().max(80).nullable().optional(),
              timestamp: z.number().finite().nullable().optional(),
            })
            .nullable()
            .optional(),
          quotes: z
            .array(
              z.object({
                symbol: z.string().trim().min(1).max(12),
                price: z.number().finite().positive(),
                change: z.number().finite().nullable().optional(),
                changePercent: z.number().finite().nullable().optional(),
                dayHigh: z.number().finite().nullable().optional(),
                dayLow: z.number().finite().nullable().optional(),
                dayOpen: z.number().finite().nullable().optional(),
                prevClose: z.number().finite().nullable().optional(),
                timestamp: z.number().finite().nullable().optional(),
              }),
            )
            .max(120),
          earnings: z
            .array(
              z.object({
                symbol: z.string().trim().min(1).max(12),
                date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                hour: z.string().max(8).nullable().optional(),
                quarter: z.number().int().min(1).max(4).nullable().optional(),
                year: z.number().int().min(2000).max(2100).nullable().optional(),
                epsEstimate: z.number().finite().nullable().optional(),
                epsActual: z.number().finite().nullable().optional(),
                revenueEstimate: z.number().finite().nullable().optional(),
                revenueActual: z.number().finite().nullable().optional(),
              }),
            )
            .max(2000),
          failures: z.array(z.string().max(300)).max(120).default([]),
        })
        .safeParse(payload);
      if (!parsed.success) {
        return { result: await fail("Finnhub 수집 결과 형식이 예상과 다릅니다.", null) };
      }

      const watch = await db.select().from(schema.watchlist);
      const defs = new Map<string, { labelKo: string; group: string }>(
        INSTRUMENTS.map((i) => [i.key, { labelKo: i.labelKo, group: i.group }]),
      );
      for (const w of watch) {
        if (!defs.has(w.ticker)) defs.set(w.ticker, { labelKo: w.ticker, group: "watchlist" });
      }
      const marketLabel = parsed.data.marketStatus
        ? parsed.data.marketStatus.isOpen
          ? "장중"
          : parsed.data.marketStatus.holiday
            ? `휴장 (${parsed.data.marketStatus.holiday})`
            : "장 마감"
        : null;

      let storedQuotes = 0;
      const rejected: string[] = [];
      for (const quote of parsed.data.quotes) {
        const def = defs.get(quote.symbol);
        if (!def) continue; // untracked symbols are dropped, never stored
        const instrument = INSTRUMENTS.find((i) => i.key === quote.symbol);
        if (
          instrument &&
          (quote.price < instrument.priceRange[0] || quote.price > instrument.priceRange[1])
        ) {
          rejected.push(
            `${quote.symbol} 가격 ${quote.price}이(가) 예상 범위 밖이라 다른 종목 매칭으로 판단해 제외`,
          );
          continue;
        }
        const existingRows = await db
          .select()
          .from(schema.quotes)
          .where(eq(schema.quotes.symbol, quote.symbol))
          .limit(1);
        const existing = existingRows[0];
        const row = {
          symbol: quote.symbol,
          labelKo: def.labelKo,
          groupName: def.group,
          name: existing?.name ?? null,
          price: quote.price,
          change: quote.change ?? null,
          changePercent: quote.changePercent ?? null,
          currency: "USD",
          marketStatus: marketLabel,
          asOf: quote.timestamp ? new Date(quote.timestamp * 1000).toISOString() : null,
          // Daily history stays with the finance channel; Finnhub's free
          // tier has no historical candles, so never wipe it here.
          historyJson: existing?.historyJson ?? null,
          fetchedAt: new Date(),
          lastError: null,
          source: "finnhub",
          dayOpen: quote.dayOpen ?? null,
          dayHigh: quote.dayHigh ?? null,
          dayLow: quote.dayLow ?? null,
          prevClose: quote.prevClose ?? null,
        };
        await db
          .insert(schema.quotes)
          .values(row)
          .onConflictDoUpdate({ target: schema.quotes.symbol, set: row });
        storedQuotes += 1;
      }

      // Earnings: vendor schedule, not IR-confirmed, so confirmed=false
      // and the EPS estimate is labeled as Finnhub's consensus. The id
      // matches the IR agent task's id, so an IR confirmation for the
      // same date replaces this row instead of duplicating it.
      const today = new Date().toISOString().slice(0, 10);
      const hourLabel = (hour: string | null | undefined) =>
        hour === "bmo" ? "장전 발표 예정" : hour === "amc" ? "장후 발표 예정" : hour === "dmh" ? "장중 발표 예정" : null;
      const earningsEvents: CalendarEventInput[] = parsed.data.earnings
        .filter((e) => e.date >= today)
        .map((e) => {
          const periodParts = [
            e.year && e.quarter ? `${e.year} 회계연도 ${e.quarter}분기` : null,
            hourLabel(e.hour),
            e.revenueEstimate !== null && e.revenueEstimate !== undefined
              ? `매출 예상 $${(e.revenueEstimate / 1e9).toFixed(2)}B (Finnhub)`
              : null,
            e.epsActual !== null && e.epsActual !== undefined ? `EPS 실제 ${e.epsActual}` : null,
          ].filter((part): part is string => part !== null);
          return {
            id: `earnings:${e.symbol}:${e.date}`,
            source: "finnhub",
            kind: "earnings",
            titleKo: `${e.symbol} 실적 발표`,
            eventDate: e.date,
            eventTimeEt: null,
            referencePeriod: periodParts.length > 0 ? periodParts.join(" · ") : null,
            confirmed: false,
            sourceUrl: "https://finnhub.io/pricing",
            consensusValue: e.epsEstimate ?? null,
            consensusNote:
              e.epsEstimate !== null && e.epsEstimate !== undefined
                ? "Finnhub EPS 예상 (비GAAP 컨센서스)"
                : null,
          };
        });
      // Keep the calendar readable: tracked symbols always, plus the
      // soonest market-wide rows. The full vendor list stays out.
      const trackedSymbols = new Set(["AAPL", "NVDA", "MSFT", ...watch.map((w) => w.ticker)]);
      const keptEarnings = [
        ...earningsEvents.filter((e) => trackedSymbols.has(e.id.split(":")[1] ?? "")),
        ...earningsEvents
          .filter((e) => !trackedSymbols.has(e.id.split(":")[1] ?? ""))
          .slice(0, 60),
      ];
      const { saved: savedEarnings } = await saveCalendarEvents(ctx, keptEarnings);

      const failures = [...parsed.data.failures, ...rejected];
      if (storedQuotes === 0) {
        return {
          result: await fail(
            `Finnhub 수집 실패: ${failures.join(", ") || "시세 없음"}`,
            parsed.data.httpStatus,
          ),
        };
      }
      await recordProviderOutcome(ctx, "finnhub", {
        endpoint,
        httpStatus: parsed.data.httpStatus,
        itemCount: storedQuotes + savedEarnings,
        error: null,
        startedAt,
      });
      await finishLatestOperationRun(ctx, ["quotes"], true, {
        summary: `Finnhub 시세 ${storedQuotes}종목, 실적 일정 ${savedEarnings}건 저장`,
        updated: storedQuotes + savedEarnings,
      });
      ctx.invalidateQueries();
      return {
        result: {
          provider: "finnhub",
          ok: true,
          skipped: false,
          httpStatus: parsed.data.httpStatus,
          itemCount: storedQuotes + savedEarnings,
          error: null,
          message:
            `Finnhub 시세 ${storedQuotes}종목, 실적 일정 ${savedEarnings}건을 저장했습니다.` +
            (failures.length > 0 ? ` 일부 실패: ${failures.join(", ")}` : ""),
        },
      };
    },
  }),

  refreshAllData: defineAction({
    description:
      "Refreshes every connected data provider (BLS, FRED and BEA through their Secure Vault connectors, Treasury, Federal Register, Federal Reserve RSS, market quotes, SEC EDGAR, and Congress.gov when a key is configured). Each provider succeeds or fails independently; failures keep last good data.",
    request: z.object({ force: z.boolean().default(true) }),
    response: z.object({ results: z.array(providerRunSchema), secOk: z.boolean() }),
    async handler(ctx, args) {
      const base: ProviderId[] = ["bls", "treasury", "fedreg", "fedrss", "quotes", "calendar"];
      const [results, sec] = await Promise.all([
        Promise.all([
          ...base.map((p) => runProvider(ctx, p, { force: args.force })),
          startConnectorRefresh(ctx, "fred"),
          startConnectorRefresh(ctx, "bea"),
          startConnectorRefresh(ctx, "congress"),
          startConnectorRefresh(ctx, "finnhub"),
        ]),
        refreshCompanies(ctx, [...COMPANIES], false),
      ]);
      ctx.invalidateQueries();
      return { results, secOk: sec.ok };
    },
  }),

  simulateFailure: defineAction({
    description:
      "Runs a mock HTTP 500 failure drill for one provider through the same logging/status path, proving stored data is retained and the error surfaces. Does not call the real source.",
    request: z.object({
      provider: z.enum(["bls", "fred", "treasury", "fedreg", "fedrss", "quotes", "bea", "congress", "calendar", "finnhub"]),
    }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      const result = await runProvider(ctx, args.provider, { force: true, mockFailure: true });
      ctx.invalidateQueries();
      return { result };
    },
  }),

  refreshNews: defineAction({
    description:
      "Starts the verified-news collection pipeline (discovery, claim-level verification, deduplication, Korean editing, quality audit) as a background agent task that writes results back through ingestNews. No article is created when there is no new fact.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx) {
      const result = await runNewsJob(ctx, "manual", { force: true });
      ctx.invalidateQueries();
      return { ok: result.ok, message: result.message };
    },
  }),

  ingestNews: defineAction({
    description:
      "Receives verified news events from the collection pipeline, deduplicates against stored events (event key, then title similarity), merges sources/claims, preserves change history, and stores the result.",
    request: z.object({
      runNote: z.string().max(1000).optional(),
      events: z
        .array(
          z.object({
            eventKey: z.string().trim().min(3).max(160),
            category: z.enum(NEWS_CATEGORIES),
            titleKo: z.string().trim().min(4).max(300),
            summaryKo: z.string().trim().min(10).max(4000),
            whatChanged: z.string().max(3000).optional(),
            whyItMatters: z.string().max(3000).optional(),
            marketReaction: z.string().max(2000).optional(),
            watchNext: z.string().max(2000).optional(),
            eventTime: z.string().max(40).optional(),
            importance: z.number().int().min(1).max(5),
            verificationLevel: z.enum(VERIFICATION_LEVELS),
            relatedSeries: z.array(z.string().max(80)).max(6).optional(),
            dataCheck: z.string().max(1500).optional(),
            updateNote: z.string().max(500).optional(),
            sources: z
              .array(
                z.object({
                  sourceName: z.string().trim().min(1).max(120),
                  title: z.string().max(400).optional(),
                  url: z.string().trim().min(8).max(1000),
                  publishedAt: z.string().max(40).optional(),
                  sourceType: z.enum(["official", "media", "specialist"]),
                  verificationLevel: z.enum(VERIFICATION_LEVELS),
                }),
              )
              .min(1)
              .max(12),
            claims: z
              .array(
                z.object({
                  claim: z.string().trim().min(3).max(600),
                  verificationLevel: z.enum(VERIFICATION_LEVELS),
                  sourceName: z.string().max(120).optional(),
                  sourceUrl: z.string().max(1000).optional(),
                }),
              )
              .max(20)
              .optional(),
          }),
        )
        .max(40),
    }),
    response: z.object({ inserted: z.number(), updated: z.number(), excluded: z.number(), total: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const recent = await db
        .select()
        .from(schema.newsEvents)
        .orderBy(desc(schema.newsEvents.updatedAt))
        .limit(300);
      let inserted = 0;
      let updated = 0;
      let excluded = 0;
      const verificationMix: Record<string, number> = {};
      for (const incoming of args.events) {
        const validSources = incoming.sources.filter((s) => /^https?:\/\//.test(s.url));
        if (validSources.length === 0) {
          excluded += 1; // no verifiable source link: excluded, counted
          continue;
        }
        // A corroboration claim needs at least two distinct sources on
        // record; otherwise the label would contradict the source list.
        const distinctSources = new Set(validSources.map((s) => s.sourceName.trim().toLowerCase()));
        const honestLevel =
          incoming.verificationLevel === "INDEPENDENTLY_CORROBORATED" && distinctSources.size < 2
            ? "SINGLE_SOURCE"
            : incoming.verificationLevel;
        verificationMix[honestLevel] = (verificationMix[honestLevel] ?? 0) + 1;
        let target =
          recent.find((r) => r.eventKey === incoming.eventKey) ??
          recent.find((r) => titleSimilarity(r.titleKo, incoming.titleKo) >= 0.72) ??
          null;
        const fields = {
          category: incoming.category,
          titleKo: incoming.titleKo,
          summaryKo: incoming.summaryKo,
          whatChanged: incoming.whatChanged ?? null,
          whyItMatters: incoming.whyItMatters ?? null,
          marketReaction: incoming.marketReaction ?? null,
          watchNext: incoming.watchNext ?? null,
          eventTime: incoming.eventTime ?? null,
          importance: incoming.importance,
          verificationLevel: honestLevel,
          relatedSeries: JSON.stringify(incoming.relatedSeries ?? []),
          dataCheck: incoming.dataCheck ?? null,
          updatedAt: now,
        };
        if (target) {
          await db.update(schema.newsEvents).set(fields).where(eq(schema.newsEvents.id, target.id));
          await db.insert(schema.newsUpdates).values({
            eventId: target.id,
            note: incoming.updateNote ?? "후속 수집에서 새로운 사실이 확인되어 게시물을 갱신했습니다.",
            changedAt: now,
          });
          updated += 1;
        } else {
          const insertedRows = await db
            .insert(schema.newsEvents)
            .values({ eventKey: incoming.eventKey, ...fields, firstSeenAt: now })
            .returning({ id: schema.newsEvents.id });
          const newId = insertedRows[0]?.id;
          if (!newId) continue;
          target = { ...(recent[0] as typeof schema.newsEvents.$inferSelect), id: newId, eventKey: incoming.eventKey };
          await db.insert(schema.newsUpdates).values({
            eventId: newId,
            note: incoming.updateNote ?? "최초 게시",
            changedAt: now,
          });
          inserted += 1;
        }
        const eventId = target.id;
        await db
          .insert(schema.newsSources)
          .values(
            validSources.map((s) => ({
              eventId,
              sourceName: s.sourceName,
              title: s.title ?? null,
              url: s.url,
              publishedAt: s.publishedAt ?? null,
              sourceType: s.sourceType,
              verificationLevel: s.verificationLevel,
            })),
          )
          .onConflictDoNothing();
        if (incoming.claims && incoming.claims.length > 0) {
          const existingClaims = await db
            .select({ claim: schema.newsClaims.claim })
            .from(schema.newsClaims)
            .where(eq(schema.newsClaims.eventId, eventId));
          const known = new Set(existingClaims.map((c) => c.claim));
          const fresh = incoming.claims.filter((c) => !known.has(c.claim));
          if (fresh.length > 0) {
            await db.insert(schema.newsClaims).values(
              fresh.map((c) => ({
                eventId,
                claim: c.claim,
                verificationLevel:
                  c.verificationLevel === "INDEPENDENTLY_CORROBORATED" && distinctSources.size < 2
                    ? "SINGLE_SOURCE"
                    : c.verificationLevel,
                sourceName: c.sourceName ?? null,
                sourceUrl: c.sourceUrl ?? null,
              })),
            );
          }
        }
        // Keep the in-memory dedup pool current within this batch.
        const poolIndex = recent.findIndex((r) => r.id === eventId);
        const poolRow = {
          id: eventId,
          eventKey: target.eventKey,
          titleKo: incoming.titleKo,
        } as typeof schema.newsEvents.$inferSelect;
        if (poolIndex >= 0) recent[poolIndex] = { ...recent[poolIndex], ...poolRow } as typeof schema.newsEvents.$inferSelect;
        else recent.unshift(poolRow);
      }
      await writeSettingValue(ctx, "news_last_ingest_at", now.toISOString());
      if (args.runNote) await writeSettingValue(ctx, "news_last_run_note", args.runNote);
      const all = await db.select({ id: schema.newsEvents.id }).from(schema.newsEvents);
      const startedRaw = await readSettingValue(ctx, "news_last_run_started_at");
      await db.insert(schema.newsRuns).values({
        startedAt: startedRaw ? new Date(startedRaw) : null,
        finishedAt: now,
        inserted,
        updated,
        excluded,
        totalAfter: all.length,
        verificationJson: JSON.stringify(verificationMix),
        runNote: args.runNote ?? null,
      });
      await finishLatestOperationRun(ctx, ["news"], true, {
        summary: inserted + updated === 0
          ? "새 사실이 없어 기사를 생성하지 않았습니다"
          : `뉴스 신규 ${inserted}건, 기존 사건 갱신 ${updated}건, 제외 ${excluded}건`,
        inserted, updated, excluded,
      });
      ctx.invalidateQueries();
      return { inserted, updated, excluded, total: all.length };
    },
  }),


  getQuoteSeries: defineAction({
    description:
      "Returns the full stored daily close history for one quote symbol (index ETF, sector ETF, macro ETF or watchlist ticker) for range/mode charting and download.",
    request: z.object({ symbol: z.string().min(1).max(12) }),
    response: z.object({
      symbol: z.string(),
      labelKo: z.string(),
      points: z.array(z.object({ date: z.string(), value: z.number() })),
    }),
    async handler(ctx, args) {
      const rows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.quotes)
        .where(eq(schema.quotes.symbol, args.symbol))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error("해당 시세를 찾을 수 없습니다.");
      return {
        symbol: row.symbol,
        labelKo: row.labelKo,
        points: parseHistory(row.historyJson).map((h) => ({ date: h.date, value: h.close })),
      };
    },
  }),

  getDataCatalog: defineAction({
    description:
      "Data-quality catalog for every tracked FRED/BEA/BLS/Treasury series: meaning, unit, frequency, seasonal adjustment, annualization, stored first/last observation, observation vs release vs collection dates, gaps, duplicates, revision behavior and official source. Computed from stored rows.",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          provider: z.string(),
          seriesId: z.string(),
          titleKo: z.string(),
          meaningKo: z.string(),
          unit: z.string(),
          frequency: z.string(),
          seasonal: z.string(),
          annualized: z.boolean(),
          tableRef: z.string().nullable(),
          sourceUrl: z.string(),
          count: z.number(),
          firstPeriod: z.string().nullable(),
          lastPeriod: z.string().nullable(),
          latestValue: z.number().nullable(),
          lastFetchedAt: z.string().nullable(),
          releaseCoverage: z.number(),
          latestReleaseDate: z.string().nullable(),
          gapCount: z.number(),
          maxGapDays: z.number().nullable(),
          duplicateCount: z.number(),
          revisionNote: z.string(),
          releaseNote: z.string(),
          domain: z.string(),
          domainKo: z.string(),
          duplicateNote: z.string().nullable(),
        }),
      ),
      beaChecks: z.object({
        seriesCount: z.number(),
        quarterlyCount: z.number(),
        monthlyCount: z.number(),
        annualPeriodRows: z.number(),
        duplicatePeriodRows: z.number(),
        units: z.array(z.string()),
        note: z.string(),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.indicatorObservations)
        .orderBy(schema.indicatorObservations.periodDate);
      const bySeries = new Map<string, typeof rows>();
      for (const row of rows) {
        const list = bySeries.get(row.seriesPk) ?? [];
        list.push(row);
        bySeries.set(row.seriesPk, list);
      }
      const gapThreshold = (frequency: string) =>
        frequency === "daily" ? 4 : frequency === "weekly" ? 10 : frequency === "quarterly" ? 110 : 40;
      const items = SERIES_CATALOG.map((def) => {
        const pk = seriesPk(def);
        const obs = bySeries.get(pk) ?? [];
        const meta = seriesMeta(def);
        let gapCount = 0;
        let maxGapDays: number | null = null;
        for (let i = 1; i < obs.length; i += 1) {
          const gap =
            (new Date(`${obs[i]?.periodDate}T00:00:00Z`).getTime() -
              new Date(`${obs[i - 1]?.periodDate}T00:00:00Z`).getTime()) /
            86400000;
          if (maxGapDays === null || gap > maxGapDays) maxGapDays = gap;
          if (gap > gapThreshold(def.frequency)) gapCount += 1;
        }
        const distinctPeriods = new Set(obs.map((o) => o.periodDate)).size;
        const releaseRows = obs.filter((o) => o.releaseDate);
        return {
          id: pk,
          provider: def.provider,
          seriesId: def.seriesId,
          titleKo: def.titleKo,
          meaningKo: meta.meaningKo,
          unit: def.unit,
          frequency: def.frequency,
          seasonal: def.seasonal,
          annualized: meta.annualized,
          tableRef: meta.tableRef,
          sourceUrl: def.sourceUrl,
          count: obs.length,
          firstPeriod: obs[0]?.periodLabel ?? null,
          lastPeriod: obs[obs.length - 1]?.periodLabel ?? null,
          latestValue: obs[obs.length - 1]?.value ?? null,
          lastFetchedAt:
            obs.length > 0
              ? new Date(Math.max(...obs.map((o) => o.fetchedAt.getTime()))).toISOString()
              : null,
          releaseCoverage: obs.length > 0 ? releaseRows.length / obs.length : 0,
          latestReleaseDate: releaseRows[releaseRows.length - 1]?.releaseDate ?? null,
          gapCount,
          maxGapDays,
          duplicateCount: obs.length - distinctPeriods,
          revisionNote: meta.revisionNote,
          releaseNote: meta.releaseNote,
          ...seriesDomain(def),
        };
      });
      const beaDefs = SERIES_CATALOG.filter((d) => d.provider === "bea");
      const beaRows = rows.filter((r) => r.seriesPk.startsWith("bea:"));
      return {
        items,
        beaChecks: {
          seriesCount: beaDefs.length,
          quarterlyCount: beaDefs.filter((d) => d.frequency === "quarterly").length,
          monthlyCount: beaDefs.filter((d) => d.frequency === "monthly").length,
          annualPeriodRows: beaRows.filter((r) => /^\d{4}$/.test(r.periodLabel)).length,
          duplicatePeriodRows: items
            .filter((i) => i.provider === "bea")
            .reduce((sum, i) => sum + i.duplicateCount, 0),
          units: [...new Set(beaDefs.map((d) => d.unit))],
          note: "수집은 표별 빈도(Q/M)를 지정해 호출하고 연간 기간 행은 저장 단계에서 제외합니다. 같은 기간에 서로 다른 값이 중복 수집되면 해당 시리즈 저장을 거부하고 실패로 기록합니다. 단위가 다른 시리즈는 카탈로그에서 분리해 표시하며 한 차트에 섞을 때는 이중축과 정렬 기준을 명시합니다.",
        },
      };
    },
  }),

  getAnalysis: defineAction({
    description:
      "Computed economic analysis from stored observations: GDP growth with BEA contributions and their sum check, personal income/PCE changes, PCE/core PCE inflation (YoY and 3-month annualized), nominal vs real yields with a clearly qualified breakeven comparison, the Treasury yield curve (latest common date, 1 month and 1 year ago), credit spreads with history percentile, and liquidity/stress components. Every figure carries its formula and source series.",
    request: z.object({}),
    response: z.object({
      gdp: z.object({
        period: z.string().nullable(),
        growth: z.number().nullable(),
        contributions: z.array(z.object({ id: z.string(), label: z.string(), value: z.number().nullable() })),
        detail: z.array(z.object({ id: z.string(), label: z.string(), value: z.number().nullable() })),
        contributionSum: z.number().nullable(),
        sumDiff: z.number().nullable(),
        investment: z.number().nullable(),
        detailSum: z.number().nullable(),
        detailDiff: z.number().nullable(),
        formula: z.string(),
      }),
      income: z.object({
        period: z.string().nullable(),
        personalIncomeMoM: z.number().nullable(),
        personalIncome3mAnn: z.number().nullable(),
        disposableMoM: z.number().nullable(),
        pceMoM: z.number().nullable(),
        pce3mAnn: z.number().nullable(),
        savingRate: z.number().nullable(),
        savingRatePrev: z.number().nullable(),
        formula: z.string(),
      }),
      inflation: z.object({
        period: z.string().nullable(),
        pceYoY: z.number().nullable(),
        pce3mAnn: z.number().nullable(),
        coreYoY: z.number().nullable(),
        core3mAnn: z.number().nullable(),
        cpiPeriod: z.string().nullable(),
        cpiYoY: z.number().nullable(),
        coreCpiYoY: z.number().nullable(),
        formula: z.string(),
      }),
      rates: z.object({
        date: z.string().nullable(),
        nominal10: z.number().nullable(),
        real10: z.number().nullable(),
        breakeven: z.number().nullable(),
        identityDiff: z.number().nullable(),
        decompositionDate: z.string().nullable(),
        nominalDate: z.string().nullable(),
        realDate: z.string().nullable(),
        breakevenDate: z.string().nullable(),
        curve1mDate: z.string().nullable(),
        curve1yDate: z.string().nullable(),
        curve: z.array(z.object({ maturity: z.string(), years: z.number(), value: z.number().nullable() })),
        curve1mAgo: z.array(z.object({ maturity: z.string(), years: z.number(), value: z.number().nullable() })),
        curve1yAgo: z.array(z.object({ maturity: z.string(), years: z.number(), value: z.number().nullable() })),
        spread10y2y: z.number().nullable(),
        spread10y3m: z.number().nullable(),
        formula: z.string(),
      }),
      credit: z.object({
        date: z.string().nullable(),
        hy: z.number().nullable(),
        hyChange1m: z.number().nullable(),
        hyPercentile: z.number().nullable(),
        hySampleCount: z.number(),
        hyStartDate: z.string().nullable(),
        hyEndDate: z.string().nullable(),
        ig: z.number().nullable(),
        igDate: z.string().nullable(),
        igChange1m: z.number().nullable(),
        igPercentile: z.number().nullable(),
        igSampleCount: z.number(),
        igStartDate: z.string().nullable(),
        igEndDate: z.string().nullable(),
        longTerm: z.array(
          z.object({
            id: z.string(),
            labelKo: z.string(),
            unit: z.string(),
            value: z.number().nullable(),
            date: z.string().nullable(),
            percentile: z.number().nullable(),
            sampleCount: z.number(),
            startDate: z.string().nullable(),
            note: z.string(),
          }),
        ),
        formula: z.string(),
      }),
      liquidity: z.object({
        walclTrillion: z.number().nullable(),
        walclChange4wPct: z.number().nullable(),
        m2YoY: z.number().nullable(),
        nfci: z.number().nullable(),
        stlfsi: z.number().nullable(),
        vix: z.number().nullable(),
        formula: z.string(),
      }),
    }),
    async handler(ctx) {
      const obs = await loadObservationMap(ctx);
      const get = (id: string) => obs.get(id);
      const contributionDefs: [string, string][] = [
        ["bea:GDP_CONTRIB_PCE_Q", "개인소비"],
        ["bea:GDP_CONTRIB_INVEST_Q", "민간 국내투자"],
        ["bea:GDP_CONTRIB_NETEXPORT_Q", "순수출"],
        ["bea:GDP_CONTRIB_GOV_Q", "정부"],
      ];
      const detailDefs: [string, string][] = [
        ["bea:GDP_CONTRIB_STRUCTURES_Q", "비주거 구조물"],
        ["bea:GDP_CONTRIB_EQUIP_Q", "설비투자"],
        ["bea:GDP_CONTRIB_IP_Q", "지식재산생산물"],
        ["bea:GDP_CONTRIB_RESIDENTIAL_Q", "주거투자"],
        ["bea:GDP_CONTRIB_INVENTORY_Q", "재고 변화"],
      ];
      const gdpLatest = latestOf(get("bea:GDP_GROWTH_Q"));
      const valueAtGdpPeriod = (id: string) =>
        gdpLatest ? ((get(id) ?? []).find((point) => point.date === gdpLatest.date)?.value ?? null) : null;
      const contributions = contributionDefs.map(([id, label]) => ({
        id,
        label,
        value: valueAtGdpPeriod(id),
      }));
      const detail = detailDefs.map(([id, label]) => ({ id, label, value: valueAtGdpPeriod(id) }));
      const contributionSum = contributions.every((c) => c.value !== null)
        ? contributions.reduce((sum, c) => sum + (c.value ?? 0), 0)
        : null;
      const investment = valueAtGdpPeriod("bea:GDP_CONTRIB_INVEST_Q");
      const detailSum = detail.every((c) => c.value !== null)
        ? detail.reduce((sum, c) => sum + (c.value ?? 0), 0)
        : null;

      const maturities: [string, string, number][] = [
        ["fred:DGS3MO", "3개월", 0.25],
        ["fred:DGS1", "1년", 1],
        ["fred:DGS2", "2년", 2],
        ["fred:DGS5", "5년", 5],
        ["fred:DGS7", "7년", 7],
        ["fred:DGS10", "10년", 10],
        ["fred:DGS20", "20년", 20],
        ["fred:DGS30", "30년", 30],
      ];
      // Latest date on which every maturity has an observation, so the
      // curve is one day's curve — not a mix of different days.
      const dateSets = maturities.map(([id]) => new Set((get(id) ?? []).map((point) => point.date)));
      const commonDates = [...(dateSets[0] ?? new Set<string>())]
        .filter((date) => dateSets.every((set) => set.has(date)))
        .sort();
      const curveDate = commonDates[commonDates.length - 1] ?? null;
      const curveAt = (target: string | null) =>
        maturities.map(([id, maturity, years]) => ({
          maturity,
          years,
          value: target
            ? ((get(id) ?? []).find((point) => point.date === target)?.value ?? null)
            : null,
        }));
      const commonDateAtOrBefore = (target: string | null) =>
        target ? ([...commonDates].reverse().find((date) => date <= target) ?? null) : null;
      const curve1mDate = commonDateAtOrBefore(curveDate ? shiftDate(curveDate, -1) : null);
      const curve1yDate = commonDateAtOrBefore(curveDate ? shiftDate(curveDate, -12) : null);

      const nominalPoints = get("fred:DGS10") ?? [];
      const realPoints = get("fred:DFII10") ?? [];
      const breakevenPoints = get("fred:T10YIE") ?? [];
      const realDates = new Set(realPoints.map((point) => point.date));
      const breakevenDates = new Set(breakevenPoints.map((point) => point.date));
      const decompositionDate =
        nominalPoints
          .map((point) => point.date)
          .filter((date) => realDates.has(date) && breakevenDates.has(date))
          .sort()
          .at(-1) ?? null;
      const atDate = (points: ObsPoint[]) =>
        decompositionDate
          ? (points.find((point) => point.date === decompositionDate)?.value ?? null)
          : null;
      const nominal10 = atDate(nominalPoints);
      const real10 = atDate(realPoints);
      const breakeven = atDate(breakevenPoints);

      const hyPoints = get("fred:BAMLH0A0HYM2");
      const igPoints = get("fred:BAMLC0A0CM");
      const spreadChange1m = (points: ObsPoint[] | undefined): number | null => {
        const latest = latestOf(points);
        if (!latest) return null;
        const base = nearestBefore(points, shiftDate(latest.date, -1));
        return base ? latest.value - base.value : null;
      };

      const hyMeta = percentileMeta(hyPoints);
      const igMeta = percentileMeta(igPoints);
      const walcl = get("fred:WALCL");
      return {
        gdp: {
          period: gdpLatest?.label ?? null,
          growth: gdpLatest?.value ?? null,
          contributions,
          detail,
          contributionSum,
          sumDiff:
            contributionSum !== null && gdpLatest ? contributionSum - gdpLatest.value : null,
          investment,
          detailSum,
          detailDiff: detailSum !== null && investment !== null ? detailSum - investment : null,
          formula:
            "BEA 표 1.1.1 성장률(%)과 표 1.1.2 기여도(%p, 연율)를 같은 분기로 대조합니다. 민간 국내투자 세부 항목은 비주거 구조물(10행)·설비(11행)·지식재산생산물(12행)·주거(13행)·재고 변화(14행)이며, 세부 합계와 민간 국내투자 총계(7행)의 차이를 그대로 표시합니다.",
        },
        income: {
          period: latestOf(get("bea:PERSONAL_INCOME_M"))?.label ?? null,
          personalIncomeMoM: pct(
            latestOf(get("bea:PERSONAL_INCOME_M"))?.value ?? null,
            backOf(get("bea:PERSONAL_INCOME_M"), 1)?.value ?? null,
          ),
          personalIncome3mAnn: ann3m(get("bea:PERSONAL_INCOME_M")),
          disposableMoM: pct(
            latestOf(get("bea:DISPOSABLE_INCOME_M"))?.value ?? null,
            backOf(get("bea:DISPOSABLE_INCOME_M"), 1)?.value ?? null,
          ),
          pceMoM: pct(
            latestOf(get("bea:PCE_LEVEL_M"))?.value ?? null,
            backOf(get("bea:PCE_LEVEL_M"), 1)?.value ?? null,
          ),
          pce3mAnn: ann3m(get("bea:PCE_LEVEL_M")),
          savingRate: latestOf(get("bea:SAVING_RATE_M"))?.value ?? null,
          savingRatePrev: backOf(get("bea:SAVING_RATE_M"), 1)?.value ?? null,
          formula:
            "전월비는 수준(연율 환산 명목)의 전월 대비 변화율, 3개월 연율은 ((x_t/x_{t-3})^4−1)×100입니다. 저축률은 BEA 발표값 그대로입니다.",
        },
        inflation: {
          period: latestOf(get("bea:PCE_PRICE_M"))?.label ?? null,
          pceYoY: yoyOf(get("bea:PCE_PRICE_M"), 12),
          pce3mAnn: ann3m(get("bea:PCE_PRICE_M")),
          coreYoY: yoyOf(get("bea:CORE_PCE_PRICE_M"), 12),
          core3mAnn: ann3m(get("bea:CORE_PCE_PRICE_M")),
          cpiPeriod: latestOf(get("bls:CUSR0000SA0"))?.label ?? null,
          cpiYoY: yoyOf(get("bls:CUSR0000SA0"), 12),
          coreCpiYoY: yoyOf(get("bls:CUSR0000SA0L1E"), 12),
          formula:
            "전년동월비는 가격지수에서 (x_t/x_{t-12}−1)×100, 3개월 연율은 ((x_t/x_{t-3})^4−1)×100으로 계산합니다. 지수 수준 자체는 상승률이 아닙니다.",
        },
        rates: {
          date: curveDate,
          nominal10,
          real10,
          breakeven,
          identityDiff:
            nominal10 !== null && real10 !== null && breakeven !== null
              ? nominal10 - real10 - breakeven
              : null,
          decompositionDate,
          nominalDate: decompositionDate,
          realDate: decompositionDate,
          breakevenDate: decompositionDate,
          curve1mDate,
          curve1yDate,
          curve: curveAt(curveDate),
          curve1mAgo: curveAt(curve1mDate),
          curve1yAgo: curveAt(curve1yDate),
          spread10y2y: latestOf(get("fred:T10Y2Y"))?.value ?? null,
          spread10y3m: latestOf(get("fred:T10Y3M"))?.value ?? null,
          formula:
            "T10YIE는 FRED가 명목 10년물(DGS10)에서 실질 10년물(DFII10)을 빼 산출한 손익분기 인플레이션입니다. 세 시리즈의 공통 관측일 값만 비교하며, 표시 자리수와 산출·반올림 방식 때문에 생기는 작은 차이를 엄밀한 경제 항등식의 오차로 단정하지 않습니다. 수익률곡선은 전 만기가 관측된 공통일만 사용합니다.",
        },
        credit: {
          date: latestOf(hyPoints)?.date ?? null,
          hy: latestOf(hyPoints)?.value ?? null,
          hyChange1m: spreadChange1m(hyPoints),
          hyPercentile: percentileOf(hyPoints),
          hySampleCount: hyMeta.sampleCount,
          hyStartDate: hyMeta.startDate,
          hyEndDate: hyMeta.endDate,
          ig: latestOf(igPoints)?.value ?? null,
          igDate: latestOf(igPoints)?.date ?? null,
          igChange1m: spreadChange1m(igPoints),
          igPercentile: percentileOf(igPoints),
          igSampleCount: igMeta.sampleCount,
          igStartDate: igMeta.startDate,
          igEndDate: igMeta.endDate,
          longTerm: [
            ["fred:BAA10Y", "Baa-국채10년 스프레드 (일별)", "%p", "무디스 Baa 수익률 − 국채 10년물. 1986년 이후. ICE OAS와 산출 방식이 달라 병합하지 않습니다."],
            ["fred:BAA10YM", "Baa-국채10년 스프레드 (월별)", "%p", "같은 개념의 월별 시리즈. 1953년 이후라 2008년 금융위기 등 장기 국면 비교에 씁니다."],
            ["fred:NFCI", "금융여건지수 NFCI", "지수", "105개 지표 주성분. 1971년 이후, 0보다 크면 평균보다 긴축적입니다."],
            ["fred:NFCICREDIT", "NFCI 신용 하위지수", "지수", "신용시장 성분만 분리한 하위지수입니다."],
            ["fred:NFCIRISK", "NFCI 위험 하위지수", "지수", "변동성·위험선호 성분입니다."],
            ["fred:NFCILEVERAGE", "NFCI 레버리지 하위지수", "지수", "부채·레버리지 성분입니다."],
            ["fred:ANFCI", "조정 NFCI (ANFCI)", "지수", "경기·인플레이션 요인을 제거한 조정 지수입니다. NFCI와 구분합니다."],
          ].map(([id, labelKo, unit, note]) => {
            const points = get(id as string);
            const meta = percentileMeta(points);
            return {
              id: id as string,
              labelKo: labelKo as string,
              unit: unit as string,
              value: latestOf(points)?.value ?? null,
              date: latestOf(points)?.date ?? null,
              percentile: percentileOf(points),
              sampleCount: meta.sampleCount,
              startDate: meta.startDate,
              note: note as string,
            };
          }),
          formula:
            "스프레드 수준(%p)과 1개월 변화(%p)를 구분합니다. ICE BofA OAS는 FRED에서 최근 약 3년만 공개되므로 그 백분위는 짧은 표본 기준입니다. 장기 신용 비교는 Baa 스프레드(1953년~)·NFCI(1971년~) 등 실제 확보 지표로 하며, 서로 다른 지표를 하나의 시계열로 병합하지 않습니다. 백분위는 각 시리즈의 저장 관측 전체를 표본으로 현재값 이하 비율 × 100입니다.",
        },
        liquidity: {
          walclTrillion: latestOf(walcl) ? (latestOf(walcl)?.value ?? 0) / 1e6 : null,
          walclChange4wPct: pct(latestOf(walcl)?.value ?? null, backOf(walcl, 4)?.value ?? null),
          m2YoY: yoyOf(get("fred:M2SL"), 12),
          nfci: latestOf(get("fred:NFCI"))?.value ?? null,
          stlfsi: latestOf(get("fred:STLFSI4"))?.value ?? null,
          vix: latestOf(get("fred:VIXCLS"))?.value ?? null,
          formula:
            "연준 총자산은 백만 달러 원본을 조 달러로 환산하고 4주 변화율을 계산합니다. NFCI·STLFSI는 0이 정상 수준이며 양수일수록 긴축·스트레스가 큽니다. 임의의 합성지수는 만들지 않고 구성요소를 각각 표시합니다.",
        },
      };
    },
  }),

  setNewsState: defineAction({
    description: "Marks a news event read/unread or bookmarked/unbookmarked; state persists across reopen.",
    request: z.object({
      eventId: z.number().int().positive(),
      read: z.boolean().optional(),
      bookmarked: z.boolean().optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const existing = await db
        .select()
        .from(schema.userState)
        .where(eq(schema.userState.eventId, args.eventId))
        .limit(1);
      const next = {
        eventId: args.eventId,
        read: args.read ?? existing[0]?.read ?? false,
        bookmarked: args.bookmarked ?? existing[0]?.bookmarked ?? false,
        updatedAt: now,
      };
      await db
        .insert(schema.userState)
        .values(next)
        .onConflictDoUpdate({ target: schema.userState.eventId, set: next });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addWatch: defineAction({
    description: "Adds a ticker to the watchlist and fetches its quote immediately.",
    request: z.object({
      ticker: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9.\-]{0,9}$/, "티커 형식이 아닙니다."),
    }),
    response: z.object({ ok: z.boolean(), result: providerRunSchema }),
    async handler(ctx, args) {
      await ctx
        .db<typeof schema>()
        .insert(schema.watchlist)
        .values({ ticker: args.ticker, addedAt: new Date() })
        .onConflictDoNothing();
      const result = await runProvider(ctx, "quotes", { force: true });
      // Finnhub price + earnings for the new ticker arrive via its
      // connector task; the finance channel above filled the history.
      await startConnectorRefresh(ctx, "finnhub");
      ctx.invalidateQueries();
      return { ok: result.ok, result };
    },
  }),

  removeWatch: defineAction({
    description: "Removes a ticker from the watchlist and deletes its stored quote row.",
    request: z.object({ ticker: z.string().trim().min(1).max(12) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.watchlist).where(eq(schema.watchlist.ticker, args.ticker));
      if (!INSTRUMENTS.some((i) => i.key === args.ticker)) {
        await db.delete(schema.quotes).where(eq(schema.quotes.symbol, args.ticker));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  ingestCongressData: defineAction({
    description:
      "Receives bills and committee meetings collected through the custom.congress-gov Secure Vault connector as a base64 JSON file, derives each bill's legislative stage from its full action list, stores bills, hearing calendar entries, and records the provider outcome. Contains no credentials.",
    request: z.object({ payloadBase64: z.string().min(2).max(16_000_000) }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const endpoint = "https://api.congress.gov/v3/bill (custom.congress-gov 커넥터)";
      const statusRows = await db
        .select()
        .from(schema.providerStatus)
        .where(eq(schema.providerStatus.provider, "congress"))
        .limit(1);
      const startedAt = statusRows[0]?.lastAttemptAt ?? new Date();
      const fail = async (error: string, httpStatus: number | null) => {
        await recordProviderOutcome(ctx, "congress", {
          endpoint, httpStatus, itemCount: null, error, startedAt,
        });
        await finishLatestOperationRun(ctx, ["politics"], false, {
          summary: "Congress.gov 수집 실패 (기존 법안 유지)", error,
        });
        ctx.invalidateQueries();
        return {
          result: {
            provider: "congress", ok: false, skipped: false, httpStatus,
            itemCount: null, error, message: null,
          } as ProviderRunResult,
        };
      };
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(args.payloadBase64, "base64").toString("utf8"));
      } catch {
        return fail("Congress.gov 수집 결과 파일을 읽지 못했습니다.", null);
      }
      const parsed = z
        .object({
          httpStatus: z.number().nullable(),
          bills: z
            .array(
              z.object({
                congress: z.number().int(),
                type: z.string().max(10),
                number: z.string().max(12),
                title: z.string().max(1200).nullable(),
                introducedDate: z.string().max(20).nullable().optional(),
                originChamber: z.string().max(30).nullable().optional(),
                updateDate: z.string().max(40).nullable().optional(),
                latestAction: z
                  .object({ actionDate: z.string().max(20).nullable().optional(), text: z.string().max(1000).nullable().optional() })
                  .nullable()
                  .optional(),
                sponsors: z
                  .array(z.object({
                    name: z.string().max(160).nullable().optional(),
                    party: z.string().max(10).nullable().optional(),
                    state: z.string().max(10).nullable().optional(),
                  }))
                  .max(10)
                  .default([]),
                committees: z
                  .array(z.object({ name: z.string().max(200).nullable().optional(), chamber: z.string().max(30).nullable().optional() }))
                  .max(30)
                  .default([]),
                policyArea: z.string().max(120).nullable().optional(),
                cosponsorsCount: z.number().int().nullable().optional(),
                laws: z.array(z.unknown()).max(10).default([]),
                actions: z
                  .array(z.object({
                    actionDate: z.string().max(20).nullable().optional(),
                    text: z.string().max(1000).nullable().optional(),
                    type: z.string().max(60).nullable().optional(),
                  }))
                  .max(120)
                  .default([]),
              }),
            )
            .max(80),
          meetings: z
            .array(
              z.object({
                eventId: z.string().max(20),
                chamber: z.string().max(20).nullable().optional(),
                title: z.string().max(6000).nullable().optional(),
                date: z.string().max(40).nullable().optional(),
                meetingType: z.string().max(60).nullable().optional(),
                committeeName: z.string().max(240).nullable().optional(),
                url: z.string().max(500),
              }),
            )
            .max(80)
            .default([]),
          errors: z.array(z.string().max(300)).max(80).default([]),
        })
        .safeParse(payload);
      if (!parsed.success) return fail("Congress.gov 수집 결과 형식이 예상과 다릅니다.", null);
      const now = new Date();
      const statements: BatchItem<"sqlite">[] = [];
      let billCount = 0;
      for (const bill of parsed.data.bills) {
        if (!bill.title) continue;
        const id = `${bill.congress}-${bill.type.toLowerCase()}-${bill.number}`;
        const stage = deriveBillStage(bill.actions, bill.laws, bill.originChamber ?? null);
        const sponsor = bill.sponsors[0];
        const row = {
          id,
          congress: bill.congress,
          type: bill.type,
          number: bill.number,
          title: bill.title,
          introducedDate: bill.introducedDate ?? null,
          originChamber: bill.originChamber ?? null,
          sponsorName: sponsor?.name ?? null,
          sponsorParty: sponsor?.party ?? null,
          sponsorState: sponsor?.state ?? null,
          committeesJson: JSON.stringify(bill.committees),
          policyArea: bill.policyArea ?? null,
          cosponsorsCount: bill.cosponsorsCount ?? null,
          latestActionDate: bill.latestAction?.actionDate ?? null,
          latestActionText: bill.latestAction?.text ?? null,
          stage,
          actionsJson: JSON.stringify(bill.actions.slice(0, 40)),
          lawsJson: JSON.stringify(bill.laws),
          url: billUrl(bill.congress, bill.type, bill.number),
          updateDate: bill.updateDate ?? null,
          fetchedAt: now,
        };
        statements.push(
          db.insert(schema.bills).values(row).onConflictDoUpdate({ target: schema.bills.id, set: row }),
        );
        // Keep the policy-event mirror so existing filters keep working.
        statements.push(
          db
            .insert(schema.policyEvents)
            .values({
              provider: "congress",
              externalId: id,
              kind: "bill",
              title: `${bill.type} ${bill.number}: ${bill.title}`,
              summary: bill.latestAction?.text
                ? `[입법 단계: ${BILL_STAGE_LABELS[stage]}] ${bill.latestAction.text}`
                : null,
              agency: bill.originChamber ?? null,
              publishedAt: bill.latestAction?.actionDate ?? bill.updateDate ?? null,
              effectiveDate: null,
              commentCloseDate: null,
              url: row.url,
              fetchedAt: now,
            })
            .onConflictDoUpdate({
              target: [schema.policyEvents.provider, schema.policyEvents.externalId],
              set: {
                title: sql`excluded.title`,
                summary: sql`excluded.summary`,
                publishedAt: sql`excluded.published_at`,
                fetchedAt: now,
              },
            }),
        );
        billCount += 1;
      }
      const [firstStmt, ...restStmts] = statements;
      if (firstStmt) await db.batch([firstStmt, ...restStmts]);
      // Committee meetings -> political calendar (date is UTC ISO).
      const hearingEvents: CalendarEventInput[] = [];
      for (const meeting of parsed.data.meetings) {
        if (!meeting.date || !meeting.title) continue;
        const instant = new Date(meeting.date);
        if (Number.isNaN(instant.getTime())) continue;
        const etParts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/New_York",
          year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hour12: false,
        }).formatToParts(instant);
        const get = (t: string) => etParts.find((p) => p.type === t)?.value ?? "";
        hearingEvents.push({
          id: `congress:meeting:${meeting.eventId}`,
          source: "congress",
          kind: "hearing",
          titleKo: `의회 ${meeting.chamber === "Senate" ? "상원" : "하원"} ${meeting.meetingType ?? "회의"}: ${meeting.title}`,
          titleEn: meeting.title,
          eventDate: `${get("year")}-${get("month")}-${get("day")}`,
          eventTimeEt: `${get("hour")}:${get("minute")}`,
          referencePeriod: meeting.committeeName ?? null,
          confirmed: true,
          sourceUrl: meeting.url,
        });
      }
      if (hearingEvents.length > 0) await saveCalendarEvents(ctx, hearingEvents);
      if (billCount === 0) {
        return fail(
          `Congress.gov 수집 실패: ${parsed.data.errors.join(", ") || "법안 없음"}`,
          parsed.data.httpStatus,
        );
      }
      await recordProviderOutcome(ctx, "congress", {
        endpoint,
        httpStatus: parsed.data.httpStatus,
        itemCount: billCount,
        error: null,
        startedAt,
      });
      await finishLatestOperationRun(ctx, ["politics"], true, {
        summary: `Congress.gov 법안 ${billCount}건 저장`, updated: billCount,
      });
      ctx.invalidateQueries();
      return {
        result: {
          provider: "congress", ok: true, skipped: false,
          httpStatus: parsed.data.httpStatus, itemCount: billCount, error: null,
          message: parsed.data.errors.length
            ? `일부 상세 수집 실패 ${parsed.data.errors.length}건 (법안 ${billCount}건 저장됨)`
            : null,
        } as ProviderRunResult,
      };
    },
  }),

  getBills: defineAction({
    description:
      "Lists stored Congress.gov bills with sponsor, committees, policy area, latest action and derived legislative stage, plus related Federal Register documents and politics news matched by bill number and title keywords.",
    request: z.object({
      stage: z.string().max(30).default("all"),
      query: z.string().max(120).default(""),
    }),
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          title: z.string(),
          introducedDate: z.string().nullable(),
          originChamber: z.string().nullable(),
          sponsorName: z.string().nullable(),
          sponsorParty: z.string().nullable(),
          sponsorState: z.string().nullable(),
          committees: z.array(z.object({ name: z.string().nullable(), chamber: z.string().nullable() })),
          policyArea: z.string().nullable(),
          cosponsorsCount: z.number().nullable(),
          latestActionDate: z.string().nullable(),
          latestActionText: z.string().nullable(),
          stage: z.string(),
          stageLabel: z.string(),
          actions: z.array(z.object({ actionDate: z.string().nullable(), text: z.string().nullable() })),
          url: z.string(),
          relatedPolicy: z.array(z.object({ title: z.string(), url: z.string(), kind: z.string() })),
          relatedNews: z.array(z.object({ id: z.number(), titleKo: z.string() })),
        }),
      ),
      total: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [rows, policyRows, newsRows] = await Promise.all([
        db.select().from(schema.bills).orderBy(desc(schema.bills.latestActionDate)).limit(120),
        db
          .select()
          .from(schema.policyEvents)
          .where(eq(schema.policyEvents.provider, "fedreg"))
          .orderBy(desc(schema.policyEvents.publishedAt))
          .limit(120),
        db
          .select({ id: schema.newsEvents.id, titleKo: schema.newsEvents.titleKo, summaryKo: schema.newsEvents.summaryKo })
          .from(schema.newsEvents)
          .orderBy(desc(schema.newsEvents.updatedAt))
          .limit(120),
      ]);
      const q = args.query.trim().toLowerCase();
      const filtered = rows.filter(
        (r) =>
          (args.stage === "all" || r.stage === args.stage) &&
          (q === "" ||
            `${r.type} ${r.number} ${r.title} ${r.sponsorName ?? ""} ${r.policyArea ?? ""}`
              .toLowerCase()
              .includes(q)),
      );
      const items = filtered.slice(0, 60).map((r) => {
        const keywords = new Set(
          r.title.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w.length >= 5),
        );
        const billRef = `${r.type === "HR" ? "h.r." : r.type === "S" ? "s." : r.type.toLowerCase()} ${r.number}`;
        const relatedPolicy = policyRows
          .filter((p) => {
            const hay = p.title.toLowerCase();
            return hay.includes(billRef) || [...keywords].filter((w) => hay.includes(w)).length >= 3;
          })
          .slice(0, 3)
          .map((p) => ({ title: p.title, url: p.url, kind: p.kind }));
        const relatedNews = newsRows
          .filter((n) => {
            const hay = `${n.titleKo} ${n.summaryKo}`.toLowerCase();
            return hay.includes(billRef) || hay.includes(`${r.type.toLowerCase()} ${r.number}`);
          })
          .slice(0, 3)
          .map((n) => ({ id: n.id, titleKo: n.titleKo }));
        const parseJson = <T,>(json: string | null, fallback: T): T => {
          try {
            return json ? (JSON.parse(json) as T) : fallback;
          } catch {
            return fallback;
          }
        };
        return {
          id: r.id,
          label: `${r.type} ${r.number}`,
          title: r.title,
          introducedDate: r.introducedDate,
          originChamber: r.originChamber,
          sponsorName: r.sponsorName,
          sponsorParty: r.sponsorParty,
          sponsorState: r.sponsorState,
          committees: parseJson<{ name: string | null; chamber: string | null }[]>(r.committeesJson, []),
          policyArea: r.policyArea,
          cosponsorsCount: r.cosponsorsCount,
          latestActionDate: r.latestActionDate,
          latestActionText: r.latestActionText,
          stage: r.stage,
          stageLabel: BILL_STAGE_LABELS[r.stage as keyof typeof BILL_STAGE_LABELS] ?? r.stage,
          actions: parseJson<{ actionDate: string | null; text: string | null }[]>(r.actionsJson, [])
            .slice(0, 12)
            .map((a) => ({ actionDate: a.actionDate ?? null, text: a.text ?? null })),
          url: r.url,
          relatedPolicy,
          relatedNews,
        };
      });
      return { items, total: filtered.length };
    },
  }),

  ingestVintages: defineAction({
    description:
      "Receives ALFRED vintage history collected through the custom.fred connector (output_type=1 real-time periods) as a base64 JSON file and stores every vintage of every period, so first-release and revised values stay distinguishable.",
    request: z.object({
      payloadBase64: z.string().min(2).max(64_000_000),
      backfillJob: z.string().max(40).nullable().optional(),
      chunkLabel: z.string().max(80).nullable().optional(),
    }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const endpoint = "https://api.stlouisfed.org/fred/series/observations?output_type=1 (ALFRED 빈티지, custom.fred 커넥터)";
      const startedAt = new Date();
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(args.payloadBase64, "base64").toString("utf8"));
      } catch {
        return {
          result: { provider: "fred", ok: false, skipped: false, httpStatus: null, itemCount: null, error: "빈티지 수집 결과 파일을 읽지 못했습니다.", message: null } as ProviderRunResult,
        };
      }
      const parsed = z
        .object({
          httpStatus: z.number().nullable(),
          series: z
            .array(
              z.object({
                seriesId: z.string().max(30),
                vintages: z
                  .array(
                    z.object({
                      periodDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                      value: z.number().finite(),
                      realtimeStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                      realtimeEnd: z.string().max(12).nullable().optional(),
                    }),
                  )
                  .max(120000),
              }),
            )
            .max(40),
          failures: z.array(z.string().max(300)).max(40).default([]),
        })
        .safeParse(payload);
      if (!parsed.success) {
        return {
          result: { provider: "fred", ok: false, skipped: false, httpStatus: null, itemCount: null, error: "빈티지 수집 결과 형식이 예상과 다릅니다.", message: null } as ProviderRunResult,
        };
      }
      const now = new Date();
      let total = 0;
      const statements: BatchItem<"sqlite">[] = [];
      for (const entry of parsed.data.series) {
        if (!VINTAGE_SERIES.includes(entry.seriesId)) continue;
        const pk = `fred:${entry.seriesId}`;
        for (let i = 0; i < entry.vintages.length; i += 200) {
          statements.push(
            db
              .insert(schema.indicatorVintages)
              .values(
                entry.vintages.slice(i, i + 200).map((v) => ({
                  seriesPk: pk,
                  periodDate: v.periodDate,
                  value: v.value,
                  realtimeStart: v.realtimeStart,
                  realtimeEnd: v.realtimeEnd ?? null,
                  fetchedAt: now,
                })),
              )
              .onConflictDoUpdate({
                target: [
                  schema.indicatorVintages.seriesPk,
                  schema.indicatorVintages.periodDate,
                  schema.indicatorVintages.realtimeStart,
                ],
                set: { value: sql`excluded.value`, realtimeEnd: sql`excluded.realtime_end`, fetchedAt: now },
              }),
          );
        }
        total += entry.vintages.length;
      }
      const [firstStmt, ...restStmts] = statements;
      if (firstStmt) await db.batch([firstStmt, ...restStmts]);
      await recordProviderOutcome(ctx, "fred", {
        endpoint,
        httpStatus: parsed.data.httpStatus,
        itemCount: total,
        error: total === 0 ? `빈티지 수집 실패: ${parsed.data.failures.join(", ") || "데이터 없음"}` : null,
        startedAt,
      });
      if (args.backfillJob && args.chunkLabel && total > 0) {
        await appendCheckpoint(ctx, args.backfillJob, "fred", args.chunkLabel);
        await setBackfillJob(ctx, args.backfillJob, "fred", {
          status: parsed.data.failures.length ? "partial" : "succeeded",
          finished: true,
          counts: { vintageRows: total },
          error: parsed.data.failures.join("; ") || null,
        });
      }
      ctx.invalidateQueries();
      return {
        result: {
          provider: "fred", ok: total > 0, skipped: false,
          httpStatus: parsed.data.httpStatus, itemCount: total,
          error: total === 0 ? "빈티지 데이터가 없습니다." : null,
          message: parsed.data.failures.length ? `일부 실패: ${parsed.data.failures.join(", ")}` : null,
        } as ProviderRunResult,
      };
    },
  }),

  refreshVintages: defineAction({
    description:
      "Starts ALFRED vintage-history collection for revised series (GDP, industrial production, retail sales, housing starts, M2, sentiment, jobless claims, Fed balance sheet, financial conditions) through the custom.fred connector.",
    request: z.object({}),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx) {
      const result = await startConnectorRefresh(ctx, "fred-vintages");
      ctx.invalidateQueries();
      return { result };
    },
  }),

  getVintages: defineAction({
    description:
      "Returns ALFRED revision history for one series: per observation period the first-release value and date, the latest value, revision count and size, plus the full vintage list for recent periods.",
    request: z.object({ id: z.string().min(1).max(80) }),
    response: z.object({
      seriesId: z.string(),
      titleKo: z.string(),
      unit: z.string(),
      periods: z.array(
        z.object({
          periodDate: z.string(),
          firstValue: z.number(),
          firstReleaseDate: z.string(),
          latestValue: z.number(),
          revisionCount: z.number(),
          revisionAbs: z.number(),
          revisionPct: z.number().nullable(),
          vintages: z.array(
            z.object({ value: z.number(), realtimeStart: z.string(), realtimeEnd: z.string().nullable() }),
          ),
        }),
      ),
    }),
    async handler(ctx, args) {
      const def = SERIES_CATALOG.find((d) => seriesPk(d) === args.id);
      if (!def) throw new Error("해당 지표를 찾을 수 없습니다.");
      const rows = await ctx
        .db<typeof schema>()
        .select()
        .from(schema.indicatorVintages)
        .where(eq(schema.indicatorVintages.seriesPk, args.id))
        .orderBy(schema.indicatorVintages.periodDate, schema.indicatorVintages.realtimeStart);
      const byPeriod = new Map<string, typeof rows>();
      for (const row of rows) {
        const list = byPeriod.get(row.periodDate) ?? [];
        list.push(row);
        byPeriod.set(row.periodDate, list);
      }
      const periods = [...byPeriod.entries()]
        .slice(-24)
        .map(([periodDate, vintages]) => {
          const first = vintages[0];
          const latest = vintages[vintages.length - 1];
          if (!first || !latest) return null;
          // Collapse consecutive identical values: a new vintage row with
          // the same value is a republication, not a revision.
          const distinct = vintages.filter((v, i) => i === 0 || v.value !== vintages[i - 1]?.value);
          return {
            periodDate,
            firstValue: first.value,
            firstReleaseDate: first.realtimeStart,
            latestValue: latest.value,
            revisionCount: Math.max(0, distinct.length - 1),
            revisionAbs: latest.value - first.value,
            revisionPct:
              first.value !== 0 ? ((latest.value - first.value) / Math.abs(first.value)) * 100 : null,
            vintages: distinct.map((v) => ({
              value: v.value,
              realtimeStart: v.realtimeStart,
              realtimeEnd: v.realtimeEnd,
            })),
          };
        })
        .filter((p): p is NonNullable<typeof p> => p !== null)
        .reverse();
      return { seriesId: def.seriesId, titleKo: def.titleKo, unit: def.unit, periods };
    },
  }),

  ingestReleaseCalendar: defineAction({
    description:
      "Receives FRED release-calendar dates collected through the custom.fred connector and stores them as calendar events with each agency's standard Eastern release time.",
    request: z.object({ payloadBase64: z.string().min(2).max(4_000_000) }),
    response: z.object({ result: providerRunSchema }),
    async handler(ctx, args) {
      const startedAt = new Date();
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.from(args.payloadBase64, "base64").toString("utf8"));
      } catch {
        return {
          result: { provider: "calendar", ok: false, skipped: false, httpStatus: null, itemCount: null, error: "발표일정 수집 결과 파일을 읽지 못했습니다.", message: null } as ProviderRunResult,
        };
      }
      const parsed = z
        .object({
          httpStatus: z.number().nullable(),
          releases: z
            .array(
              z.object({
                releaseId: z.string().max(10),
                name: z.string().max(200).nullable().optional(),
                link: z.string().max(500).nullable().optional(),
                dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(1000),
              }),
            )
            .max(40),
          failures: z.array(z.string().max(300)).max(40).default([]),
        })
        .safeParse(payload);
      if (!parsed.success) {
        return {
          result: { provider: "calendar", ok: false, skipped: false, httpStatus: null, itemCount: null, error: "발표일정 수집 결과 형식이 예상과 다릅니다.", message: null } as ProviderRunResult,
        };
      }
      const today = new Date().toISOString().slice(0, 10);
      const horizon = new Date(Date.now() + 120 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const events: CalendarEventInput[] = [];
      for (const release of parsed.data.releases) {
        const def = RELEASE_CALENDAR.find((r) => r.releaseId === release.releaseId);
        if (!def) continue;
        for (const date of release.dates) {
          if (date < today || date > horizon) continue;
          events.push({
            id: `fred-release:${release.releaseId}:${date}`,
            source: def.source,
            kind: "indicator",
            titleKo: `${def.titleKo} 발표`,
            titleEn: release.name ?? null,
            eventDate: date,
            eventTimeEt: def.timeEt,
            confirmed: true,
            sourceUrl: release.link ?? `https://fred.stlouisfed.org/release?rid=${release.releaseId}`,
            relatedSeries: def.relatedSeries,
          });
        }
      }
      const { saved } = await saveCalendarEvents(ctx, events);
      await finishLatestOperationRun(ctx, ["calendar"], true, {
        summary: `FRED 발표일정 ${saved}건 저장`, updated: saved,
      });
      await recordProviderOutcome(ctx, "calendar", {
        endpoint: "https://api.stlouisfed.org/fred/release/dates (custom.fred 커넥터)",
        httpStatus: parsed.data.httpStatus,
        itemCount: saved,
        error: null,
        startedAt,
      });
      ctx.invalidateQueries();
      return {
        result: {
          provider: "calendar", ok: true, skipped: false,
          httpStatus: parsed.data.httpStatus, itemCount: saved, error: null,
          message: parsed.data.failures.length ? `일부 실패: ${parsed.data.failures.join(", ")}` : null,
        } as ProviderRunResult,
      };
    },
  }),

  ingestCalendarEvents: defineAction({
    description:
      "Receives calendar events verified by the schedule agent task (BLS release schedule from bls.gov, earnings dates from company IR) and stores them with reschedule tracking. Consensus values are stored only when the task cites a verified source.",
    request: z.object({
      events: z
        .array(
          z.object({
            id: z.string().trim().min(3).max(160),
            source: z.enum(["bls", "bea", "fed", "census", "eia", "treasury", "congress", "earnings"]),
            kind: z.enum(["indicator", "fomc", "auction", "hearing", "earnings", "deadline"]),
            titleKo: z.string().trim().min(2).max(300),
            titleEn: z.string().max(300).optional(),
            eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            eventTimeEt: z.string().regex(/^\d{2}:\d{2}$/).optional(),
            referencePeriod: z.string().max(80).optional(),
            confirmed: z.boolean().default(true),
            sourceUrl: z.string().trim().min(8).max(1000),
            relatedSeries: z.string().max(80).optional(),
            consensusValue: z.number().finite().optional(),
            consensusNote: z.string().max(300).optional(),
          }),
        )
        .min(1)
        .max(120),
    }),
    response: z.object({ saved: z.number(), changed: z.number() }),
    async handler(ctx, args) {
      const result = await saveCalendarEvents(
        ctx,
        args.events.map((e) => ({ ...e, eventTimeEt: e.eventTimeEt ?? null })),
      );
      await finishLatestOperationRun(ctx, ["calendar"], true, {
        summary: `BLS·실적 일정 ${result.saved}건 저장 (변경 ${result.changed}건)`,
        updated: result.saved,
      });
      await recordProviderOutcome(ctx, "calendar", {
        endpoint: "에이전트 일정 수집 (BLS 공식 일정·기업 IR)",
        httpStatus: null,
        itemCount: result.saved,
        error: null,
        startedAt: new Date(),
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  getCalendar: defineAction({
    description:
      "Returns stored calendar events (official indicator releases, FOMC, auctions, hearings, earnings, deadlines) around today with Eastern and UTC times, confirmation state, reschedule notes, and latest/previous actual values from stored series. Consensus is null when no verified source provides it.",
    request: z.object({
      pastDays: z.number().int().min(0).max(60).default(14),
      futureDays: z.number().int().min(1).max(180).default(60),
    }),
    response: z.object({
      items: z.array(
        z.object({
          id: z.string(),
          source: z.string(),
          kind: z.string(),
          titleKo: z.string(),
          titleEn: z.string().nullable(),
          eventDate: z.string(),
          eventTimeEt: z.string().nullable(),
          startsAtUtc: z.string().nullable(),
          referencePeriod: z.string().nullable(),
          confirmed: z.boolean(),
          sourceUrl: z.string(),
          relatedSeries: z.string().nullable(),
          consensusValue: z.number().nullable(),
          consensusNote: z.string().nullable(),
          previousDate: z.string().nullable(),
          changeNote: z.string().nullable(),
          actualLabel: z.string().nullable(),
          previousLabel: z.string().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const from = new Date(Date.now() - args.pastDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const to = new Date(Date.now() + args.futureDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const allRows = (await db.select().from(schema.calendarEvents))
        .filter((r) => r.eventDate >= from && r.eventDate <= to)
        .sort((a, b) => `${a.eventDate} ${a.eventTimeEt ?? ""}`.localeCompare(`${b.eventDate} ${b.eventTimeEt ?? ""}`));
      // The same release can arrive twice (FRED release calendar and the
      // BLS agent task). Keep the row carrying a reference period.
      const deduped = new Map<string, (typeof allRows)[number]>();
      for (const row of allRows) {
        const key =
          row.kind === "indicator" && row.relatedSeries
            ? `${row.eventDate}|${row.relatedSeries}`
            : row.id;
        const prior = deduped.get(key);
        if (!prior || (!prior.referencePeriod && row.referencePeriod)) deduped.set(key, row);
      }
      const rows = [...deduped.values()].sort((a, b) =>
        `${a.eventDate} ${a.eventTimeEt ?? ""}`.localeCompare(`${b.eventDate} ${b.eventTimeEt ?? ""}`),
      );
      const summaries = await loadIndicatorSummaries(ctx);
      const byId = new Map(summaries.map((s) => [s.id, s]));
      const fmt = (value: number | null, unit: string) =>
        value === null ? null : `${value.toLocaleString("en-US", { maximumFractionDigits: 3 })} ${unit}`;
      return {
        items: rows.slice(0, 300).map((r) => {
          const ind = r.relatedSeries ? byId.get(r.relatedSeries) : undefined;
          return {
            id: r.id,
            source: r.source,
            kind: r.kind,
            titleKo: r.titleKo,
            titleEn: r.titleEn,
            eventDate: r.eventDate,
            eventTimeEt: r.eventTimeEt,
            startsAtUtc: r.startsAtUtc,
            referencePeriod: r.referencePeriod,
            confirmed: r.confirmed,
            sourceUrl: r.sourceUrl,
            relatedSeries: r.relatedSeries,
            consensusValue: r.consensusValue,
            consensusNote: r.consensusNote,
            previousDate: r.previousDate,
            changeNote: r.changeNote,
            actualLabel:
              ind && ind.latestValue !== null
                ? `최근 실제치 ${fmt(ind.latestValue, ind.unit)} (기준 ${ind.latestPeriod})`
                : null,
            previousLabel:
              ind && ind.prevValue !== null ? `이전치 ${fmt(ind.prevValue, ind.unit)}` : null,
          };
        }),
      };
    },
  }),

  getAcceptance: defineAction({
    description:
      "Live acceptance checks computed from stored data: news counts and verification mix, quote coverage, indicator coverage, bills by stage, upcoming calendar events, vintage coverage, bookmarks, and per-provider last success. Evidence for the V1.0 acceptance test, not a static claim.",
    request: z.object({}),
    response: z.object({
      checks: z.array(
        z.object({ label: z.string(), ok: z.boolean(), evidence: z.string() }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [news, quotes, bills, calendar, vintages, filings, states, providers, newsRuns, gdpObs] = await Promise.all([
        db.select().from(schema.newsEvents),
        db.select().from(schema.quotes),
        db.select().from(schema.bills),
        db.select().from(schema.calendarEvents),
        db.select({ seriesPk: schema.indicatorVintages.seriesPk }).from(schema.indicatorVintages),
        db.select({ id: schema.filings.id }).from(schema.filings),
        db.select().from(schema.userState),
        loadProviderStatuses(ctx),
        db.select().from(schema.newsRuns).orderBy(desc(schema.newsRuns.id)).limit(1),
        db
          .select()
          .from(schema.indicatorObservations)
          .where(
            inArray(schema.indicatorObservations.seriesPk, [
              "bea:GDP_GROWTH_Q",
              "bea:GDP_CONTRIB_INVEST_Q",
              "bea:GDP_CONTRIB_STRUCTURES_Q",
              "bea:GDP_CONTRIB_EQUIP_Q",
              "bea:GDP_CONTRIB_IP_Q",
              "bea:GDP_CONTRIB_RESIDENTIAL_Q",
              "bea:GDP_CONTRIB_INVENTORY_Q",
            ]),
          ),
      ]);
      const today = new Date().toISOString().slice(0, 10);
      const upcoming = calendar.filter((c) => c.eventDate >= today);
      const vintageSeries = new Set(vintages.map((v) => v.seriesPk));
      const pricedQuotes = quotes.filter((q) => q.price !== null);
      const categories = new Set(news.map((n) => n.category));
      const stageCounts = bills.reduce<Record<string, number>>((acc, b) => {
        acc[b.stage] = (acc[b.stage] ?? 0) + 1;
        return acc;
      }, {});
      const lastRun = newsRuns[0];
      const finnhubQuotes = quotes.filter((q) => q.source === "finnhub" && q.price !== null);
      const dia = quotes.find((q) => q.symbol === "DIA");
      const sectorQuotes = quotes.filter((q) => q.groupName === "sector" && q.price !== null);
      const stockQuotes = quotes.filter(
        (q) => (q.groupName === "stock" || q.groupName === "watchlist") && q.price !== null,
      );
      const earningsUpcoming = calendar.filter((c) => c.kind === "earnings" && c.eventDate >= today);
      const gdpPeriod = gdpObs
        .filter((row) => row.seriesPk === "bea:GDP_GROWTH_Q")
        .sort((a, b) => a.periodDate.localeCompare(b.periodDate))
        .at(-1);
      const gdpValue = (seriesPk: string) =>
        gdpPeriod
          ? (gdpObs.find((row) => row.seriesPk === seriesPk && row.periodDate === gdpPeriod.periodDate)?.value ?? null)
          : null;
      const gdpDetailIds = [
        "bea:GDP_CONTRIB_STRUCTURES_Q",
        "bea:GDP_CONTRIB_EQUIP_Q",
        "bea:GDP_CONTRIB_IP_Q",
        "bea:GDP_CONTRIB_RESIDENTIAL_Q",
        "bea:GDP_CONTRIB_INVENTORY_Q",
      ];
      const gdpDetailValues = gdpDetailIds.map(gdpValue);
      const gdpInvestment = gdpValue("bea:GDP_CONTRIB_INVEST_Q");
      const gdpDetailSum = gdpDetailValues.every((value) => value !== null)
        ? gdpDetailValues.reduce((sum, value) => sum + (value ?? 0), 0)
        : null;
      const levelCounts = news.reduce<Record<string, number>>((acc, n) => {
        acc[n.verificationLevel] = (acc[n.verificationLevel] ?? 0) + 1;
        return acc;
      }, {});
      const checks = [
        {
          label: "오늘의 주요 뉴스 (검증 라벨 포함)",
          ok: news.length > 0,
          evidence: `저장 기사 ${news.length}건, 분야 ${categories.size}개 (${[...categories].join(", ") || "없음"}), 검증 수준 ${Object.entries(levelCounts).map(([k, v]) => `${k} ${v}`).join(" · ") || "없음"}`,
        },
        {
          label: "뉴스 신규 수집 실행 기록 (신규·갱신·제외)",
          ok: lastRun !== undefined,
          evidence: lastRun
            ? `마지막 수집 ${lastRun.finishedAt.toISOString()}: 신규 ${lastRun.inserted}건, 기존 사건 갱신 ${lastRun.updated}건, 출처 링크 없어 제외 ${lastRun.excluded}건, 저장 총 ${lastRun.totalAfter}건`
            : "수집 실행 기록이 아직 없습니다. 뉴스 수집·검증을 실행하세요.",
        },
        {
          label: "GDP 민간 국내투자 세부 기여도 합계 (구조물 포함)",
          ok:
            gdpDetailSum !== null &&
            gdpInvestment !== null &&
            Math.abs(gdpDetailSum - gdpInvestment) < 0.005,
          evidence:
            gdpPeriod && gdpDetailSum !== null && gdpInvestment !== null
              ? `${gdpPeriod.periodLabel} 구조물 ${gdpDetailValues[0]} + 설비 ${gdpDetailValues[1]} + 지식재산 ${gdpDetailValues[2]} + 주거 ${gdpDetailValues[3]} + 재고 ${gdpDetailValues[4]} = ${gdpDetailSum.toFixed(2)}%p, 민간 국내투자 총계 ${gdpInvestment.toFixed(2)}%p`
              : "같은 분기의 비주거 구조물 기여도가 아직 저장되지 않았습니다. BEA 새로고침이 필요합니다.",
        },
        {
          label: "Finnhub 시세 (ETF 대리지표·업종·개별 종목, DIA 포함)",
          ok: finnhubQuotes.length >= 20 && dia?.price !== null && dia?.price !== undefined,
          evidence: `Finnhub 현재가 ${finnhubQuotes.length}종목, DIA ${dia?.price ?? "미확보"} (다우존스 산업평균 추종 ETF 가격, 지수 수준 아님), 업종 ETF ${sectorQuotes.length}/11, 개별 종목 ${stockQuotes.length}종목 (${stockQuotes.map((q) => q.symbol).join(", ") || "없음"})`,
        },
        {
          label: "실적 캘린더 (Finnhub 일정·EPS 예상)",
          ok: earningsUpcoming.length > 0,
          evidence: `다가오는 실적 일정 ${earningsUpcoming.length}건 (Finnhub ${earningsUpcoming.filter((c) => c.source === "finnhub").length}건, EPS 예상 포함 ${earningsUpcoming.filter((c) => c.consensusValue !== null).length}건). 벤더 일정이라 IR 확정 전에는 미확정으로 표시`,
        },
        {
          label: "미국 증시 상황 (지수 대리지표·업종 ETF)",
          ok: pricedQuotes.length >= 10,
          evidence: `시세 ${pricedQuotes.length}/${quotes.length}종목 확보${quotes.filter((q) => q.price === null).length ? `, 미확보: ${quotes.filter((q) => q.price === null).map((q) => q.symbol).join(", ")}` : ""}`,
        },
        {
          label: "입법·정책 동향 (Congress.gov 법안 단계)",
          ok: bills.length > 0,
          evidence: `법안 ${bills.length}건, 단계 분포 ${Object.entries(stageCounts).map(([k, v]) => `${BILL_STAGE_LABELS[k as keyof typeof BILL_STAGE_LABELS] ?? k} ${v}`).join(" · ") || "없음"}`,
        },
        {
          label: "관심 기업 공시 (SEC EDGAR)",
          ok: filings.length > 0,
          evidence: `공시 ${filings.length}건 저장`,
        },
        {
          label: "발표 예정 지표·정치 일정 (캘린더)",
          ok: upcoming.length > 0,
          evidence: `예정 일정 ${upcoming.length}건 (출처: ${[...new Set(upcoming.map((c) => c.source))].join(", ") || "없음"})`,
        },
        {
          label: "수정치 이력 (ALFRED 빈티지)",
          ok: vintageSeries.size > 0,
          evidence: `빈티지 시리즈 ${vintageSeries.size}개, 행 ${vintages.length}건`,
        },
        {
          label: "사용자 상태 유지 (읽음·북마크)",
          ok: true,
          evidence: `읽음 ${states.filter((s) => s.read).length}건, 북마크 ${states.filter((s) => s.bookmarked).length}건이 DB에 저장됨`,
        },
        {
          label: "제공처 연결 상태",
          ok: providers.every((p) => p.lastSuccessAt !== null),
          evidence: providers
            .map((p) => `${p.provider}: ${p.lastSuccessAt ? "성공 기록 있음" : "성공 기록 없음"}${p.lastError ? ` (최근 오류: ${p.lastError.slice(0, 60)})` : ""}`)
            .join(" / "),
        },
      ];
      return { checks };
    },
  }),

  getOperations: defineAction({
    description:
      "Operations monitoring from real execution records: scheduled job registration and pause state, recent/next runs, success rates, new/updated counts, provider call volume, agent-task starts (Muse usage itself is not measurable here and is reported as such), data freshness, recent errors, pilot progress and quality-evaluation metrics against the approved targets.",
    request: z.object({}),
    response: z.object({
      pilot: z.object({
        startedAt: z.string(), elapsedHours: z.number(), tradingDaysElapsed: z.number(),
        phaseKo: z.string(),
      }),
      market: z.object({ labelKo: z.string(), open: z.boolean(), etDate: z.string() }),
      jobs: z.array(z.object({
        key: z.string(), labelKo: z.string(), cadenceKo: z.string(), scheduleKo: z.string(),
        callsKo: z.string(), enabled: z.boolean(), autoPaused: z.boolean(),
        consecutiveFailures: z.number(), pausedUntil: z.string().nullable(),
        lastCheckedAt: z.string().nullable(), lastRunAt: z.string().nullable(),
        lastStatus: z.string().nullable(), lastSummary: z.string().nullable(),
        lastError: z.string().nullable(), lastInserted: z.number().nullable(),
        lastUpdated: z.number().nullable(), nextEligibleKo: z.string(),
        runs7d: z.number(), successRate7d: z.number().nullable(),
        inserted7d: z.number(), updated7d: z.number(),
      })),
      recentRuns: z.array(z.object({
        id: z.number(), jobKey: z.string(), trigger: z.string(), status: z.string(),
        startedAt: z.string(), finishedAt: z.string().nullable(), summary: z.string().nullable(),
        inserted: z.number().nullable(), updated: z.number().nullable(),
        excluded: z.number().nullable(), apiCalls: z.number().nullable(),
        agentTasks: z.number(), error: z.string().nullable(),
      })),
      providerCalls: z.array(z.object({
        provider: z.string(), labelKo: z.string(), runs24h: z.number(), runs7d: z.number(),
        apiCalls24h: z.number(), apiCalls7d: z.number(), callsPerRunKo: z.string(),
        failures7d: z.number(), lastSuccessAt: z.string().nullable(),
        lastAttemptAt: z.string().nullable(), lastError: z.string().nullable(),
        observationKo: z.string(),
      })),
      usage: z.object({
        agentTasks24h: z.number(), agentTasks7d: z.number(),
        apiCalls24h: z.number(), apiCalls7d: z.number(), unknownCallRuns7d: z.number(),
        museUsageKo: z.string(),
      }),
      evaluation: z.array(z.object({
        label: z.string(), targetKo: z.string(), currentKo: z.string(),
        status: z.string(), evidence: z.string(),
      })),
      auditChecks: z.array(z.object({
        label: z.string(), ok: z.boolean().nullable(), evidence: z.string(),
      })),
      weeklyReport: z.object({
        weekKey: z.string(), title: z.string(), generatedAt: z.string(),
        narrative: z.string().nullable(), snapshotJson: z.string(),
      }).nullable(),
      secEmailReady: z.boolean(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const pilotStartedAt = await ensurePilotStarted(ctx);
      const market = marketState();
      const [states, runs, logs, providers, summaries, quotes, bills, filings, weeklyRows] =
        await Promise.all([
          db.select().from(schema.operationJobState),
          db.select().from(schema.operationRuns).orderBy(desc(schema.operationRuns.id)).limit(500),
          db.select().from(schema.providerLogs),
          loadProviderStatuses(ctx),
          loadIndicatorSummaries(ctx),
          db.select().from(schema.quotes),
          db.select().from(schema.bills),
          db.select().from(schema.filings),
          db.select().from(schema.weeklyReports).orderBy(desc(schema.weeklyReports.id)).limit(1),
        ]);
      const audit = await computeQualityAudit(ctx);
      const weekAgo = Date.now() - 7 * 24 * 3600_000;
      const dayAgo = Date.now() - 24 * 3600_000;
      const secEmail = await readContactEmail(ctx);
      const secEmailReady = secEmail !== DEFAULT_CONTACT_EMAIL;

      const nextEligibleKo = (key: JobKey, last: typeof runs[number] | undefined): string => {
        const lastMs = last?.startedAt.getTime() ?? null;
        const fmt = (ms: number) => new Date(ms).toISOString();
        switch (key) {
          case "quotes":
            return market.open ? fmt(Date.now() + 5 * 60_000) : (nextTradingOpenIso() ?? "다음 거래일 개장");
          case "news": {
            const interval = (market.open ? 60 : market.tradingDay ? 180 : 240) * 60_000;
            return fmt(Math.max(Date.now(), (lastMs ?? 0) + interval));
          }
          case "fed-rss": return fmt(Math.max(Date.now(), (lastMs ?? 0) + 30 * 60_000));
          case "politics": return fmt(Math.max(Date.now(), (lastMs ?? 0) + 120 * 60_000));
          case "calendar": case "quality-audit":
            return fmt(Math.max(Date.now(), (lastMs ?? 0) + 24 * 3600_000));
          case "fred": return "동부 09:00·17:00 이후, 하루 최대 2회";
          case "releases": return "다음 BEA·BLS 공식 발표 5분 후";
          case "sec": return secEmailReady ? "평일 30분 간격" : "실제 연락 이메일 입력 후 활성화";
          case "weekly": return nextSunday18KstIso();
        }
      };

      const jobs = JOB_DEFS.map((def) => {
        const state = states.find((s) => s.jobKey === def.key);
        const own = runs.filter((r) => r.jobKey === def.key);
        const last = own[0];
        const own7d = own.filter((r) => r.startedAt.getTime() >= weekAgo);
        const done7d = own7d.filter((r) => r.status === "succeeded" || r.status === "failed");
        return {
          key: def.key, labelKo: def.labelKo, cadenceKo: def.cadenceKo,
          scheduleKo: def.scheduleKo, callsKo: def.callsKo,
          enabled: state?.enabled ?? def.key !== "sec",
          autoPaused: state?.autoPaused ?? false,
          consecutiveFailures: state?.consecutiveFailures ?? 0,
          pausedUntil: state?.pausedUntil?.toISOString() ?? null,
          lastCheckedAt: state?.lastCheckedAt?.toISOString() ?? null,
          lastRunAt: last?.startedAt.toISOString() ?? null,
          lastStatus: last?.status ?? null,
          lastSummary: last?.summary ?? null,
          lastError: last?.error ?? null,
          lastInserted: last?.inserted ?? null,
          lastUpdated: last?.updated ?? null,
          nextEligibleKo: nextEligibleKo(def.key, last),
          runs7d: own7d.length,
          successRate7d: done7d.length
            ? (done7d.filter((r) => r.status === "succeeded").length / done7d.length) * 100
            : null,
          inserted7d: own7d.reduce((s, r) => s + (r.inserted ?? 0), 0),
          updated7d: own7d.reduce((s, r) => s + (r.updated ?? 0), 0),
        };
      });

      const observationKo = (provider: string): string => {
        if (provider === "finnhub" || provider === "quotes") {
          const asOf = quotes.map((q) => q.asOf).filter((v): v is string => v !== null).sort().at(-1);
          return asOf ? `시세 기준 시각 ${asOf}` : "시세 기준 시각 없음";
        }
        if (provider === "congress") {
          const fetched = bills.map((b) => b.fetchedAt.getTime()).sort((a, b) => a - b).at(-1);
          return `법안 ${bills.length}건${fetched ? `, 수집 ${new Date(fetched).toISOString()}` : ""}`;
        }
        if (provider === "calendar") return "일정 원본 동부시간 기준";
        const own = summaries.filter((s) => s.provider === provider && s.latestPeriod);
        const latest = own.map((s) => s.latestPeriod ?? "").sort().at(-1);
        return latest ? `최신 관측 기간 ${latest}` : "관측값 없음";
      };
      // Estimated API calls per collection execution, from each
      // collector's actual request pattern. Labeled as an estimate in
      // the UI; execution counts themselves are exact log counts.
      const CALLS_PER_RUN: Record<string, { calls: number; labelKo: string }> = {
        bls: { calls: 1, labelKo: "실행당 1회" },
        fred: { calls: 30, labelKo: "실행당 30회 (시리즈별)" },
        treasury: { calls: 1, labelKo: "실행당 1회" },
        fedreg: { calls: 3, labelKo: "실행당 3회" },
        fedrss: { calls: 3, labelKo: "실행당 3회" },
        quotes: { calls: 24, labelKo: "실행당 약 24회 (종목별)" },
        finnhub: { calls: 26, labelKo: "실행당 약 26회" },
        congress: { calls: 130, labelKo: "실행당 약 130회" },
        calendar: { calls: 14, labelKo: "실행당 약 14회" },
        bea: { calls: 4, labelKo: "실행당 4회 (표별)" },
      };
      const providerCalls = providers.map((p) => {
        const own = logs.filter((l) => l.provider === p.provider);
        const runs24h = own.filter((l) => l.calledAt.getTime() >= dayAgo).length;
        const runs7d = own.filter((l) => l.calledAt.getTime() >= weekAgo).length;
        const factor = CALLS_PER_RUN[p.provider] ?? { calls: 1, labelKo: "실행당 1회" };
        return {
          provider: p.provider, labelKo: p.labelKo,
          runs24h, runs7d,
          apiCalls24h: runs24h * factor.calls,
          apiCalls7d: runs7d * factor.calls,
          callsPerRunKo: factor.labelKo,
          failures7d: own.filter((l) => !l.ok && l.calledAt.getTime() >= weekAgo).length,
          lastSuccessAt: p.lastSuccessAt, lastAttemptAt: p.lastAttemptAt,
          lastError: p.lastError, observationKo: observationKo(p.provider),
        };
      });
      // SEC is logged separately from provider_logs.
      const secRuns24h = runs.filter((r) => r.jobKey === "sec" && r.startedAt.getTime() >= dayAgo).length;
      const secRuns7d = runs.filter((r) => r.jobKey === "sec" && r.startedAt.getTime() >= weekAgo).length;
      providerCalls.push({
        provider: "sec", labelKo: "SEC EDGAR",
        runs24h: secRuns24h,
        runs7d: secRuns7d,
        apiCalls24h: secRuns24h * 3,
        apiCalls7d: secRuns7d * 3,
        callsPerRunKo: "실행당 3회 (기업별)",
        failures7d: runs.filter((r) => r.jobKey === "sec" && r.status === "failed" && r.startedAt.getTime() >= weekAgo).length,
        lastSuccessAt: runs.find((r) => r.jobKey === "sec" && r.status === "succeeded")?.finishedAt?.toISOString() ?? null,
        lastAttemptAt: runs.find((r) => r.jobKey === "sec")?.startedAt.toISOString() ?? null,
        lastError: runs.find((r) => r.jobKey === "sec" && r.error)?.error ?? null,
        observationKo: `공시 ${filings.length}건, 최신 접수 ${filings.map((f) => f.acceptanceDatetime ?? "").sort().at(-1) || "없음"}`,
      });

      const runs7dAll = runs.filter((r) => r.startedAt.getTime() >= weekAgo);
      const usage = {
        agentTasks24h: runs.filter((r) => r.startedAt.getTime() >= dayAgo).reduce((s, r) => s + r.agentTasks, 0),
        agentTasks7d: runs7dAll.reduce((s, r) => s + r.agentTasks, 0),
        apiCalls24h: runs.filter((r) => r.startedAt.getTime() >= dayAgo).reduce((s, r) => s + (r.apiCalls ?? 0), 0),
        apiCalls7d: runs7dAll.reduce((s, r) => s + (r.apiCalls ?? 0), 0),
        unknownCallRuns7d: runs7dAll.filter((r) => r.apiCalls === null).length,
        museUsageKo: "Muse 사용량 자체는 이 Space에서 확인할 수 없어 임의로 계산하지 않습니다. 아래 에이전트 작업 시작 횟수만 실제 기록으로 표시합니다.",
      };

      const pilotStart = new Date(pilotStartedAt);
      const elapsedHours = (Date.now() - pilotStart.getTime()) / 3600_000;
      let tradingDaysElapsed = 0;
      {
        let date = zonedParts(pilotStart, "America/New_York").dateStr;
        const end = market.etDate;
        for (let i = 0; i < 400 && date <= end; i += 1) {
          if (isTradingDay(date)) tradingDaysElapsed += 1;
          date = addDays(date, 1);
        }
      }
      const m = audit.metrics;
      const pct = (v: number | null | undefined) => v === null || v === undefined ? "측정 불가" : `${v.toFixed(1)}%`;
      const evaluation = [
        { label: "주요 뉴스 포착률", targetKo: "95% 이상", currentKo: "측정 불가", status: "측정 불가",
          evidence: "독립적인 비교 기준(당일 주요 사건 목록)이 없어 포착률을 임의로 계산하지 않습니다. 품질 감사에서 분야별 탐색 공백을 기록합니다." },
        { label: "핵심 경제지표 수치 오류", targetKo: "0건", currentKo: m.gdpDiff == null ? "표본 부족" : (m.gdpDiff < 0.005 ? "항등식 일치" : `차이 ${m.gdpDiff.toFixed(3)}%p`),
          status: m.gdpDiff == null ? "표본 부족" : m.gdpDiff < 0.005 ? "충족 (점검 범위)" : "미충족",
          evidence: "GDP 기여도 항등식 등 저장 공식 데이터 점검 기준입니다. 모든 지표의 원문 대조를 뜻하지 않습니다." },
        { label: "출처 링크 제공률", targetKo: "100%", currentKo: pct(m.sourceLinkRate),
          status: m.sourceLinkRate == null ? "표본 부족" : m.sourceLinkRate >= 100 ? "충족" : "미충족",
          evidence: `저장 기사 ${m.newsTotal ?? 0}건 기준` },
        { label: "중복 뉴스 비율", targetKo: "1% 미만", currentKo: pct(m.duplicateRate),
          status: (m.newsTotal ?? 0) < 20 ? "표본 부족" : (m.duplicateRate ?? 100) < 1 ? "충족" : "미충족",
          evidence: `제목 유사도 기준 중복 쌍 ${m.duplicatePairs ?? 0}건 (추정치)` },
        { label: "자동 수집 성공률", targetKo: "99% 이상", currentKo: pct(m.autoSuccessRate),
          status: (m.autoRuns7d ?? 0) < 20 ? "표본 부족" : (m.autoSuccessRate ?? 0) >= 99 ? "충족" : "미충족",
          evidence: `최근 7일 자동 실행 완료 ${m.autoRuns7d ?? 0}건 기준 (건너뜀 제외)` },
        { label: "인증정보 노출·데이터 손실", targetKo: "0건",
          currentKo: `노출 ${m.credentialExposure ?? 0}건 · 북마크 ${m.bookmarks ?? 0}건 보존`,
          status: (m.credentialExposure ?? 0) === 0 ? "충족 (점검 범위)" : "미충족",
          evidence: "호출 기록의 마스킹 검사와 사용자 상태 저장 건수 기준입니다." },
        { label: "주요 공식 발표 반영 지연", targetKo: "30분 이내",
          currentKo: m.releaseLagMaxMin == null ? "표본 부족" : `최대 ${m.releaseLagMaxMin.toFixed(0)}분`,
          status: (m.releaseLagSamples ?? 0) < 3 ? "표본 부족" : (m.releaseLagMaxMin ?? 999) <= 30 ? "충족" : "미충족",
          evidence: `최근 7일 발표 일정과 지표 수집 시각 대조 표본 ${m.releaseLagSamples ?? 0}건` },
        { label: "승인되지 않은 비용", targetKo: "0건", currentKo: "확인 불가", status: "측정 불가",
          evidence: "유료 API 경로는 사용하지 않지만, 결제 내역 자체는 이 Space에서 확인할 수 없습니다." },
      ];

      const weekly = weeklyRows[0];
      return {
        pilot: {
          startedAt: pilotStartedAt, elapsedHours,
          tradingDaysElapsed,
          phaseKo: elapsedHours < 24
            ? `24시간 시범 운영 중 (${elapsedHours.toFixed(1)}시간 경과)`
            : `시범 운영 이후 7거래일 평가 중 (거래일 ${tradingDaysElapsed}일째)`,
        },
        market: { labelKo: market.labelKo, open: market.open, etDate: market.etDate },
        jobs,
        recentRuns: runs.slice(0, 30).map((r) => ({
          id: r.id, jobKey: r.jobKey, trigger: r.trigger, status: r.status,
          startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
          summary: r.summary, inserted: r.inserted, updated: r.updated,
          excluded: r.excluded, apiCalls: r.apiCalls, agentTasks: r.agentTasks, error: r.error,
        })),
        providerCalls, usage, evaluation, auditChecks: audit.checks,
        weeklyReport: weekly ? {
          weekKey: weekly.weekKey, title: weekly.title,
          generatedAt: weekly.generatedAt.toISOString(),
          narrative: weekly.narrative, snapshotJson: weekly.snapshotJson,
        } : null,
        secEmailReady,
      };
    },
  }),

  setOperationJobEnabled: defineAction({
    description:
      "Pauses or resumes one scheduled operations job. Resuming clears failure backoff and auto-pause. SEC cannot be enabled until a real contact email is stored.",
    request: z.object({
      jobKey: z.enum(["quotes", "news", "fed-rss", "politics", "calendar", "quality-audit", "fred", "releases", "sec", "weekly"]),
      enabled: z.boolean(),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      if (args.jobKey === "sec" && args.enabled) {
        const email = await readContactEmail(ctx);
        if (email === DEFAULT_CONTACT_EMAIL) {
          return { ok: false, message: "실제 SEC 연락 이메일을 먼저 입력하세요. 그 전까지 SEC 자동 갱신은 비활성화됩니다." };
        }
      }
      await ensureJobState(ctx, args.jobKey);
      await ctx.db<typeof schema>().update(schema.operationJobState).set({
        enabled: args.enabled,
        ...(args.enabled ? { autoPaused: false, consecutiveFailures: 0, pausedUntil: null } : {}),
        updatedAt: new Date(),
      }).where(eq(schema.operationJobState.jobKey, args.jobKey));
      ctx.invalidateQueries();
      return { ok: true, message: args.enabled ? "작업을 재개했습니다." : "작업을 일시 중지했습니다. 정기 확인은 계속되지만 수집은 실행되지 않습니다." };
    },
  }),

  runOperationJob: defineAction({
    description:
      "Runs one operations job immediately (manual trigger), bypassing cadence gates but keeping duplicate-run protection and recording the run for unified call-volume management.",
    request: z.object({
      jobKey: z.enum(["quotes", "news", "fed-rss", "politics", "calendar", "quality-audit", "fred", "releases", "sec", "weekly"]),
    }),
    response: z.object({ result: opsResultSchema }),
    async handler(ctx, args) {
      await ensurePilotStarted(ctx);
      const result = await runJobByKey(ctx, args.jobKey, "manual", true);
      ctx.invalidateQueries();
      return { result };
    },
  }),

  runScheduledQuotes: defineAction({
    description:
      "Scheduled 5-minute stock/ETF quote refresh. Collects only during US regular market hours (Eastern, DST/holiday/early-close aware) plus one final post-close collection with daily history and close news; otherwise records the gate check and skips without API calls.",
    request: z.object({}),
    response: z.object({ result: opsResultSchema }),
    async handler(ctx) {
      await ensurePilotStarted(ctx);
      const result = await runQuotesJob(ctx, "auto");
      ctx.invalidateQueries();
      return { result };
    },
  }),

  runScheduledNews: defineAction({
    description:
      "Scheduled news collection gate: hourly during market hours, every 3 hours off-hours, every 4 hours on holidays/weekends, with a 24-hour cap. Starts the verified pipeline only when due; the pipeline creates no article when there is no new fact.",
    request: z.object({}),
    response: z.object({ result: opsResultSchema }),
    async handler(ctx) {
      await ensurePilotStarted(ctx);
      const result = await runNewsJob(ctx, "auto");
      ctx.invalidateQueries();
      return { result };
    },
  }),

  runScheduledOps: defineAction({
    description:
      "Scheduled 30-minute operations gate: Federal Reserve RSS every 30 minutes, politics/legislation every 2 hours, calendar and data-quality audit once daily, and SEC filings every 30 minutes on weekdays only after a real contact email is stored.",
    request: z.object({}),
    response: z.object({ results: z.array(opsResultSchema) }),
    async handler(ctx) {
      await ensurePilotStarted(ctx);
      const results: OpsResult[] = [];
      results.push(await runFedRssJob(ctx, "auto"));
      results.push(await runPoliticsJob(ctx, "auto"));
      results.push(await runCalendarJob(ctx, "auto"));
      results.push(await runQualityAuditJob(ctx, "auto"));
      results.push(await runSecJob(ctx, "auto"));
      ctx.invalidateQueries();
      return { results };
    },
  }),

  runScheduledReleases: defineAction({
    description:
      "Scheduled 15-minute release gate: FRED at most twice daily (after 09:00 and 17:00 Eastern), BEA/BLS collection based on official release calendar events, and a separate news collection after major indicator releases.",
    request: z.object({}),
    response: z.object({ results: z.array(opsResultSchema) }),
    async handler(ctx) {
      await ensurePilotStarted(ctx);
      const results: OpsResult[] = [];
      results.push(await runReleasesJob(ctx, "auto"));
      results.push(await runFredJob(ctx, "auto"));
      // Separate news collection after a major release (10-70 min ago,
      // no news run since the release).
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const events = (await db.select().from(schema.calendarEvents)).filter((e) => {
        if (!e.startsAtUtc || (e.kind !== "indicator" && e.kind !== "fomc")) return false;
        const start = new Date(e.startsAtUtc).getTime();
        return start <= now - 10 * 60_000 && start >= now - 70 * 60_000;
      });
      if (events.length > 0) {
        const lastNews = await lastJobRun(ctx, "news");
        const latestEvent = Math.max(...events.map((e) => new Date(e.startsAtUtc ?? "").getTime()));
        if (!lastNews || lastNews.startedAt.getTime() < latestEvent) {
          results.push(await runNewsJob(ctx, "release", {
            reason: `주요 발표(${events.map((e) => e.titleKo).join(", ")}) 별도 뉴스 수집`,
          }));
        }
      }
      ctx.invalidateQueries();
      return { results };
    },
  }),

  runWeeklyAnalysis: defineAction({
    description:
      "Weekly comprehensive analysis (Sundays 18:00 KST): builds a snapshot from stored verified news, ETF weekly changes, key indicators, upcoming calendar and operations records, then starts a narrative analysis task grounded only in that snapshot.",
    request: z.object({}),
    response: z.object({ result: opsResultSchema }),
    async handler(ctx) {
      await ensurePilotStarted(ctx);
      const result = await runWeeklyJob(ctx, "weekly");
      ctx.invalidateQueries();
      return { result };
    },
  }),

  ingestWeeklyAnalysis: defineAction({
    description:
      "Stores the weekly analysis narrative written from the stored-data snapshot and finishes the weekly operation run.",
    request: z.object({
      weekKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      narrative: z.string().trim().min(50).max(120000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.weeklyReports)
        .where(eq(schema.weeklyReports.weekKey, args.weekKey)).limit(1);
      if (!rows[0]) return { ok: false };
      await db.update(schema.weeklyReports).set({
        narrative: args.narrative, updatedAt: new Date(),
      }).where(eq(schema.weeklyReports.weekKey, args.weekKey));
      await finishLatestOperationRun(ctx, ["weekly"], true, {
        summary: "주간 종합 분석 완료", updated: 1,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  bootstrap: defineAction({
    description:
      "First-load population: refreshes all connected providers (FRED/BEA through their Secure Vault connectors) and SEC, and starts the verified-news collection if no news is stored yet or the last ingest is over 6 hours old.",
    request: z.object({}),
    response: z.object({
      results: z.array(providerRunSchema),
      secOk: z.boolean(),
      newsStarted: z.boolean(),
    }),
    async handler(ctx) {
      const base: ProviderId[] = ["bls", "treasury", "fedreg", "fedrss", "quotes", "calendar"];
      const [results, sec] = await Promise.all([
        Promise.all([
          ...base.map((p) => runProvider(ctx, p, { force: false })),
          startConnectorRefresh(ctx, "fred"),
          startConnectorRefresh(ctx, "bea"),
          startConnectorRefresh(ctx, "congress"),
          startConnectorRefresh(ctx, "finnhub"),
          startConnectorRefresh(ctx, "fred-releases"),
          startConnectorRefresh(ctx, "fred-vintages"),
          startScheduleRefresh(ctx),
        ]),
        refreshCompanies(ctx, [...COMPANIES], false),
      ]);
      const lastIngest = await readSettingValue(ctx, "news_last_ingest_at");
      const runRows = await ctx.db<typeof schema>().select({ id: schema.newsRuns.id }).from(schema.newsRuns).limit(1);
      const stale =
        !lastIngest ||
        runRows.length === 0 ||
        Date.now() - new Date(lastIngest).getTime() > 6 * 3600 * 1000;
      let newsStarted = false;
      if (stale) {
        const db = ctx.db<typeof schema>();
        const existing = await db
          .select()
          .from(schema.newsEvents)
          .orderBy(desc(schema.newsEvents.updatedAt))
          .limit(80);
        const hourBucket = new Date().toISOString().slice(0, 16);
        const summaries = await loadIndicatorSummaries(ctx);
        const snapshot = summaries
          .filter((i) => i.latestValue !== null)
          .map((i) => `- ${i.id} = ${i.latestValue} (${i.unit}, ${i.latestPeriod})`)
          .join("\n");
        const spawn = await ctx.agent.spawnTask(buildNewsTaskMessage(existing, snapshot), {
          expectsAction: "ingestNews",
          dedupeKey: `news-refresh-${hourBucket}`,
        });
        newsStarted = spawn.ok;
      }
      ctx.invalidateQueries();
      return { results, secOk: sec.ok, newsStarted };
    },
  }),
} satisfies ActionsModule;

async function readContactEmail(ctx: Ctx): Promise<string> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, CONTACT_EMAIL_KEY))
    .limit(1);
  return rows[0]?.value ?? DEFAULT_CONTACT_EMAIL;
}

async function refreshCompanies(
  ctx: Ctx,
  companies: Company[],
  onlyItems: boolean,
): Promise<z.infer<typeof refreshResponse>> {
  let ok = true;
  let status;
  try {
    status = await refreshEach(ctx, REFRESH_KEY, {
      items: companies,
      onlyItems,
      itemKey: (company) => company.ticker,
      label: "SEC 공시",
      fetch: (company, signal) => fetchCompany(ctx, company, signal),
      save: (company, payload) => saveCompany(ctx, company, payload),
    });
  } catch {
    // refreshEach has recorded the failure in the status; the per-call
    // detail (HTTP status, time, error) is in fetch_logs. Stored rows for
    // failed companies are untouched.
    ok = false;
    status = await refreshStatus(ctx, REFRESH_KEY);
  }
  await pruneLogs(ctx).catch(() => undefined);
  return { ok, status };
}

async function fetchCompany(ctx: Ctx, company: Company, signal: AbortSignal): Promise<CompanyPayload> {
  const endpoint = `https://data.sec.gov/submissions/CIK${company.cik}.json`;
  const contactEmail = await readContactEmail(ctx);
  const headers = {
    // SEC automated-access policy: declare who is calling and how to
    // reach them. Without the contact email SEC answers HTTP 403.
    "User-Agent": `Financial Intelligence Space (Muse personal research tool) ${contactEmail}`,
    Accept: "application/json",
    "Accept-Encoding": "gzip, deflate",
  };
  const cutoff = new Date(Date.now() - FILINGS_WINDOW_YEARS * 365.25 * 24 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);
  const startedAt = new Date();
  const startedMs = Date.now();
  let httpStatus: number | null = null;
  try {
    await waitForTurn();
    signal.throwIfAborted();
    const response = await fetch(endpoint, { signal, headers });
    httpStatus = response.status;
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      throw new Error(`SEC API HTTP ${response.status}${body ? ` — ${body}` : ""}`);
    }
    const payload: unknown = await response.json();
    const parsed = parseSubmissions(company, payload, startedAt, cutoff);
    // Older filings live in additional submission files listed under
    // filings.files; fetch those whose range intersects the window.
    const filesNode =
      isRecord(payload) && isRecord(payload.filings) && Array.isArray(payload.filings.files)
        ? payload.filings.files
        : [];
    for (const file of filesNode) {
      if (!isRecord(file)) continue;
      const name = asString(file.name);
      const filingTo = asString(file.filingTo);
      if (!name || (filingTo && filingTo < cutoff)) continue;
      await waitForTurn();
      signal.throwIfAborted();
      const extra = await fetch(`https://data.sec.gov/submissions/${name}`, { signal, headers });
      if (!extra.ok) continue; // a missing archive file keeps recent data
      const extraPayload: unknown = await extra.json();
      parsed.filings.push(...parseFilingColumns(company, extraPayload, startedAt, cutoff));
    }
    const byAccession = new Map(parsed.filings.map((f) => [f.accessionNumber, f]));
    parsed.filings = [...byAccession.values()].sort((a, b) =>
      (b.acceptanceDatetime ?? b.filingDate).localeCompare(a.acceptanceDatetime ?? a.filingDate),
    );
    if (parsed.filings.length === 0) {
      throw new Error("SEC API가 공시 목록을 반환하지 않았습니다.");
    }
    await logCall(ctx, {
      ticker: company.ticker,
      endpoint,
      httpStatus,
      ok: true,
      filingCount: parsed.filings.length,
      durationMs: Date.now() - startedMs,
      error: null,
      calledAt: startedAt,
    });
    return parsed;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logCall(ctx, {
      ticker: company.ticker,
      endpoint,
      httpStatus,
      ok: false,
      filingCount: null,
      durationMs: Date.now() - startedMs,
      error: message.slice(0, 300),
      calledAt: startedAt,
    }).catch(() => undefined);
    throw error;
  }
}

async function logCall(
  ctx: Ctx,
  entry: {
    ticker: string;
    endpoint: string;
    httpStatus: number | null;
    ok: boolean;
    filingCount: number | null;
    durationMs: number;
    error: string | null;
    calledAt: Date;
  },
): Promise<void> {
  await ctx.db<typeof schema>().insert(schema.fetchLogs).values(entry);
}

async function pruneLogs(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const stale = await db
    .select({ id: schema.fetchLogs.id })
    .from(schema.fetchLogs)
    .orderBy(desc(schema.fetchLogs.id))
    .offset(LOGS_KEPT);
  if (stale.length > 0) {
    await db.delete(schema.fetchLogs).where(
      inArray(
        schema.fetchLogs.id,
        stale.map((row) => row.id),
      ),
    );
  }
}

async function saveCompany(ctx: Ctx, company: Company, payload: CompanyPayload): Promise<void> {
  const db = ctx.db<typeof schema>();
  const fetchedAt = payload.filings[0]?.fetchedAt ?? new Date();
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.companies)
      .values({
        ticker: company.ticker,
        cik: company.cik,
        name: payload.name,
        exchanges: JSON.stringify(payload.exchanges),
        sicDescription: payload.sicDescription,
        lastFetchedAt: fetchedAt,
      })
      .onConflictDoUpdate({
        target: schema.companies.ticker,
        set: {
          cik: company.cik,
          name: payload.name,
          exchanges: JSON.stringify(payload.exchanges),
          sicDescription: payload.sicDescription,
          lastFetchedAt: fetchedAt,
        },
      }),
  ];
  for (let i = 0; i < payload.filings.length; i += 200) {
    statements.push(
      db
        .insert(schema.filings)
        .values(payload.filings.slice(i, i + 200))
        .onConflictDoUpdate({
          target: [schema.filings.ticker, schema.filings.accessionNumber],
          set: {
            form: sql`excluded.form`,
            filingDate: sql`excluded.filing_date`,
            reportDate: sql`excluded.report_date`,
            acceptanceDatetime: sql`excluded.acceptance_datetime`,
            primaryDocument: sql`excluded.primary_document`,
            primaryDocDescription: sql`excluded.primary_doc_description`,
            items: sql`excluded.items`,
            documentUrl: sql`excluded.document_url`,
            indexUrl: sql`excluded.index_url`,
            fetchedAt,
          },
        }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

// --- SEC payload parsing (columnar arrays under filings.recent) ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function parseStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    return asStringArray(JSON.parse(value) as unknown);
  } catch {
    return [];
  }
}

function parseFilingColumns(
  company: Company,
  recent: unknown,
  fetchedAt: Date,
  cutoff: string,
): FilingRow[] {
  if (!isRecord(recent)) return [];
  const column = (key: string): unknown[] => (Array.isArray(recent[key]) ? recent[key] : []);
  const accessionNumbers = column("accessionNumber");
  const forms = column("form");
  const filingDates = column("filingDate");
  const reportDates = column("reportDate");
  const acceptanceDatetimes = column("acceptanceDateTime");
  const primaryDocuments = column("primaryDocument");
  const primaryDocDescriptions = column("primaryDocDescription");
  const itemsColumn = column("items");
  const cikInt = String(Number(company.cik));
  const filings: FilingRow[] = [];
  for (let i = 0; i < accessionNumbers.length; i += 1) {
    const accessionNumber = asString(accessionNumbers[i]);
    const form = asString(forms[i]);
    const filingDate = asString(filingDates[i]);
    if (!accessionNumber || !form || !filingDate) continue;
    if (filingDate < cutoff) continue;
    const primaryDocument = asString(primaryDocuments[i]);
    const archiveBase = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accessionNumber.replace(/-/g, "")}`;
    filings.push({
      ticker: company.ticker,
      cik: company.cik,
      accessionNumber,
      form,
      filingDate,
      reportDate: asString(reportDates[i]),
      acceptanceDatetime: asString(acceptanceDatetimes[i]),
      primaryDocument,
      primaryDocDescription: asString(primaryDocDescriptions[i]),
      items: asString(itemsColumn[i]),
      documentUrl: primaryDocument ? `${archiveBase}/${primaryDocument}` : null,
      indexUrl: `${archiveBase}/${accessionNumber}-index.htm`,
      fetchedAt,
    });
  }
  return filings;
}

function parseSubmissions(
  company: Company,
  payload: unknown,
  fetchedAt: Date,
  cutoff: string,
): CompanyPayload {
  if (!isRecord(payload)) throw new Error("SEC API 응답 형식이 예상과 다릅니다.");
  const filingsNode = isRecord(payload.filings) ? payload.filings : null;
  const recent = filingsNode && isRecord(filingsNode.recent) ? filingsNode.recent : null;
  if (!recent) throw new Error("SEC API 응답에 filings.recent가 없습니다.");
  return {
    name: asString(payload.name),
    exchanges: asStringArray(payload.exchanges),
    sicDescription: asString(payload.sicDescription),
    filings: parseFilingColumns(company, recent, fetchedAt, cutoff),
  };
}

// --- News pipeline helpers ---

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9가-힣\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2),
  );
}

// Jaccard similarity over title tokens: catches the same event reported
// under a different headline when the agent's eventKey also differs.
function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersection = 0;
  for (const token of ta) if (tb.has(token)) intersection += 1;
  return intersection / (ta.size + tb.size - intersection);
}

function buildNewsTaskMessage(
  existing: { eventKey: string; titleKo: string; updatedAt: Date }[],
  indicatorSnapshot: string,
): string {
  const existingList =
    existing.length > 0
      ? existing
          .map((e) => `- [${e.eventKey}] ${e.titleKo} (갱신 ${e.updatedAt.toISOString()})`)
          .join("\n")
      : "(아직 저장된 사건 없음)";
  const seriesIds = SERIES_CATALOG.map((d) => seriesPk(d)).join(", ");
  return [
    "당신은 Financial Intelligence Space의 뉴스 처리 엔진이다. 아래 5단계 파이프라인을 실제로 실행하고, 최종 결과를 ingestNews 액션으로 저장하라.",
    "",
    "사용할 사용자 정의 스킬 (등록된 스킬 지침을 먼저 읽고 따를 것): financial_news_discovery, news_evidence_verification, event_deduplication, financial_feed_editor, feed_quality_audit.",
    "",
    "## 1단계 탐색 (discovery)",
    "최근 48시간 이내의 미국 관련 중요 사건을 세 경로로 독립 탐색하라: (A) 공식 기관 발표 직접 확인 (Federal Reserve, BLS, BEA, Treasury, SEC, White House, Congress, Federal Register), (B) 주요 통신사·언론의 분야별 최신 기사 (Reuters, AP, Bloomberg, FT, WSJ, Politico 등), (C) 산업·정책·기업·신용시장 전문 검색.",
    "분야는 독립적으로 균형 있게: markets(미국 증시), macro(거시경제), monetary(통화정책), politics(미국 정치), world(국제정세), companies(기업·산업), risk(금융시장 위험). 정치 뉴스는 시장 영향만으로 선별하지 말고 미국 정치 자체의 중요성으로 판단하라.",
    "검증 가능한 중요 사건을 최대 14건까지만 다뤄라. 정기 실행 자체가 기사 생성 사유가 아니다. 새로운 사실, 의미 있는 후속 전개, 중요 경제지표·정책 변화가 없으면 억지로 채우지 마라. 검색 결과에 우연히 나타난 뉴스만으로 구성하지 마라. 이미 저장된 사건의 단순 반복 보도는 넣지 말고, 새로운 사실·정정·후속 전개가 있을 때만 기존 eventKey로 갱신하라. 분야 균형을 점검해 특정 분야가 비면 그 분야를 추가 탐색하라.",
    "",
    "## 2단계 검증 (verification)",
    "중요한 사실은 주장 단위로 검증하라. 가능한 경우 공식 원문을 직접 열어 확인하고, 각 주장에 확인 수준을 붙여라: PRIMARY_VERIFIED(공식 원자료 확인), INDEPENDENTLY_CORROBORATED(독립 출처 교차검증), SINGLE_SOURCE(단일 출처), CONFLICT(출처 간 충돌), UNVERIFIED(미검증).",
    "같은 통신사 기사의 재배포는 독립 교차검증이 아니다. 검색 스니펫만 본 것은 원문 검증으로 분류하지 마라. 원문에 접근하지 못하면 그 사실을 verificationLevel에 반영하라.",
    "경제지표는 측정 기간·단위·계절조정·수정 여부를, 정책은 제안/심의/통과/서명/발효 단계를 구분하라. 사건 발생 시각(eventTime)과 기사 발행 시각(publishedAt)을 구분하라.",
    "",
    "## 3단계 중복 제거 (deduplication)",
    "아래 기존 저장 사건 목록과 대조하라. 동일 사건이면 기존 eventKey를 그대로 사용하고 updateNote에 무엇이 새로워졌는지(새 사실/정정/후속 전개)를 적어라. 새로운 사건이면 안정적인 eventKey를 새로 만들라 (예: fed-rate-decision-2026-12, 형식은 영문 소문자·하이픈).",
    "기존 사건 목록:",
    existingList,
    "",
    "## 4단계 편집 (editor)",
    "각 사건을 한국어 게시물로 작성하라: titleKo(핵심 사실이 드러나는 제목), summaryKo(무슨 일이 일어났는가), whatChanged(기존 상황에서 달라진 점), whyItMatters(정치·경제·금융시장 측면의 중요성 — 사실과 분석을 구분해 서술), marketReaction(실제로 관측된 시장 반응만; 없으면 생략), watchNext(향후 확인할 사항).",
    "모든 기사에 금융시장 전망을 억지로 연결하지 마라. importance(1~5)는 사회적·경제적 중요성으로 판단하고 정치적 성향·조회수·자극적 제목을 기준으로 삼지 마라.",
    "relatedSeries에는 관련 지표가 있을 때만 다음 ID 중에서 골라 넣어라: " + seriesIds,
    "dataCheck에는 기사·주장의 핵심 수치를 아래 Space 저장 공식 지표 최신값과 대조한 결과를 적어라. 일치하면 어떤 지표의 어느 기간 값과 일치하는지, 불일치하면 기사 수치와 공식 수치를 모두 적고 CONFLICT 근거로 삼아라. 대조할 지표가 없으면 그 사실을 적어라. 지표가 수정됐을 수 있으면 기사 시점에 알려진 값(최초 발표값)과 최신 수정값을 구분해 적고, 현재 값을 당시 값처럼 쓰지 마라.",
    "Space 저장 공식 지표 최신값 (지표ID = 값, 단위, 기준기간):",
    indicatorSnapshot,
    "sources에는 실제로 확인한 원문 URL만 넣어라 (검색 결과 URL이나 추측한 URL 금지). sourceType은 official/media/specialist 중 하나. INDEPENDENTLY_CORROBORATED로 표시하려면 서로 독립적인 출처를 sources에 최소 2곳 실제로 기록해야 하며, 기록된 출처가 1곳뿐이면 시스템이 SINGLE_SOURCE로 낮춰 저장한다.",
    "",
    "## 5단계 품질 감사 (audit)",
    "저장 전에 스스로 점검하라: 분야 누락, 중복 사건, 날짜 오류, 수치 오류, 사실과 추론의 혼합, 정치 보도 편향(특정 진영에 유리한 사건 선별·표현이 없는지, 반대 측 공식 반응이 있으면 포함했는지), 원문 링크 유효성, whatChanged와 whyItMatters가 모든 기사에 있는지. 문제가 있으면 고친 뒤 저장하라. 점검 결과와 탐색 공백은 runNote에 한 문단으로 적어라.",
    "",
    "완료하면 ingestNews 액션을 호출해 events 배열과 runNote를 저장하라. 새 사실이 하나도 없으면 events를 빈 배열로 호출해 실행 기록만 남기고, 기존 기사를 반복 게시하지 마라. 검증되지 않은 사건은 UNVERIFIED로 표시하되, 근거 없는 추측성 사건은 아예 넣지 마라. runNote에는 탐색한 분야와 출처 수, 검증 수준별 건수, 중복으로 통합한 건수, 근거 부족으로 제외한 후보와 그 사유, 탐색 공백을 구체적으로 적어라 (신규·갱신·제외 건수는 시스템이 실제 저장 결과로 계산해 화면에 표시한다).",
  ].join("\n");
}
