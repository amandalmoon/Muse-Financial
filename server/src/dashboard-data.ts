// Dashboard response schemas and stored-row loaders (P2-1 split
// from actions.ts). Read-only: every loader reads stored rows and
// shapes them for the dashboard/news/quote responses.

import { refreshStatusSchema, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
  PROVIDER_META, SERIES_CATALOG, isRecord, seriesPk, type ProviderId,
} from "./providers";
import { circuitStatus } from "./circuit-breaker";


export const filingSchema = z.object({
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

export const logSchema = z.object({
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

export const stateResponse = z.object({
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

export const refreshResponse = z.object({
  ok: z.boolean(),
  status: refreshStatusSchema,
});


// --- Financial Intelligence service: read models & news pipeline ---

export const NEWS_CATEGORIES = ["markets", "macro", "monetary", "politics", "world", "companies", "risk"] as const;
export const VERIFICATION_LEVELS = [
  "PRIMARY_VERIFIED",
  "INDEPENDENTLY_CORROBORATED",
  "SINGLE_SOURCE",
  "CONFLICT",
  "UNVERIFIED",
] as const;

export const indicatorSummarySchema = z.object({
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

export type IndicatorSummary = z.infer<typeof indicatorSummarySchema>;

export async function loadIndicatorSummaries(
  ctx: Ctx,
  onlyIds?: ReadonlySet<string>,
  // Calendar actual/previous labels need only the latest two
  // observations; callers that never read YoY/spark pass 2 so the
  // per-series lookup stays minimal (2026-12-24 lightening).
  obsLimit = 54,
): Promise<IndicatorSummary[]> {
  const db = ctx.db<typeof schema>();
  const seriesRows = await db
    .select({ id: schema.indicatorSeries.id, updatedAt: schema.indicatorSeries.updatedAt })
    .from(schema.indicatorSeries);
  // Only the most recent 54 observations per series are needed for
  // latest/change/YoY (weekly YoY needs obs[52]) and the sparkline;
  // full history stays in the table for historical analysis instead of
  // being loaded on every dashboard read. One indexed LIMIT 54 lookup
  // per series (obs_series_period_idx backward scan) replaces the
  // ROW_NUMBER window over every stored observation (~414k rows),
  // which the 2026-12-24 weight measurement identified as a main
  // home/calendar assembly cost. Same rows, same order (newest first).
  const wantedIds = SERIES_CATALOG
    .map((def) => seriesPk(def))
    .filter((pk) => !onlyIds || onlyIds.has(pk));
  const obsBySeries = await Promise.all(wantedIds.map(async (pk) => {
    const rows = await db.all<{
      period_date: string;
      period_label: string;
      value: number;
    }>(sql`
      SELECT period_date, period_label, value FROM indicator_observations
      WHERE series_pk = ${pk} ORDER BY period_date DESC LIMIT ${obsLimit}
    `);
    return [pk, rows.map((row) => ({
      periodDate: row.period_date, periodLabel: row.period_label, value: row.value,
    }))] as const;
  }));
  const bySeries = new Map(obsBySeries);
  const summaries: IndicatorSummary[] = [];
  for (const def of SERIES_CATALOG) {
    const pk = seriesPk(def);
    if (onlyIds && !onlyIds.has(pk)) continue;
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
      // Sparkline points are downsampled to at most 20 actual
      // observations (first/last kept): 126 series x 45 points was
      // ~223KB, 45% of the whole dashboard payload, for a 32px glyph.
      spark: (() => {
        const points = obs
          .slice(0, 45)
          .reverse()
          .map((o) => ({ date: o.periodDate, value: o.value }));
        if (points.length <= 20) return points;
        const picked: typeof points = [];
        for (let i = 0; i < 20; i += 1) {
          const point = points[Math.round((i * (points.length - 1)) / 19)];
          if (point && picked[picked.length - 1] !== point) picked.push(point);
        }
        return picked;
      })(),
      updatedAt: stored?.updatedAt?.toISOString() ?? null,
    });
  }
  return summaries;
}

export const quoteSchema = z.object({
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
  // Period returns computed server-side from daily bars. Shipping the
  // raw 120-bar history for every quote was ~126KB (25% of the
  // dashboard payload) and its only consumer was the sector returns
  // table's 1주/1개월/YTD columns.
  return7dPct: z.number().nullable(),
  return30dPct: z.number().nullable(),
  returnYtdPct: z.number().nullable(),
  fetchedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  source: z.string().nullable(),
  dayOpen: z.number().nullable(),
  dayHigh: z.number().nullable(),
  dayLow: z.number().nullable(),
  prevClose: z.number().nullable(),
  // Last ~30 trading days of stored closes for the home ETF strip's
  // mini chart (index group only; other quotes ship an empty array
  // so the payload stays light). Actual observations, downsampled
  // to at most 16 points with first/last kept.
  spark30: z.array(z.object({ date: z.string(), value: z.number() })),
});

export function parseHistory(json: string | null): { date: string; close: number }[] {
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

export async function loadQuotes(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.quotes);
  // Nasdaq daily bars (price_history) backfill symbols whose quote
  // history channel is empty — notably DIA. Price return only; the
  // dividend-adjusted series is not provided and never synthesized.
  // Only the tracked quote symbols' most recent 280 bars (enough for
  // a true year-to-date base): selecting the whole price_history
  // table (millions of rows incl. the full universe) here was the
  // dashboard's main loading bottleneck (2026-12-17 audit). Bars are
  // used server-side only; the payload carries computed returns.
  // The 550-day date bound lets SQLite push the predicate into the
  // canonical view so its per-row source-priority check runs over
  // ~15k recent bars instead of every stored bar for these symbols
  // (2026-12-24 weight measurement); 280 trading days span ~392
  // calendar days, so the bound never trims a bar the rn<=280 cut
  // would have kept for an actively collected quote symbol.
  const symbols = rows.map((r) => r.symbol);
  const priceRows = symbols.length === 0 ? [] : await db.all<{
    symbol: string; date: string; close: number;
  }>(sql`
    SELECT symbol, date, close FROM (
      SELECT symbol, date, close,
             ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY date DESC) AS rn
      FROM price_history_canonical
      WHERE symbol IN (${sql.join(symbols.map((sym) => sql`${sym}`), sql`, `)})
        AND date >= date('now', '-550 days')
    ) WHERE rn <= 280 ORDER BY date
  `);
  const barsBySymbol = new Map<string, { date: string; close: number }[]>();
  for (const bar of priceRows) {
    const list = barsBySymbol.get(bar.symbol) ?? [];
    list.push({ date: bar.date, close: bar.close });
    barsBySymbol.set(bar.symbol, list);
  }
  const pctChange = (
    history: { date: string; close: number }[], daysAgo: number,
  ): number | null => {
    const latest = history[history.length - 1];
    if (!latest) return null;
    const target = new Date(`${latest.date}T00:00:00Z`).getTime() - daysAgo * 24 * 3600 * 1000;
    let base: { date: string; close: number } | null = null;
    for (const point of history) {
      if (new Date(`${point.date}T00:00:00Z`).getTime() <= target) base = point;
      else break;
    }
    if (!base || base.close === 0) return null;
    return ((latest.close - base.close) / base.close) * 100;
  };
  const ytdChange = (history: { date: string; close: number }[]): number | null => {
    const latest = history[history.length - 1];
    if (!latest) return null;
    const yearStart = history.find((p) => p.date.startsWith(latest.date.slice(0, 4)));
    if (!yearStart || yearStart.close === 0) return null;
    return ((latest.close - yearStart.close) / yearStart.close) * 100;
  };
  return rows.map((row) => {
    const stored = parseHistory(row.historyJson);
    const bars = barsBySymbol.get(row.symbol) ?? [];
    const history = stored.length >= 30 ? stored : bars;
    return {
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
      return7dPct: pctChange(history, 7),
      return30dPct: pctChange(history, 30),
      returnYtdPct: ytdChange(history),
      fetchedAt: row.fetchedAt?.toISOString() ?? null,
      lastError: row.lastError,
      source: row.source,
      dayOpen: row.dayOpen,
      dayHigh: row.dayHigh,
      dayLow: row.dayLow,
      prevClose: row.prevClose,
      spark30: row.groupName === "index"
        ? (() => {
            const points = history.slice(-30)
              .map((p) => ({ date: p.date, value: p.close }));
            if (points.length <= 16) return points;
            const picked: typeof points = [];
            for (let i = 0; i < 16; i += 1) {
              const point = points[Math.round((i * (points.length - 1)) / 15)];
              if (point && picked[picked.length - 1] !== point) picked.push(point);
            }
            return picked;
          })()
        : [],
    };
  });
}

export const policyEventSchema = z.object({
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

export function toPolicyEvent(row: typeof schema.policyEvents.$inferSelect) {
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

export const newsListItemSchema = z.object({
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
  // Distinct stored source names (official first) so cards name
  // their sources instead of only counting them.
  sourceNames: z.array(z.string()),
  // Stored ticker tags for this event (auto/manual as collected);
  // empty when the tagging rotation has not reached the article.
  tickerTags: z.array(z.string()),
  read: z.boolean(),
  bookmarked: z.boolean(),
  firstSeenAt: z.string(),
  updatedAt: z.string(),
});

export async function loadNewsItems(
  ctx: Ctx,
  rows: (typeof schema.newsEvents.$inferSelect)[],
): Promise<z.infer<typeof newsListItemSchema>[]> {
  if (rows.length === 0) return [];
  const db = ctx.db<typeof schema>();
  const ids = rows.map((r) => r.id);
  const [sources, states, tags] = await Promise.all([
    db
      .select({
        eventId: schema.newsSources.eventId,
        sourceName: schema.newsSources.sourceName,
        sourceType: schema.newsSources.sourceType,
      })
      .from(schema.newsSources)
      .where(inArray(schema.newsSources.eventId, ids)),
    db.select().from(schema.userState).where(inArray(schema.userState.eventId, ids)),
    db
      .select({
        eventId: schema.newsTickerTags.eventId,
        ticker: schema.newsTickerTags.ticker,
      })
      .from(schema.newsTickerTags)
      .where(inArray(schema.newsTickerTags.eventId, ids)),
  ]);
  const sourceCounts = new Map<number, number>();
  const sourceNamesById = new Map<number, string[]>();
  const typeRank = (t: string) => (t === "official" ? 0 : t === "specialist" ? 1 : 2);
  for (const s of [...sources].sort((a, b) => typeRank(a.sourceType) - typeRank(b.sourceType))) {
    sourceCounts.set(s.eventId, (sourceCounts.get(s.eventId) ?? 0) + 1);
    const names = sourceNamesById.get(s.eventId) ?? [];
    if (s.sourceName && !names.includes(s.sourceName)) names.push(s.sourceName);
    sourceNamesById.set(s.eventId, names);
  }
  const tagsById = new Map<number, string[]>();
  for (const t of tags) {
    const list = tagsById.get(t.eventId) ?? [];
    if (!list.includes(t.ticker)) list.push(t.ticker);
    tagsById.set(t.eventId, list);
  }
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
    sourceNames: sourceNamesById.get(row.id) ?? [],
    tickerTags: tagsById.get(row.id) ?? [],
    read: stateById.get(row.id)?.read ?? false,
    bookmarked: stateById.get(row.id)?.bookmarked ?? false,
    firstSeenAt: row.firstSeenAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

export const providerStatusSchema = z.object({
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
  // Stage 4 circuit breaker state derived from the call log; a
  // failing source shows last success + delay, never a load error.
  circuitState: z.enum(["closed", "open", "half-open"]),
  consecutiveFailures: z.number(),
  circuitRetryAt: z.string().nullable(),
  circuitDetailKo: z.string(),
});

export async function loadProviderStatuses(ctx: Ctx): Promise<z.infer<typeof providerStatusSchema>[]> {
  const db = ctx.db<typeof schema>();
  const [rows, logRows] = await Promise.all([
    db.select().from(schema.providerStatus),
    db.select({ provider: schema.providerLogs.provider, ok: schema.providerLogs.ok,
      calledAt: schema.providerLogs.calledAt, id: schema.providerLogs.id })
      .from(schema.providerLogs).orderBy(desc(schema.providerLogs.id)).limit(600),
  ]);
  const byProvider = new Map(rows.map((r) => [r.provider, r]));
  const logsByProvider = new Map<string, { ok: boolean; atMs: number }[]>();
  for (const log of logRows) {
    const list = logsByProvider.get(log.provider) ?? [];
    if (list.length < 12) list.push({ ok: log.ok, atMs: log.calledAt.getTime() });
    logsByProvider.set(log.provider, list);
  }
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
      ...(() => {
        const circuit = circuitStatus(logsByProvider.get(provider) ?? []);
        return {
          circuitState: circuit.state,
          consecutiveFailures: circuit.consecutiveFailures,
          circuitRetryAt: circuit.retryAt,
          circuitDetailKo: circuit.detailKo,
        };
      })(),
    });
  }
  return result;
}


// --- Analysis helpers: every figure is computed from stored observations
// with its formula preserved; nothing is estimated or interpolated. ---

export interface ObsPoint {
  date: string;
  label: string;
  value: number;
}

// Callers pass the exact series they read. Loading every stored series
// (122 series, ~414k observations) on the home screen's getAnalysis call
// made first paint wait seconds behind data the panel never touches.
export async function loadObservationMap(
  ctx: Ctx,
  seriesIds: readonly string[],
): Promise<Map<string, ObsPoint[]>> {
  if (seriesIds.length === 0) return new Map();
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
      WHERE series_pk IN (${sql.join(seriesIds.map((id) => sql`${id}`), sql`, `)})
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

export const latestOf = (points: ObsPoint[] | undefined): ObsPoint | null =>
  points && points.length > 0 ? (points[points.length - 1] ?? null) : null;
export const backOf = (points: ObsPoint[] | undefined, steps: number): ObsPoint | null =>
  points && points.length > steps ? (points[points.length - 1 - steps] ?? null) : null;
export const pct = (now: number | null, base: number | null): number | null =>
  now !== null && base !== null && base !== 0 ? ((now - base) / Math.abs(base)) * 100 : null;
// Monthly index/level -> 3-month change at an annual rate: ((x_t/x_{t-3})^4 - 1) * 100
export const ann3m = (points: ObsPoint[] | undefined): number | null => {
  const now = latestOf(points);
  const base = backOf(points, 3);
  if (!now || !base || base.value <= 0) return null;
  return (Math.pow(now.value / base.value, 4) - 1) * 100;
};
export const yoyOf = (points: ObsPoint[] | undefined, steps: number): number | null =>
  pct(latestOf(points)?.value ?? null, backOf(points, steps)?.value ?? null);
export function nearestBefore(points: ObsPoint[] | undefined, targetDate: string): ObsPoint | null {
  if (!points) return null;
  let found: ObsPoint | null = null;
  for (const point of points) {
    if (point.date <= targetDate) found = point;
    else break;
  }
  return found;
}
export function shiftDate(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}
export function percentileOf(points: ObsPoint[] | undefined): number | null {
  const latest = latestOf(points);
  if (!points || !latest || points.length < 20) return null;
  const below = points.filter((point) => point.value <= latest.value).length;
  return (below / points.length) * 100;
}
export function percentileMeta(points: ObsPoint[] | undefined) {
  if (!points || points.length === 0) {
    return { sampleCount: 0, startDate: null, endDate: null };
  }
  return {
    sampleCount: points.length,
    startDate: points[0]?.date ?? null,
    endDate: points[points.length - 1]?.date ?? null,
  };
}

// --- Home dashboard payload assembly + server segment timing ---
//
// 2026-12-24 weight measurement: the home first call took 2.2-3.3s
// server-side while a light read took ~0.9s, so assembly cost sat in
// these loaders, not the payload size. The payload is now assembled
// here with per-segment timing (returned to the client and shown on
// the home meta line, so the 비중 stays measurable after lightening)
// and snapshot-cached by the caller under the dashboard version
// token: an unchanged store serves the stored payload instead of
// re-running every loader on each open. Timing is deliberately not
// part of the cached payload — it describes this response, not the
// data.

export const dashboardTimingSchema = z.object({
  /** Version-token fingerprint query time. */
  versionMs: z.number(),
  /** Whole handler time up to payload assembly. */
  totalMs: z.number(),
  /** True when the stored snapshot payload was served as-is. */
  fromSnapshot: z.boolean(),
  /** False when storing the snapshot failed (payload still served). */
  snapshotPersisted: z.boolean(),
  segments: z.array(z.object({
    key: z.string(),
    labelKo: z.string(),
    ms: z.number(),
  })),
});

export type DashboardTiming = z.infer<typeof dashboardTimingSchema>;

/** Full dashboard payload without per-response timing (the cached part). */
export const dashboardPayloadSchema = z.object({
  unchanged: z.literal(false),
  version: z.string(),
  news: z.array(newsListItemSchema),
  newsTotal: z.number(),
  indicators: z.array(indicatorSummarySchema),
  quotes: z.array(quoteSchema),
  policy: z.array(policyEventSchema),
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
});

export type DashboardPayload = z.infer<typeof dashboardPayloadSchema>;

async function readSetting(ctx: Ctx, key: string): Promise<string | null> {
  const rows = await ctx.db<typeof schema>()
    .select({ value: schema.settings.value })
    .from(schema.settings)
    .where(eq(schema.settings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}

export async function loadDashboardPayload(
  ctx: Ctx,
  version: string,
): Promise<{ payload: DashboardPayload; segments: DashboardTiming["segments"] }> {
  const db = ctx.db<typeof schema>();
  const segments: DashboardTiming["segments"] = [];
  const timed = async <T>(key: string, labelKo: string, run: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const value = await run();
    segments.push({ key, labelKo, ms: Math.round(performance.now() - started) });
    return value;
  };
  // Sequential on purpose: the loaders share one SQLite connection,
  // so Promise.all only queues them while each segment timer
  // absorbs the wait behind the others (measured 2026-12-24:
  // three segments each ~1.65s inside a 2.14s total). Sequential
  // awaits keep segment 비중 honest at no total-cost change.
  const newsRows = await timed("news", "뉴스 목록", () => db
    .select()
    .from(schema.newsEvents)
    .orderBy(desc(schema.newsEvents.updatedAt))
    .limit(30));
  const allNews = await timed("newsTotal", "뉴스 총수", () =>
    db.all<{ n: number }>(sql`SELECT count(*) AS n FROM news_events`));
  const indicators = await timed("indicators", "지표 요약", () => loadIndicatorSummaries(ctx));
  const quotes = await timed("quotes", "시세·기간수익률", () => loadQuotes(ctx));
  // Fallback only until the politics screen's own getPolicy
  // query lands; 15 rows cover the first paint.
  const policyRows = await timed("policy", "정책 사건", () => db
    .select()
    .from(schema.policyEvents)
    .orderBy(desc(schema.policyEvents.publishedAt), desc(schema.policyEvents.id))
    .limit(15));
  const providers = await timed("providers", "제공처 상태", () => loadProviderStatuses(ctx));
  const watchRows = await timed("watchlist", "관심종목", () => db.select().from(schema.watchlist));
  const news = await timed("newsItems", "뉴스 출처·태그", () => loadNewsItems(ctx, newsRows));
  const [newsLastIngestAt, newsLastRunNote, newsLastRun] = await timed(
    "newsRun", "수집 기록", async () => {
      const [ingestAt, runNote, runs] = await Promise.all([
        readSetting(ctx, "news_last_ingest_at"),
        readSetting(ctx, "news_last_run_note"),
        db.select().from(schema.newsRuns).orderBy(desc(schema.newsRuns.id)).limit(1),
      ]);
      const run = runs[0];
      let lastRun: DashboardPayload["newsLastRun"] = null;
      if (run) {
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
        lastRun = {
          finishedAt: run.finishedAt.toISOString(),
          inserted: run.inserted,
          updated: run.updated,
          excluded: run.excluded,
          totalAfter: run.totalAfter,
          verification,
        };
      }
      return [ingestAt, runNote, lastRun] as const;
    },
  );
  segments.sort((a, b) => b.ms - a.ms);
  return {
    payload: {
      unchanged: false,
      version,
      news,
      newsTotal: Number(allNews[0]?.n ?? 0),
      indicators,
      quotes,
      policy: policyRows.map(toPolicyEvent),
      providers,
      newsLastIngestAt,
      newsLastRunNote,
      newsLastRun,
      watchlist: watchRows.map((w) => w.ticker),
    },
    segments,
  };
}
