// Data providers: independent collectors, one contract (fetch official
// source, structure, store, report evidence). runProvider wraps each
// with logging, circuit breaker, in-flight guard and cache window; a
// failed run never deletes stored rows.

import type { Ctx } from "@hatch/space-sdk";
import { desc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { classifyGrade, classifySecurityType, derivedMarketCap,
gradePriority, isEquityType, medianDollarVolume60 } from "./grades";
import { loadFacts } from "./financials-store";
import { recordGradeUniverseHistory } from "./grade-history";
import { recordAttributeHistory } from "./attribute-history";
import {
  BEA_SERIES_LINES, PROVIDER_META, SERIES_CATALOG, SERIES_DOMAINS,
  V12_FRED_SERIES, seriesDomain, seriesMeta, seriesPk,
  type ProviderId, type SeriesDef, type SeriesMeta,
} from "./catalog/series";
import { INSTRUMENTS, type InstrumentDef } from "./catalog/instruments";
import { RELEASE_CALENDAR, VINTAGE_SERIES } from "./catalog/calendar";
import { easternToUtcIso } from "./market-calendar";
import { loadProviderCircuit } from "./circuit-breaker";
export { easternToUtcIso };
export {
  BEA_SERIES_LINES, INSTRUMENTS, PROVIDER_META, RELEASE_CALENDAR,
  SERIES_CATALOG, SERIES_DOMAINS, V12_FRED_SERIES, VINTAGE_SERIES,
  seriesDomain, seriesMeta, seriesPk,
};
export type { InstrumentDef, ProviderId, SeriesDef, SeriesMeta };


const UA = "FinancialIntelligenceSpace/1.0 (personal research; Muse)";

// API keys travel in request URLs for Congress.gov/BEA/FRED; they must
// never reach error messages, logs, or the client. Every endpoint that
// leaves this module passes through here first.
export function redactSecrets(value: string): string {
  return value
    .replace(/([?&](?:api_key|UserID|apiKey|key|token)=)[^&\s]+/gi, "$1***")
    .replace(/(Authorization:\s*\S+\s+)\S+/gi, "$1***")
    .replace(/hsurr:[^\s&"']+/g, "***");
}

export class ProviderError extends Error {
  httpStatus: number | null;
  endpoint: string;
  constructor(message: string, httpStatus: number | null, endpoint: string) {
    super(redactSecrets(message));
    this.httpStatus = httpStatus;
    this.endpoint = redactSecrets(endpoint);
  }
}

interface FetchResult {
  status: number;
  text: string;
}

// Fetch with timeout + exponential backoff on 429/5xx/network errors.
// Non-retryable HTTP errors (4xx other than 429) fail immediately.
export async function fetchWithRetry(
  url: string,
  init: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number; retries?: number } = {},
): Promise<FetchResult> {
  const timeoutMs = init.timeoutMs ?? 25000;
  let lastError: ProviderError | null = null;
  const maxAttempts = (init.retries ?? 2) + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, attempt === 1 ? 1000 : 3000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: init.method ?? "GET",
        body: init.body,
        signal: controller.signal,
        headers: { "User-Agent": UA, Accept: "application/json,text/csv,text/xml,*/*", ...init.headers },
      });
      const text = await response.text();
      if (response.ok) return { status: response.status, text };
      const snippet = text.replace(/\s+/g, " ").slice(0, 180);
      lastError = new ProviderError(
        `HTTP ${response.status}${snippet ? ` — ${snippet}` : ""}`,
        response.status,
        url,
      );
      if (response.status !== 429 && response.status < 500) throw lastError;
    } catch (error) {
      if (error instanceof ProviderError) {
        if (error.httpStatus !== null && error.httpStatus !== 429 && error.httpStatus < 500) throw error;
        lastError = error;
      } else {
        const aborted = error instanceof Error && error.name === "AbortError";
        lastError = new ProviderError(
          aborted ? `요청 시간 초과 (${Math.round(timeoutMs / 1000)}초)` : `네트워크 오류: ${String(error).slice(0, 160)}`,
          null,
          url,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new ProviderError("알 수 없는 수집 오류", null, url);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
export function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export interface Observation {
  periodDate: string;
  periodLabel: string;
  value: number;
  releaseDate?: string | null;
}

export async function saveSeries(ctx: Ctx, def: SeriesDef, observations: Observation[]): Promise<number> {
  if (observations.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const pk = seriesPk(def);
  // V1.1: retention is the full available history. The cap only guards
  // against a pathological payload; routine refresh windows upsert and
  // never delete older backfilled rows.
  const keep =
    def.frequency === "daily" ? 60000
    : def.frequency === "weekly" ? 12000
    : def.frequency === "monthly" ? 3000
    : def.frequency === "quarterly" ? 1200
    : 400;
  // Dedupe by period: identical repeats collapse; conflicting values for
  // the same period are a data-quality error, never silently overwritten.
  const byPeriod = new Map<string, Observation>();
  for (const obs of observations) {
    const prior = byPeriod.get(obs.periodDate);
    if (prior && prior.value !== obs.value) {
      throw new Error(`${def.provider}:${def.seriesId} ${obs.periodDate}에 서로 다른 값 ${prior.value}와 ${obs.value}가 중복 수집됐습니다.`);
    }
    byPeriod.set(obs.periodDate, obs);
  }
  const trimmed = [...byPeriod.values()].sort((a, b) => a.periodDate.localeCompare(b.periodDate)).slice(-keep);
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.indicatorSeries)
      .values({
        id: pk,
        provider: def.provider,
        seriesId: def.seriesId,
        titleKo: def.titleKo,
        unit: def.unit,
        frequency: def.frequency,
        seasonal: def.seasonal,
        category: def.category,
        sourceUrl: def.sourceUrl,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.indicatorSeries.id,
        set: { titleKo: def.titleKo, unit: def.unit, updatedAt: now },
      }),
  ];
  // Chunked upserts keep each statement modest.
  for (let i = 0; i < trimmed.length; i += 100) {
    statements.push(
      db
        .insert(schema.indicatorObservations)
        .values(
          trimmed.slice(i, i + 100).map((o) => ({
            seriesPk: pk,
            periodDate: o.periodDate,
            periodLabel: o.periodLabel,
            value: o.value,
            releaseDate: o.releaseDate ?? null,
            fetchedAt: now,
          })),
        )
        .onConflictDoUpdate({
          target: [schema.indicatorObservations.seriesPk, schema.indicatorObservations.periodDate],
          set: {
            value: sql`excluded.value`,
            periodLabel: sql`excluded.period_label`,
            releaseDate: sql`excluded.release_date`,
            fetchedAt: now,
          },
        }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return trimmed.length;
}

// --- Collectors. Each returns the evidence the runner logs. ---

interface CollectResult {
  endpoint: string;
  httpStatus: number | null;
  itemCount: number;
}

async function collectBlsWindow(
  ctx: Ctx,
  startYear: number,
  endYear: number,
): Promise<{ total: number; status: number; perSeries: Record<string, number> }> {
  const defs = SERIES_CATALOG.filter((d) => d.provider === "bls");
  const endpoint = "https://api.bls.gov/publicAPI/v2/timeseries/data/";
  const { status, text } = await fetchWithRetry(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      seriesid: defs.map((d) => d.seriesId),
      startyear: String(startYear),
      endyear: String(endYear),
    }),
    timeoutMs: 60000,
  });
  const payload: unknown = JSON.parse(text);
  if (!isRecord(payload) || payload.status !== "REQUEST_SUCCEEDED") {
    const message = isRecord(payload) && Array.isArray(payload.message) ? payload.message.join(" ") : "BLS 응답 오류";
    throw new ProviderError(`BLS: ${message}`.slice(0, 240), status, endpoint);
  }
  const results = isRecord(payload.Results) ? payload.Results : null;
  const seriesList = results && Array.isArray(results.series) ? results.series : [];
  let total = 0;
  const perSeries: Record<string, number> = {};
  for (const entry of seriesList) {
    if (!isRecord(entry)) continue;
    const def = defs.find((d) => d.seriesId === entry.seriesID);
    if (!def || !Array.isArray(entry.data)) continue;
    const observations: Observation[] = [];
    for (const row of entry.data) {
      if (!isRecord(row)) continue;
      const period = asString(row.period);
      const rowYear = asString(row.year);
      const value = asNumber(row.value);
      // Monthly periods M01..M12; M13 is the annual average — excluded so a
      // yearly mean never masquerades as a monthly observation.
      if (!period || !rowYear || value === null || !/^M(0[1-9]|1[0-2])$/.test(period)) continue;
      const month = period.slice(1);
      observations.push({
        periodDate: `${rowYear}-${month}-01`,
        periodLabel: `${rowYear}-${month}`,
        value,
      });
    }
    if (observations.length > 0) {
      const saved = await saveSeries(ctx, def, observations);
      perSeries[def.seriesId] = saved;
      total += saved;
    }
  }
  return { total, status, perSeries };
}

async function collectBls(ctx: Ctx): Promise<CollectResult> {
  const endpoint = "https://api.bls.gov/publicAPI/v2/timeseries/data/";
  const year = new Date().getUTCFullYear();
  // Routine refresh covers the recent revision window; the full history
  // is backfilled in 10-year chunks (the unregistered BLS API limit per
  // request) by collectBlsBackfill. Upserts preserve older rows.
  const { total, status } = await collectBlsWindow(ctx, year - 6, year);
  if (total === 0) throw new ProviderError("BLS가 관측값을 반환하지 않았습니다.", status, endpoint);
  return { endpoint, httpStatus: status, itemCount: total };
}

// Full-history BLS backfill: 10-year windows from 1913 (CPI start) to
// today. Each window is one API call carrying every catalog series;
// series that did not exist yet simply return no rows for that window.
export async function collectBlsBackfill(
  ctx: Ctx,
  onChunk?: (chunk: string, saved: number) => Promise<void>,
  skipChunks: Set<string> = new Set(),
): Promise<{ total: number; chunks: string[]; failures: string[] }> {
  const year = new Date().getUTCFullYear();
  const chunks: string[] = [];
  const failures: string[] = [];
  let total = 0;
  for (let start = 1913; start <= year; start += 10) {
    const end = Math.min(start + 9, year);
    const label = `${start}-${end}`;
    if (skipChunks.has(label)) {
      chunks.push(label);
      continue;
    }
    try {
      const { total: saved } = await collectBlsWindow(ctx, start, end);
      total += saved;
      chunks.push(label);
      if (onChunk) await onChunk(label, saved);
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200));
    }
    // Unregistered BLS limit is 25 queries/day; stay polite between calls.
    await new Promise((r) => setTimeout(r, 400));
  }
  return { total, chunks, failures };
}

async function collectTreasury(ctx: Ctx): Promise<CollectResult> {
  // Debt to the Penny is daily from 1993; paginate the full history
  // instead of the old 1,500-row window (the shortfall was our page
  // size, not a provider limit).
  const base =
    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=10000&fields=record_date,tot_pub_debt_out_amt";
  const observations: Observation[] = [];
  let url: string | null = base;
  let status: number | null = null;
  let pages = 0;
  while (url && pages < 5) {
    const result: FetchResult = await fetchWithRetry(url, { timeoutMs: 60000 });
    status = result.status;
    pages += 1;
    const payload: unknown = JSON.parse(result.text);
    const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const date = asString(row.record_date);
      const value = asNumber(row.tot_pub_debt_out_amt);
      if (!date || value === null) continue;
      observations.push({ periodDate: date, periodLabel: date, value });
    }
    const links = isRecord(payload) && isRecord(payload.links) ? payload.links : null;
    const next = links ? asString(links.next) : null;
    url = next
      ? next.startsWith("http")
        ? next
        : `https://api.fiscaldata.treasury.gov${next.startsWith("/") ? "" : "/"}${next}`
      : null;
    if (rows.length === 0) break;
  }
  const def = SERIES_CATALOG.find((d) => d.provider === "treasury");
  if (!def || observations.length === 0) {
    throw new ProviderError("Treasury FiscalData가 부채 데이터를 반환하지 않았습니다.", status, base);
  }
  const total = await saveSeries(ctx, def, observations);
  return { endpoint: base, httpStatus: status, itemCount: total };
}

type PolicyKind =
  | "executive_order"
  | "rule"
  | "proposed_rule"
  | "notice"
  | "presidential"
  | "fed_monetary"
  | "fed_release"
  | "fomc"
  | "fomc_minutes"
  | "bill";

interface PolicyRow {
  provider: string;
  externalId: string;
  kind: PolicyKind;
  title: string;
  summary: string | null;
  agency: string | null;
  publishedAt: string | null;
  effectiveDate: string | null;
  commentCloseDate: string | null;
  url: string;
}

async function savePolicyEvents(ctx: Ctx, rows: PolicyRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const statements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < rows.length; i += 50) {
    statements.push(
      db
        .insert(schema.policyEvents)
        .values(rows.slice(i, i + 50).map((r) => ({ ...r, fetchedAt: now })))
        .onConflictDoUpdate({
          target: [schema.policyEvents.provider, schema.policyEvents.externalId],
          set: {
            title: sql`excluded.title`,
            summary: sql`excluded.summary`,
            agency: sql`excluded.agency`,
            publishedAt: sql`excluded.published_at`,
            effectiveDate: sql`excluded.effective_date`,
            commentCloseDate: sql`excluded.comment_close_date`,
            url: sql`excluded.url`,
            fetchedAt: now,
          },
        }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return rows.length;
}

async function collectFedReg(ctx: Ctx): Promise<CollectResult> {
  const fields = [
    "title", "publication_date", "type", "html_url", "abstract", "agencies",
    "document_number", "effective_on", "comments_close_on", "executive_order_number", "signing_date",
  ]
    .map((f) => `fields%5B%5D=${f}`)
    .join("&");
  const endpoint = `https://www.federalregister.gov/api/v1/documents.json?per_page=60&order=newest&${fields}`;
  const { status, text } = await fetchWithRetry(endpoint);
  const payload: unknown = JSON.parse(text);
  const results = isRecord(payload) && Array.isArray(payload.results) ? payload.results : [];
  const rows: PolicyRow[] = [];
  for (const doc of results) {
    if (!isRecord(doc)) continue;
    const title = asString(doc.title);
    const url = asString(doc.html_url);
    const docNumber = asString(doc.document_number);
    if (!title || !url || !docNumber) continue;
    const type = asString(doc.type) ?? "";
    const eoNumber = asNumber(doc.executive_order_number);
    const kind: PolicyKind =
      eoNumber !== null
        ? "executive_order"
        : type === "Rule"
          ? "rule"
          : type === "Proposed Rule"
            ? "proposed_rule"
            : type === "Presidential Document"
              ? "presidential"
              : "notice";
    const agencies = Array.isArray(doc.agencies)
      ? doc.agencies
          .map((a) => (isRecord(a) ? asString(a.name) : null))
          .filter((a): a is string => a !== null)
      : [];
    rows.push({
      provider: "fedreg",
      externalId: docNumber,
      kind,
      title: eoNumber !== null ? `행정명령 ${eoNumber}: ${title}` : title,
      summary: asString(doc.abstract)?.slice(0, 600) ?? null,
      agency: agencies.join(", ") || null,
      publishedAt: asString(doc.publication_date),
      effectiveDate: asString(doc.effective_on),
      commentCloseDate: asString(doc.comments_close_on),
      url,
    });
  }
  if (rows.length === 0) throw new ProviderError("Federal Register가 문서를 반환하지 않았습니다.", status, endpoint);
  const total = await savePolicyEvents(ctx, rows);
  return { endpoint, httpStatus: status, itemCount: total };
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRss(xml: string, kind: PolicyKind): PolicyRow[] {
  const rows: PolicyRow[] = [];
  const items = xml.split(/<item>/i).slice(1);
  for (const item of items) {
    const pick = (tag: string) => {
      const match = item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
      return match?.[1] ? decodeXml(match[1]) : null;
    };
    const title = pick("title");
    const link = pick("link");
    if (!title || !link) continue;
    const pubDate = pick("pubDate");
    const parsed = pubDate ? new Date(pubDate) : null;
    rows.push({
      provider: "fedrss",
      externalId: link,
      kind,
      title,
      summary: pick("description")?.slice(0, 600) ?? null,
      agency: "Federal Reserve Board",
      publishedAt: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : pubDate,
      effectiveDate: null,
      commentCloseDate: null,
      url: link,
    });
  }
  return rows;
}

const MONTHS: Record<string, number> = {
  January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
  July: 7, August: 8, September: 9, October: 10, November: 11, December: 12,
};

async function collectFedRss(ctx: Ctx): Promise<CollectResult> {
  const monetaryUrl = "https://www.federalreserve.gov/feeds/press_monetary.xml";
  const allUrl = "https://www.federalreserve.gov/feeds/press_all.xml";
  const calendarUrl = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm";
  const [monetary, all] = await Promise.all([fetchWithRetry(monetaryUrl), fetchWithRetry(allUrl)]);
  const byLink = new Map<string, PolicyRow>();
  for (const row of parseRss(all.text, "fed_release")) byLink.set(row.externalId, row);
  for (const row of parseRss(monetary.text, "fed_monetary")) byLink.set(row.externalId, row);
  const rows = [...byLink.values()];

  // FOMC meeting + minutes dates from the Board's own calendar page.
  try {
    const calendar = await fetchWithRetry(calendarUrl);
    const text = decodeXml(calendar.text.replace(/<script[\s\S]*?<\/script>/gi, " "));
    const yearBlocks = text.split(/(\d{4}) FOMC Meetings/).slice(1);
    for (let i = 0; i + 1 < yearBlocks.length; i += 2) {
      const year = yearBlocks[i] ?? "";
      const block = yearBlocks[i + 1] ?? "";
      if (!/^\d{4}$/.test(year)) continue;
      const meetingRe = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2})-(\d{1,2})/g;
      let match: RegExpExecArray | null;
      while ((match = meetingRe.exec(block)) !== null) {
        const month = MONTHS[match[1] ?? ""] ?? 0;
        const startDay = match[2] ?? "";
        const endDay = match[3] ?? "";
        if (!month) continue;
        const mm = String(month).padStart(2, "0");
        const endDate = `${year}-${mm}-${endDay.padStart(2, "0")}`;
        rows.push({
          provider: "fedrss",
          externalId: `fomc-${endDate}`,
          kind: "fomc",
          title: `FOMC 회의 (${month}월 ${startDay}–${endDay}일)`,
          summary: "연방공개시장위원회 회의. 성명은 회의 마지막 날 발표됩니다.",
          agency: "Federal Reserve",
          publishedAt: endDate,
          effectiveDate: endDate,
          commentCloseDate: null,
          url: calendarUrl,
        });
      }
      const minutesRe = /Minutes: PDF \| HTML \(Released (January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})\)/g;
      while ((match = minutesRe.exec(block)) !== null) {
        const month = MONTHS[match[1] ?? ""] ?? 0;
        if (!month) continue;
        const date = `${match[3]}-${String(month).padStart(2, "0")}-${(match[2] ?? "").padStart(2, "0")}`;
        rows.push({
          provider: "fedrss",
          externalId: `fomc-minutes-${date}`,
          kind: "fomc_minutes",
          title: "FOMC 의사록 공개",
          summary: "직전 FOMC 회의 의사록이 공개되는 날입니다.",
          agency: "Federal Reserve",
          publishedAt: date,
          effectiveDate: date,
          commentCloseDate: null,
          url: calendarUrl,
        });
      }
    }
  } catch {
    // Calendar page failure must not sink the RSS collection; the missing
    // FOMC rows simply stay at their last stored state.
  }

  if (rows.length === 0) throw new ProviderError("연준 RSS에서 항목을 읽지 못했습니다.", monetary.status, monetaryUrl);
  const total = await savePolicyEvents(ctx, rows);
  return { endpoint: `${monetaryUrl} + ${allUrl}`, httpStatus: monetary.status, itemCount: total };
}


async function fetchQuote(
  ctx: Ctx,
  key: string,
  labelKo: string,
  group: string,
  candidates: string[],
  priceRange?: [number, number],
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const since = new Date(Date.now() - 6 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const errors: string[] = [];
  let lastError = "시세를 찾지 못했습니다.";
  for (const symbol of candidates) {
    try {
      const { content } = await ctx.tool.finance_ticker(symbol, { interval: "1d", since });
      const instrument = content.instrument;
      if (!instrument || instrument.price === null || instrument.price === undefined) {
        errors.push(`${symbol}: 가격 없음`);
        continue;
      }
      if (instrument.currency && instrument.currency !== "USD") {
        errors.push(`${symbol}: 다른 통화(${instrument.currency}) 종목으로 매칭되어 제외`);
        continue;
      }
      if (priceRange && (instrument.price < priceRange[0] || instrument.price > priceRange[1])) {
        errors.push(
          `${symbol}: ${instrument.name ?? "이름 없음"} 가격 ${instrument.price}이(가) 예상 범위 밖이라 다른 종목 매칭으로 판단해 제외`,
        );
        continue;
      }
      const points = (instrument.history?.points ?? [])
        .filter((p) => p.date && p.close !== null && p.close !== undefined)
        .map((p) => ({ date: (p.date ?? "").slice(0, 10), close: p.close as number }));
      // Finnhub owns the displayed price when it has collected one; this
      // channel then only refreshes the daily history and the name, so a
      // history refresh never overwrites a Finnhub quote (and the DIA
      // wrong-instrument match here can never blank a good DIA price).
      const existingRows = await db
        .select()
        .from(schema.quotes)
        .where(eq(schema.quotes.symbol, key))
        .limit(1);
      const existing = existingRows[0];
      const keepFinnhub = existing?.source === "finnhub" && existing.price !== null;
      const row = keepFinnhub
        ? {
            symbol: key,
            labelKo,
            groupName: group,
            name: instrument.name ?? existing.name,
            price: existing.price,
            change: existing.change,
            changePercent: existing.changePercent,
            currency: existing.currency ?? instrument.currency ?? null,
            marketStatus: existing.marketStatus,
            asOf: existing.asOf,
            historyJson: points.length > 0 ? JSON.stringify(points) : existing.historyJson,
            fetchedAt: existing.fetchedAt,
            lastError: null,
            source: existing.source,
            dayOpen: existing.dayOpen,
            dayHigh: existing.dayHigh,
            dayLow: existing.dayLow,
            prevClose: existing.prevClose,
          }
        : {
            symbol: key,
            labelKo,
            groupName: group,
            name: instrument.name,
            price: instrument.price,
            change: instrument.change ?? null,
            changePercent: instrument.change_percent ?? null,
            currency: instrument.currency ?? null,
            marketStatus: instrument.market_status ?? null,
            asOf: instrument.as_of ?? null,
            historyJson: points.length > 0 ? JSON.stringify(points) : null,
            fetchedAt: new Date(),
            lastError: null,
            source: "finance",
            dayOpen: null,
            dayHigh: null,
            dayLow: null,
            prevClose: null,
          };
      await db
        .insert(schema.quotes)
        .values(row)
        .onConflictDoUpdate({ target: schema.quotes.symbol, set: row });
      return true;
    } catch (error) {
      errors.push(`${symbol}: ${String(error).slice(0, 120)}`);
    }
  }
  lastError = errors.join(" / ") || lastError;
  // Record the failure on the row without wiping the last good price.
  // When Finnhub already supplied a price, a history-channel miss (the
  // DIA wrong-instrument match) is not a user-facing error.
  const existingRows = await db
    .select({ price: schema.quotes.price, source: schema.quotes.source })
    .from(schema.quotes)
    .where(eq(schema.quotes.symbol, key))
    .limit(1);
  const hasFinnhubPrice = existingRows[0]?.source === "finnhub" && existingRows[0].price !== null;
  await db
    .insert(schema.quotes)
    .values({ symbol: key, labelKo, groupName: group, lastError: hasFinnhubPrice ? null : lastError })
    .onConflictDoUpdate({
      target: schema.quotes.symbol,
      set: { labelKo, groupName: group, lastError: hasFinnhubPrice ? null : lastError },
    });
  return hasFinnhubPrice;
}

async function collectQuotes(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const watch = await db.select().from(schema.watchlist);
  const jobs: { key: string; labelKo: string; group: string; candidates: string[]; priceRange?: [number, number] }[] = [
    ...INSTRUMENTS.map((i) => ({
      key: i.key,
      labelKo: i.labelKo,
      group: i.group,
      candidates: i.candidates,
      priceRange: i.priceRange,
    })),
    // A watchlist ticker that is also a tracked instrument keeps the
    // instrument definition (label/group); the watchlist still lists it.
    ...watch
      .filter((w) => !INSTRUMENTS.some((i) => i.key === w.ticker))
      .map((w) => ({ key: w.ticker, labelKo: w.ticker, group: "watchlist", candidates: [w.ticker] })),
  ];
  // Drop quote rows for instruments no longer tracked (definition changes).
  const tracked = new Set(jobs.map((j) => j.key));
  const existing = await db.select({ symbol: schema.quotes.symbol, groupName: schema.quotes.groupName }).from(schema.quotes);
  const stale = existing.filter((r) => r.groupName !== "watchlist" && !tracked.has(r.symbol)).map((r) => r.symbol);
  if (stale.length > 0) await db.delete(schema.quotes).where(inArray(schema.quotes.symbol, stale));
  let okCount = 0;
  // Small batches: the finance channel is a managed tool, not a bulk API.
  for (let i = 0; i < jobs.length; i += 5) {
    const batch = jobs.slice(i, i + 5);
    const results = await Promise.all(
      batch.map((job) => fetchQuote(ctx, job.key, job.labelKo, job.group, job.candidates, job.priceRange)),
    );
    okCount += results.filter(Boolean).length;
  }
  if (okCount === 0) {
    throw new ProviderError("모든 시세 조회가 실패했습니다.", null, "ctx.tool.finance_ticker");
  }
  return { endpoint: "ctx.tool.finance_ticker", httpStatus: null, itemCount: okCount };
}

// --- Congress.gov (key in settings) and FRED/BEA (Secure Vault connectors) ---
// Keys live only in the settings table. They are interpolated into the
// request URL at call time and never written to logs or responses; log
// endpoints are recorded without the key.

async function readSetting(ctx: Ctx, key: string): Promise<string | null> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, key))
    .limit(1);
  return rows[0]?.value ?? null;
}


export async function hasApiKey(ctx: Ctx, provider: ProviderId): Promise<boolean> {
  const setting = PROVIDER_META[provider].keySetting;
  if (!setting) return false;
  const value = await readSetting(ctx, setting);
  return value !== null && value.length > 0;
}

// FRED / BEA / Congress.gov are collected by an agent task running the
// Secure Vault connector helpers (custom.fred / custom.bea /
// custom.congress-gov), which writes back through ingest actions — the
// API keys never enter this Space. runProvider therefore never collects
// them directly; it only serves the mock-failure drill for them.
async function collectViaConnector(provider: ProviderId): Promise<CollectResult> {
  throw new ProviderError(
    `${provider} 수집은 커넥터 에이전트 작업으로 실행됩니다.`,
    null,
    provider === "fred"
      ? "https://api.stlouisfed.org/fred/series/observations"
      : provider === "congress"
        ? "https://api.congress.gov/v3/bill"
        : provider === "finnhub"
          ? "https://finnhub.io/api/v1/quote"
          : "https://apps.bea.gov/api/data/",
  );
}


// --- V1.0 calendar: official release schedules ---
// BEA schedule page, Census list-view, EIA weekly petroleum schedule
// (standard Wednesday 10:30 ET + published holiday exceptions),
// TreasuryDirect announced auctions, and FOMC dates already stored from
// the Board's calendar page. BLS blocks direct fetches from this
// environment (HTTP 403 verified) and earnings dates need IR checks, so
// those arrive through the agent task + ingestCalendarEvents instead.

export interface CalendarEventInput {
  id: string;
  source: string;
  kind: string;
  titleKo: string;
  titleEn?: string | null;
  eventDate: string; // YYYY-MM-DD America/New_York
  eventTimeEt?: string | null; // HH:MM
  referencePeriod?: string | null;
  confirmed?: boolean;
  sourceUrl: string;
  relatedSeries?: string | null;
  consensusValue?: number | null;
  consensusNote?: string | null;
}

// Eastern wall time -> UTC instant, DST-correct via Intl.

export async function saveCalendarEvents(
  ctx: Ctx,
  events: CalendarEventInput[],
): Promise<{ saved: number; changed: number }> {
  if (events.length === 0) return { saved: 0, changed: 0 };
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const existing = await db
    .select()
    .from(schema.calendarEvents)
    .where(inArray(schema.calendarEvents.id, events.map((e) => e.id)));
  const byId = new Map(existing.map((r) => [r.id, r]));
  let changed = 0;
  const statements: BatchItem<"sqlite">[] = [];
  for (const event of events) {
    const prior = byId.get(event.id);
    // A moved date is a reschedule: keep the old date visible.
    const moved = prior !== undefined && prior.eventDate !== event.eventDate;
    if (moved) changed += 1;
    const row = {
      id: event.id,
      source: event.source,
      kind: event.kind,
      titleKo: event.titleKo,
      titleEn: event.titleEn ?? null,
      eventDate: event.eventDate,
      eventTimeEt: event.eventTimeEt ?? null,
      startsAtUtc: easternToUtcIso(event.eventDate, event.eventTimeEt),
      referencePeriod: event.referencePeriod ?? null,
      confirmed: event.confirmed ?? true,
      sourceUrl: event.sourceUrl,
      relatedSeries: event.relatedSeries ?? null,
      consensusValue: event.consensusValue ?? null,
      consensusNote: event.consensusNote ?? null,
      previousDate: moved ? (prior?.eventDate ?? null) : (prior?.previousDate ?? null),
      changeNote: moved
        ? `일정 변경: ${prior?.eventDate} → ${event.eventDate} (공식 일정 재수집에서 확인)`
        : (prior?.changeNote ?? null),
      firstSeenAt: prior?.firstSeenAt ?? now,
      updatedAt: now,
    };
    statements.push(
      db
        .insert(schema.calendarEvents)
        .values(row)
        .onConflictDoUpdate({ target: schema.calendarEvents.id, set: row }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return { saved: events.length, changed };
}

function htmlToText(html: string): string {
  return decodeXml(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " "));
}

const MONTH_NAME_TO_NUM: Record<string, number> = MONTHS;
function parseUsDate(monthName: string, day: string, year: string): string | null {
  const month = MONTH_NAME_TO_NUM[monthName];
  if (!month) return null;
  return `${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`;
}
function to24h(hour: string, minute: string, ampm: string): string {
  let h = Number(hour) % 12;
  if (/pm/i.test(ampm)) h += 12;
  return `${String(h).padStart(2, "0")}:${minute}`;
}

async function collectBeaSchedule(): Promise<CalendarEventInput[]> {
  const url = "https://www.bea.gov/news/schedule";
  const { text } = await fetchWithRetry(url);
  const plain = htmlToText(text);
  const year = new Date().getUTCFullYear();
  const events: CalendarEventInput[] = [];
  // "December 23 8:30 AM News GDP (Third Estimate), ... 3rd Quarter 2026"
  const re = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}) (\d{1,2}):(\d{2}) (AM|PM) (?:News|Data) ([^]+?)(?= (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2} \d{1,2}:\d{2} (?:AM|PM)| Quick Links| Release Schedule|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const [, monthName = "", day = "", hour = "", minute = "", ampm = "", rawTitle = ""] = match;
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 160);
    if (!title) continue;
    // Schedule page shows the current year; a January date seen in
    // December belongs to next year.
    const monthNum = MONTH_NAME_TO_NUM[monthName] ?? 1;
    const eventYear = monthNum === 1 && new Date().getUTCMonth() === 11 ? year + 1 : year;
    const date = parseUsDate(monthName, day, String(eventYear));
    if (!date) continue;
    const related = /Gross Domestic Product|GDP/i.test(title)
      ? "bea:GDP_GROWTH_Q"
      : /Personal Income/i.test(title)
        ? "bea:PERSONAL_INCOME_M"
        : null;
    events.push({
      id: `bea:${date}:${title.slice(0, 40)}`,
      source: "bea",
      kind: "indicator",
      titleKo: `BEA 발표: ${title}`,
      titleEn: title,
      eventDate: date,
      eventTimeEt: to24h(hour, minute, ampm),
      confirmed: true,
      sourceUrl: url,
      relatedSeries: related,
    });
  }
  return events;
}

const CENSUS_SERIES: [RegExp, string][] = [
  [/Retail and Food Services/i, "fred:RSAFS"],
  [/New Residential Construction|Housing Starts/i, "fred:HOUST"],
];
async function collectCensusSchedule(): Promise<CalendarEventInput[]> {
  const url = "https://www.census.gov/economic-indicators/calendar-listview.html";
  const { text } = await fetchWithRetry(url);
  const plain = htmlToText(text);
  const events: CalendarEventInput[] = [];
  // "... January 15, 2027 8:30 AM December 2026 A202701150830 A202612 Advance Monthly Sales..."
  const re = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2}) (AM|PM) ([A-Za-z]+ \d{4}|[A-Za-z]+ Quarter \d{4}) A\d+ A\d+ ([^]+?)(?= (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4} \d{1,2}:\d{2} (?:AM|PM)|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const [, monthName = "", day = "", year = "", hour = "", minute = "", ampm = "", period = "", rawTitle = ""] = match;
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 160);
    const date = parseUsDate(monthName, day, year);
    if (!date || !title) continue;
    const related = CENSUS_SERIES.find(([pattern]) => pattern.test(title))?.[1] ?? null;
    events.push({
      id: `census:${date}:${title.slice(0, 40)}`,
      source: "census",
      kind: "indicator",
      titleKo: `센서스국 발표: ${title}`,
      titleEn: title,
      eventDate: date,
      eventTimeEt: to24h(hour, minute, ampm),
      referencePeriod: period,
      confirmed: true,
      sourceUrl: url,
      relatedSeries: related,
    });
    if (events.length >= 80) break;
  }
  return events;
}

async function collectEiaSchedule(): Promise<CalendarEventInput[]> {
  const url = "https://www.eia.gov/petroleum/supply/weekly/schedule.php";
  const { text } = await fetchWithRetry(url);
  const plain = htmlToText(text);
  // Holiday exceptions: "Data for the week ending Jan 16, 2026 | alternate
  // release Jan 22, 2026 Thursday 12:00 p.m. | MLK Day"
  const exceptions = new Map<string, { date: string; time: string }>();
  const re = /(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4}) (January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4}) (?:Monday|Tuesday|Wednesday|Thursday|Friday) (\d{1,2}):(\d{2}) (a\.m\.|p\.m\.)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(plain)) !== null) {
    const weekEnding = parseUsDate(match[1] ?? "", match[2] ?? "", match[3] ?? "");
    const altDate = parseUsDate(match[4] ?? "", match[5] ?? "", match[6] ?? "");
    if (!weekEnding || !altDate) continue;
    exceptions.set(weekEnding, {
      date: altDate,
      time: to24h(match[7] ?? "12", match[8] ?? "00", (match[9] ?? "").startsWith("p") ? "PM" : "AM"),
    });
  }
  // Standard release: Wednesday 10:30 ET for the week ending the prior
  // Friday, per the same official page; exceptions override.
  const events: CalendarEventInput[] = [];
  const today = new Date();
  for (let i = 0; i < 70; i += 1) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    if (day.getUTCDay() !== 3) continue; // Wednesday
    const wednesday = day.toISOString().slice(0, 10);
    const friday = new Date(day.getTime() - 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const exception = exceptions.get(friday);
    events.push({
      id: `eia:wpsr:${friday}`,
      source: "eia",
      kind: "indicator",
      titleKo: "EIA 주간 석유 현황 보고 (원유 재고)",
      titleEn: "Weekly Petroleum Status Report",
      eventDate: exception?.date ?? wednesday,
      eventTimeEt: exception?.time ?? "10:30",
      referencePeriod: `week ending ${friday}`,
      confirmed: true,
      sourceUrl: url,
      relatedSeries: "fred:DCOILWTICO",
    });
    if (events.length >= 10) break;
  }
  return events;
}

async function collectTreasuryAuctions(): Promise<CalendarEventInput[]> {
  const url = "https://www.treasurydirect.gov/TA_WS/securities/announced?format=json";
  const { text } = await fetchWithRetry(url);
  const payload: unknown = JSON.parse(text);
  if (!Array.isArray(payload)) return [];
  const events: CalendarEventInput[] = [];
  for (const row of payload) {
    if (!isRecord(row)) continue;
    const closeDate = asString(row.competitiveAuctionCloseDate)?.slice(0, 10);
    const closeTime = asString(row.competitiveAuctionCloseTime);
    const description = asString(row.securityDescription) ?? asString(row.securityTerm);
    const cusip = asString(row.cusip);
    if (!closeDate || !description || !cusip) continue;
    const timeMatch = closeTime?.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    const offering = asNumber(row.offeringAmount);
    events.push({
      id: `treasury:auction:${cusip}`,
      source: "treasury",
      kind: "auction",
      titleKo: `국채 입찰: ${description}${offering ? ` ($${(offering / 1e9).toFixed(0)}B)` : ""}`,
      titleEn: `${description} auction`,
      eventDate: closeDate,
      eventTimeEt: timeMatch ? to24h(timeMatch[1] ?? "1", timeMatch[2] ?? "00", timeMatch[3] ?? "PM") : null,
      referencePeriod: cusip,
      confirmed: true,
      sourceUrl: "https://www.treasurydirect.gov/auctions/announcements-data-results/",
      relatedSeries: null,
    });
  }
  return events.slice(0, 60);
}

async function collectCalendar(ctx: Ctx): Promise<CollectResult> {
  const sources: [string, () => Promise<CalendarEventInput[]>][] = [
    ["BEA", collectBeaSchedule],
    ["Census", collectCensusSchedule],
    ["EIA", collectEiaSchedule],
    ["TreasuryDirect", collectTreasuryAuctions],
  ];
  const settled = await Promise.allSettled(sources.map(([, fn]) => fn()));
  const events: CalendarEventInput[] = [];
  const failures: string[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") events.push(...result.value);
    else failures.push(`${sources[i]?.[0]}: ${String(result.reason).slice(0, 120)}`);
  });
  // FOMC meeting/minutes dates already stored from the Board calendar.
  const db = ctx.db<typeof schema>();
  const fomcRows = await db
    .select()
    .from(schema.policyEvents)
    .where(inArray(schema.policyEvents.kind, ["fomc", "fomc_minutes"]));
  for (const row of fomcRows) {
    if (!row.effectiveDate) continue;
    events.push({
      id: `fed:${row.externalId}`,
      source: "fed",
      kind: row.kind,
      titleKo: row.title,
      eventDate: row.effectiveDate,
      eventTimeEt: row.kind === "fomc" ? "14:00" : "14:00",
      confirmed: true,
      sourceUrl: row.url,
      relatedSeries: "fred:DFF",
    });
  }
  // Federal Register comment deadlines as calendar entries.
  const deadlineRows = await db
    .select()
    .from(schema.policyEvents)
    .where(eq(schema.policyEvents.kind, "proposed_rule"));
  const today = new Date().toISOString().slice(0, 10);
  for (const row of deadlineRows) {
    if (!row.commentCloseDate || row.commentCloseDate < today) continue;
    events.push({
      id: `fedreg:deadline:${row.externalId}`,
      source: "fedreg",
      kind: "deadline",
      titleKo: `규제 의견 제출 마감: ${row.title.slice(0, 80)}`,
      titleEn: row.title,
      eventDate: row.commentCloseDate,
      eventTimeEt: null,
      confirmed: true,
      sourceUrl: row.url,
    });
  }
  if (events.length === 0) {
    throw new ProviderError(
      `공식 일정 수집 실패: ${failures.join(" / ") || "일정 없음"}`,
      null,
      "calendar (BEA/Census/EIA/TreasuryDirect)",
    );
  }
  const { saved } = await saveCalendarEvents(ctx, events);
  return {
    endpoint: `BEA/Census/EIA/TreasuryDirect/Fed 일정${failures.length ? ` (부분 실패: ${failures.join(" / ")})` : ""}`,
    httpStatus: 200,
    itemCount: saved,
  };
}

// --- Bills: stage derivation from the full action list ---
export type BillStage =
  | "introduced" | "committee" | "passed_house" | "passed_senate"
  | "passed_both" | "presented" | "signed" | "law" | "vetoed" | "other";

export const BILL_STAGE_LABELS: Record<BillStage, string> = {
  introduced: "발의",
  committee: "위원회 심의",
  passed_house: "하원 통과",
  passed_senate: "상원 통과",
  passed_both: "양원 통과",
  presented: "대통령 송부",
  signed: "대통령 서명",
  law: "법률 발효",
  vetoed: "거부권 행사",
  other: "진행 중",
};

export function deriveBillStage(
  actions: { text?: string | null }[],
  laws: unknown[],
  originChamber: string | null,
): BillStage {
  const texts = actions.map((a) => a.text ?? "");
  const has = (re: RegExp) => texts.some((t) => re.test(t));
  if (laws.length > 0 || has(/became public law|became private law/i)) return "law";
  if (has(/vetoed by president/i)) return "vetoed";
  if (has(/signed by president/i)) return "signed";
  if (has(/presented to president/i)) return "presented";
  const passedHouse = has(/passed house|agreed to in house/i);
  const passedSenate = has(/passed senate|agreed to in senate/i);
  if (passedHouse && passedSenate) return "passed_both";
  if (passedHouse) return "passed_house";
  if (passedSenate) return "passed_senate";
  if (has(/reported by|placed on .* calendar|committee.*discharged|hearings? held|markup/i)) return "committee";
  if (has(/referred to|introduced in/i)) return "committee";
  void originChamber;
  return texts.length > 0 ? "introduced" : "other";
}

export function billUrl(congress: number, type: string, number: string): string {
  const slug =
    type === "HR" ? "house-bill"
    : type === "S" ? "senate-bill"
    : type === "HRES" ? "house-resolution"
    : type === "SRES" ? "senate-resolution"
    : type === "HJRES" ? "house-joint-resolution"
    : type === "SJRES" ? "senate-joint-resolution"
    : type === "HCONRES" ? "house-concurrent-resolution"
    : type === "SCONRES" ? "senate-concurrent-resolution"
    : "house-bill";
  return `https://www.congress.gov/bill/${congress}th-congress/${slug}/${number}`;
}

// tested and bot-blocks this environment; Finnhub candles are premium;
// the Muse finance channel returns closes only for a limited window.
export interface NasdaqHistoryResult {
  total: number;
  failures: string[];
  perSymbol: Record<string, { saved: number; totalRecords: number | null; first: string | null; last: string | null }>;
}

// Circuit breaker shared across lanes: when Nasdaq stops answering
// (observed 2026-12-17/18: TLS/HTTP tarpit, 0 bytes for 60s+ on both
// the screener and historical endpoints), every further request just
// burns its full timeout and keeps hammering a throttled egress IP,
// which prolongs the block. After a run of consecutive timeouts the
// chunk stops early; unprocessed symbols keep their stored state and
// the next scheduled run resumes them.
interface NasdaqCircuit {
  consecutiveTimeouts: number;
  tripped: boolean;
}
const NASDAQ_CIRCUIT_TIMEOUT_LIMIT = 6;

// P0-4 gap-fill rule: price_history is keyed (symbol, date, source),
// so sources coexist. Official Nasdaq bars always upsert their own
// source row. Gap-fill sources (yahoo, finance) write only dates no
// other source covers — they never create a parallel copy beside an
// official bar, and a later official bar lands beside the gap-fill
// row, with price_history_canonical switching the read to Nasdaq.
// Returns the dates already covered by a source other than `source`.
async function datesCoveredByOtherSources(
  db: ReturnType<Ctx["db"]>,
  symbol: string,
  source: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ date: schema.priceHistory.date, source: schema.priceHistory.source })
    .from(schema.priceHistory) // raw-source-coverage: gap-fill guard
    .where(eq(schema.priceHistory.symbol, symbol));
  const covered = new Set<string>();
  for (const r of rows) {
    if (r.source !== source) covered.add(r.date);
  }
  return covered;
}

export async function collectNasdaqHistory(
  ctx: Ctx,
  symbols: { key: string; group: string; fromDate?: string }[],
  fromDate: string,
  onSymbol?: (symbol: string, saved: number, totalRecords: number | null) => Promise<void>,
  options: {
    concurrency?: number;
    syncQuotes?: boolean;
    delayMs?: number;
    circuit?: NasdaqCircuit;
  } = {},
): Promise<NasdaqHistoryResult> {
  const circuit = options.circuit ?? { consecutiveTimeouts: 0, tripped: false };
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 1));
  if (concurrency > 1 && symbols.length > 1) {
    // Round-robin split into sequential lanes; each lane keeps its own
    // inter-request delay, so aggregate rate stays bounded.
    const lanes: { key: string; group: string; fromDate?: string }[][] = Array.from(
      { length: concurrency },
      () => [],
    );
    symbols.forEach((symbol, i) => lanes[i % concurrency]?.push(symbol));
    const parts = await Promise.all(
      lanes
        .filter((lane) => lane.length > 0)
        .map((lane) =>
          collectNasdaqHistory(ctx, lane, fromDate, onSymbol, { ...options, concurrency: 1, circuit }),
        ),
    );
    const merged: NasdaqHistoryResult = { total: 0, failures: [], perSymbol: {} };
    for (const part of parts) {
      merged.total += part.total;
      for (const failure of part.failures) {
        // The circuit-breaker stop note is identical per lane.
        if (!merged.failures.includes(failure)) merged.failures.push(failure);
      }
      Object.assign(merged.perSymbol, part.perSymbol);
    }
    return merged;
  }
  const db = ctx.db<typeof schema>();
  const failures: string[] = [];
  const perSymbol: NasdaqHistoryResult["perSymbol"] = {};
  let total = 0;
  for (const { key, group, fromDate: symbolFrom } of symbols) {
    if (circuit.tripped) {
      failures.push("Nasdaq 무응답(연속 시간 초과)으로 이번 청크를 중단했습니다. 남은 종목은 다음 수집에서 이어서 수집합니다.");
      break;
    }
    const assetClass = group === "stock" || group === "watchlist" || group === "universe" ? "stocks" : "etf";
    try {
      // Dual-class tickers are spelled differently per vendor surface
      // (BF.B in the constituent list, BF/B on Nasdaq). Try the dot,
      // slash and dash spellings; bars are stored under the canonical
      // constituent-list key either way.
      const spellings = [...new Set([key, key.replace(/\./g, "/"), key.replace(/\./g, "-")])];
      let rows: unknown[] = [];
      let totalRecords: number | null = null;
      for (const spelling of spellings) {
        const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(spelling)}/historical?assetclass=${assetClass}&fromdate=${symbolFrom ?? fromDate}&limit=99999`;
        // Healthy historical responses land in ~1-2s even for 10y of
        // bars; 12s with one retry bounds a tarpit symbol at ~25s
        // (was 41s at 20s, 184s before that), so the circuit breaker
        // trips sooner and lanes return to symbols that can succeed.
        // The request RATE is unchanged (4 lanes x 300ms): raising it
        // is what preceded Nasdaq tarpitting this egress IP.
        const { text } = await fetchWithRetry(url, {
          headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
          timeoutMs: 12000,
          retries: 1,
        });
        circuit.consecutiveTimeouts = 0;
        const payload: unknown = JSON.parse(text);
        const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
        const table = data && isRecord(data.tradesTable) ? data.tradesTable : null;
        rows = table && Array.isArray(table.rows) ? table.rows : [];
        totalRecords = data ? asNumber(data.totalRecords) : null;
        if (rows.length > 0) break;
      }
      const parsed: { date: string; open: number | null; high: number | null; low: number | null; close: number; volume: number | null }[] = [];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const rawDate = asString(row.date);
        const close = asNumber(String(row.close ?? "").replace(/[$,]/g, ""));
        if (!rawDate || close === null) continue;
        const m = rawDate.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (!m) continue;
        const num = (v: unknown) => asNumber(String(v ?? "").replace(/[$,]/g, ""));
        parsed.push({
          date: `${m[3]}-${m[1]}-${m[2]}`,
          open: num(row.open),
          high: num(row.high),
          low: num(row.low),
          close,
          volume: num(row.volume),
        });
      }
      if (parsed.length === 0) {
        failures.push(`${key}: Nasdaq가 일봉을 반환하지 않았습니다.`);
        continue;
      }
      parsed.sort((a, b) => a.date.localeCompare(b.date));
      const now = new Date();
      const statements: BatchItem<"sqlite">[] = [];
      for (let i = 0; i < parsed.length; i += 400) {
        statements.push(
          db
            .insert(schema.priceHistory)
            .values(parsed.slice(i, i + 400).map((r) => ({ symbol: key, ...r, source: "nasdaq", fetchedAt: now })))
            .onConflictDoUpdate({
              target: [
                schema.priceHistory.symbol,
                schema.priceHistory.date,
                schema.priceHistory.source,
              ],
              set: {
                open: sql`excluded.open`,
                high: sql`excluded.high`,
                low: sql`excluded.low`,
                close: sql`excluded.close`,
                volume: sql`excluded.volume`,
                fetchedAt: now,
              },
            }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // Keep the quotes historyJson (chart/returns) in sync with the full
      // close history so existing panels gain the long range too. Universe
      // symbols skip this: quotes holds only the tracked 24 + watchlist,
      // and collectQuotes prunes anything else.
      if (options.syncQuotes !== false) {
        const historyJson = JSON.stringify(parsed.map((r) => ({ date: r.date, close: r.close })));
        await db
          .insert(schema.quotes)
          .values({ symbol: key, labelKo: key, groupName: group, historyJson })
          .onConflictDoUpdate({ target: schema.quotes.symbol, set: { historyJson } });
      }
      total += parsed.length;
      perSymbol[key] = {
        saved: parsed.length,
        totalRecords,
        first: parsed[0]?.date ?? null,
        last: parsed[parsed.length - 1]?.date ?? null,
      };
      if (onSymbol) await onSymbol(key, parsed.length, totalRecords);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("시간 초과")) {
        circuit.consecutiveTimeouts += 1;
        if (circuit.consecutiveTimeouts >= NASDAQ_CIRCUIT_TIMEOUT_LIMIT) {
          circuit.tripped = true;
        }
      }
      failures.push(`${key}: ${message}`.slice(0, 200));
    }
    await new Promise((r) => setTimeout(r, options.delayMs ?? 350));
  }
  return { total, failures, perSymbol };
}

// --- Top-500 universe: S&P 500 constituents + Nasdaq screener caps ---
// Constituent list source: the datasets/s-and-p-500-companies CSV, a
// maintained mirror of Wikipedia's "List of S&P 500 companies" (503
// tickers incl. dual share classes, verified live 2026-12-14). S&P Dow
// Jones Indices does not publish a free machine-readable constituent
// file; this is labeled as a secondary source wherever shown. Market
// caps come from Nasdaq's official screener download (same vendor as
// the daily bars); its per-ticker cap double-counts dual classes, so
// cap-weighted aggregates are approximate and labeled as such.
export const UNIVERSE_LIST_URL =
  "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv";
export const UNIVERSE_SCREENER_URL =
  "https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&offset=0&download=true";
export const UNIVERSE_LIST_PAGE = "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies";

// Minimal RFC-4180 CSV parser (quoted fields, embedded commas/newlines).
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.length > 1 || (row[0] ?? "") !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export interface UniverseRefreshResult {
  members: number;
  added: number;
  deactivated: number;
  withMarketCap: number;
}

// Refresh the constituent list + vendor market caps. Members that left
// the index are deactivated, never deleted (price history provenance).
export async function refreshUniverse(ctx: Ctx): Promise<UniverseRefreshResult> {
  const db = ctx.db<typeof schema>();
  const [listRes, screenerRes] = await Promise.all([
    fetchWithRetry(UNIVERSE_LIST_URL, { timeoutMs: 30000, retries: 2 }),
    // Screener caps are an enrichment (see below): a Nasdaq timeout
    // must not sink the constituent refresh or the price chunk after
    // it, so this fetch is non-fatal and bounded at ~41s worst case
    // (healthy screener answers in a few seconds; 45s only prolonged
    // tarpit runs that block the worker).
    fetchWithRetry(UNIVERSE_SCREENER_URL, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      timeoutMs: 20000,
      retries: 1,
    }).catch(() => null),
  ]);
  const rows = parseCsv(listRes.text);
  const header = rows[0] ?? [];
  const col = (name: string) => header.indexOf(name);
  const [cSymbol, cName, cSector, cSub, cAdded, cCik] = [
    col("Symbol"), col("Security"), col("GICS Sector"), col("GICS Sub-Industry"),
    col("Date added"), col("CIK"),
  ];
  if (cSymbol < 0 || cName < 0) {
    throw new ProviderError("S&P 500 구성종목 CSV 형식을 읽지 못했습니다.", listRes.status, UNIVERSE_LIST_URL);
  }
  const constituents = rows.slice(1)
    .map((r) => ({
      symbol: (r[cSymbol] ?? "").trim().toUpperCase(),
      name: (r[cName] ?? "").trim(),
      sector: cSector >= 0 ? (r[cSector] ?? "").trim() || null : null,
      subIndustry: cSub >= 0 ? (r[cSub] ?? "").trim() || null : null,
      dateAdded: cAdded >= 0 ? (r[cAdded] ?? "").trim() || null : null,
      cik: cCik >= 0 ? (r[cCik] ?? "").trim() || null : null,
    }))
    .filter((r) => /^[A-Z][A-Z0-9.]{0,9}$/.test(r.symbol) && r.name.length > 0);
  if (constituents.length < 450 || constituents.length > 560) {
    throw new ProviderError(
      `S&P 500 구성종목 수가 예상 범위 밖입니다 (${constituents.length}개). 기존 목록을 유지합니다.`,
      listRes.status,
      UNIVERSE_LIST_URL,
    );
  }
  // Nasdaq screener: symbol -> market cap (BRK/B form normalized to BRK.B).
  const caps = new Map<string, number>();
  try {
    if (!screenerRes) throw new Error("screener unavailable");
    const payload: unknown = JSON.parse(screenerRes.text);
    const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
    const screenerRows = data && Array.isArray(data.rows) ? data.rows : [];
    for (const row of screenerRows) {
      if (!isRecord(row)) continue;
      const symbol = (asString(row.symbol) ?? "").trim().toUpperCase().replace(/\//g, ".");
      const cap = asNumber(row.marketCap);
      if (symbol && cap !== null && cap > 0) caps.set(symbol, cap);
    }
  } catch {
    // Caps are an enrichment; the constituent list still refreshes and
    // previously stored caps stay in place.
  }
  const now = new Date();
  const existing = await db.select({
    symbol: schema.universeMembers.symbol,
    marketCap: schema.universeMembers.marketCap,
    marketCapSource: schema.universeMembers.marketCapSource,
    securityType: schema.universeMembers.securityType,
    firstSeenAt: schema.universeMembers.firstSeenAt,
    active: schema.universeMembers.active,
  }).from(schema.universeMembers);
  const existingBySymbol = new Map(existing.map((m) => [m.symbol, m]));
  const seen = new Set<string>();
  let added = 0;
  let withMarketCap = 0;
  // Multi-row upserts (200 rows/statement) instead of one statement
  // per constituent: list refresh cost stops scaling with statement
  // count as the universe grows.
  type MemberValues = typeof schema.universeMembers.$inferInsert;
  const valueRows: MemberValues[] = [];
  const statements: BatchItem<"sqlite">[] = [];
  for (const c of constituents) {
    seen.add(c.symbol);
    const prior = existingBySymbol.get(c.symbol);
    if (!prior) added += 1;
    const vendorCap = caps.get(c.symbol) ?? null;
    // Vendor cap wins; otherwise keep the prior effective cap, which may
    // be the derived shares-x-price figure (source preserved below).
    const cap = vendorCap ?? prior?.marketCap ?? null;
    if (cap !== null) withMarketCap += 1;
    const values = {
      symbol: c.symbol,
      name: c.name,
      sector: c.sector,
      subIndustry: c.subIndustry,
      cik: c.cik,
      dateAdded: c.dateAdded,
      marketCap: cap,
      marketCapSource: vendorCap !== null ? "nasdaq" : (prior?.marketCapSource ?? null),
      active: true,
      listed: true,
      inSp500: true,
      securityType: prior?.securityType ?? "common",
      firstSeenAt: prior?.firstSeenAt ?? now,
      lastSeenAt: now,
    };
    valueRows.push(values);
  }
  for (let i = 0; i < valueRows.length; i += 200) {
    statements.push(
      db.insert(schema.universeMembers).values(valueRows.slice(i, i + 200)).onConflictDoUpdate({
        target: schema.universeMembers.symbol,
        set: {
          name: sql`excluded.name`, sector: sql`excluded.sector`,
          subIndustry: sql`excluded.sub_industry`, cik: sql`excluded.cik`,
          dateAdded: sql`excluded.date_added`, marketCap: sql`excluded.market_cap`,
          marketCapSource: sql`excluded.market_cap_source`,
          active: true, listed: true, inSp500: true, lastSeenAt: now,
        },
      }),
    );
  }
  const leaving = existing.filter((m) => m.active && !seen.has(m.symbol)).map((m) => m.symbol);
  if (leaving.length > 0) {
    statements.push(
      db.update(schema.universeMembers).set({ active: false, inSp500: false })
        .where(inArray(schema.universeMembers.symbol, leaving)),
    );
  }
  const [firstStmt, ...restStmts] = statements;
  if (firstStmt) await db.batch([firstStmt, ...restStmts]);
  return { members: constituents.length, added, deactivated: leaving.length, withMarketCap };
}

export interface UniversePriceResult {
  mode: "backfill" | "recent";
  processed: number;
  succeeded: number;
  savedRows: number;
  failures: string[];
  members: number;
  backfilled: number;
  remainingBackfill: number;
}

// Chunked, resumable price collection for the universe. Backfill mode
// stores each symbol's full ~10y Nasdaq daily history (largest market
// cap first) and stamps priceBackfilledAt, so an interrupted run simply
// resumes with the next chunk. Recent mode upserts the last 45 days for
// the stalest symbols first (routine post-close refresh).
export async function collectUniversePrices(
  ctx: Ctx,
  mode: "backfill" | "recent",
  maxSymbols: number,
  scope: "sp500" | "full" = "sp500",
): Promise<UniversePriceResult> {
  const db = ctx.db<typeof schema>();
  const all = await db.select({
    symbol: schema.universeMembers.symbol,
    marketCap: schema.universeMembers.marketCap,
    active: schema.universeMembers.active,
    listed: schema.universeMembers.listed,
    inSp500: schema.universeMembers.inSp500,
    securityType: schema.universeMembers.securityType,
    grade: schema.universeMembers.grade,
    provisionalGrade: schema.universeMembers.provisionalGrade,
    priceRows: schema.universeMembers.priceRows,
    priceFirstDate: schema.universeMembers.priceFirstDate,
    priceLastDate: schema.universeMembers.priceLastDate,
    priceBackfilledAt: schema.universeMembers.priceBackfilledAt,
    priceFetchedAt: schema.universeMembers.priceFetchedAt,
  }).from(schema.universeMembers);
  // sp500: current constituents (historical scope). full: every listed
  // common-equity/ADR security, collected grade-first (core, extended,
  // watch, excluded, unclassified) then largest cap, so the most
  // analysable data lands first and an interrupted run resumes in order.
  const members = scope === "full"
    ? all.filter((m) => m.listed && isEquityType(m.securityType))
    : all.filter((m) => m.active);
  const byPriority = [...members].sort((a, b) => {
    const pa = gradePriority(a.grade, a.provisionalGrade);
    const pb = gradePriority(b.grade, b.provisionalGrade);
    return pa !== pb ? pa - pb : (b.marketCap ?? 0) - (a.marketCap ?? 0);
  });
  const byCap = [...members].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
  const targets = mode === "backfill"
    ? (scope === "full" ? byPriority : byCap)
        .filter((m) => m.priceBackfilledAt === null).slice(0, maxSymbols)
    : [...byCap]
        .sort((a, b) => (a.priceFetchedAt?.getTime() ?? 0) - (b.priceFetchedAt?.getTime() ?? 0))
        .slice(0, maxSymbols);
  const fromDate = mode === "backfill"
    ? "1990-01-01"
    : new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const targetBySymbol = new Map(targets.map((m) => [m.symbol, m]));
  const result = targets.length > 0
    ? await collectNasdaqHistory(
        ctx,
        targets.map((m) => ({ key: m.symbol, group: "universe" })),
        fromDate,
        // Stamp progress per symbol as soon as its bars are stored, so a
        // chunk cut short by a timeout still resumes after the last
        // completed symbol instead of re-collecting the whole chunk.
        async (symbol, saved) => {
          const member = targetBySymbol.get(symbol);
          if (!member) return;
          const stamp = new Date();
          await db.update(schema.universeMembers).set({
            priceBackfilledAt: mode === "backfill" ? stamp : member.priceBackfilledAt,
            priceFetchedAt: stamp,
            priceError: null,
            ...(mode === "backfill" ? { priceRows: Math.max(member.priceRows, saved) } : {}),
          }).where(eq(schema.universeMembers.symbol, symbol)).catch(() => undefined);
        },
        // 4 lanes x 300ms spacing keeps the aggregate rate near
        // 3-5 req/s; the previous 8 lanes x 100ms preceded Nasdaq
        // tarpitting this egress IP (2026-12-17/18).
        { concurrency: 4, syncQuotes: false, delayMs: 300 },
      )
    : { total: 0, failures: [], perSymbol: {} };
  // Vendor gap fallback: Nasdaq returns zero bars for a few tickers
  // (BF.B verified 2026-12-14). Fill those from the Muse finance
  // channel's daily closes, stored with source="finance" so the two
  // channels are never conflated.
  const fallbackSaved = new Map<string, number>();
  for (const failure of result.failures) {
    const symbol = failure.split(":")[0] ?? "";
    // Only real target symbols get the finance fallback; chunk-level
    // notes (e.g. the circuit-breaker stop) are not tickers.
    if (!symbol || !targetBySymbol.has(symbol) || result.perSymbol[symbol]) continue;
    // Full-universe backfill can fail on hundreds of illiquid tickers;
    // the per-symbol finance-channel fallback is reserved for S&P/core/
    // extended names. Other failures stay recorded and retry next chunk.
    const failedMember = targetBySymbol.get(symbol);
    if (
      scope === "full" && failedMember && !failedMember.inSp500
      && gradePriority(failedMember.grade, failedMember.provisionalGrade) > 1
    ) continue;
    const since = mode === "backfill"
      ? new Date(Date.now() - 10 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10)
      : fromDate;
    // Yahoo chart first (OHLCV + adjusted close, gap-fill only so
    // Nasdaq bars are never replaced), finance channel second.
    try {
      const yahoo = await collectYahooHistory(
        ctx, [symbol], mode === "backfill" ? "10y" : "1y", { delayMs: 0 },
      );
      if (yahoo.succeeded > 0 && yahoo.barRowsInserted > 0) {
        fallbackSaved.set(symbol, yahoo.barRowsInserted);
        result.perSymbol[symbol] = {
          saved: yahoo.barRowsInserted,
          totalRecords: yahoo.barRowsInserted,
          first: null,
          last: null,
        };
        result.total += yahoo.barRowsInserted;
        continue;
      }
    } catch {
      // Fall through to the finance channel.
    }
    for (const candidate of [symbol, symbol.replace(".", "-"), symbol.replace(".", "/")]) {
      try {
        const { content } = await ctx.tool.finance_ticker(candidate, { interval: "1d", since });
        const points = (content.instrument?.history?.points ?? [])
          .filter((p) => p.date && p.close !== null && p.close !== undefined)
          .map((p) => ({ date: (p.date ?? "").slice(0, 10), close: p.close as number }))
          .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date));
        if (points.length === 0) continue;
        // Gap-fill only (P0-4): never write a finance row beside an
        // existing Nasdaq/Yahoo bar for the same date.
        const covered = await datesCoveredByOtherSources(db, symbol, "finance");
        const gapPoints = points.filter((p) => !covered.has(p.date));
        const stamp = new Date();
        const statements: BatchItem<"sqlite">[] = [];
        for (let i = 0; i < gapPoints.length; i += 200) {
          statements.push(
            db.insert(schema.priceHistory)
              .values(gapPoints.slice(i, i + 200).map((p) => ({
                symbol, date: p.date, open: null, high: null, low: null,
                close: p.close, volume: null, source: "finance", fetchedAt: stamp,
              })))
              .onConflictDoUpdate({
                target: [
                  schema.priceHistory.symbol,
                  schema.priceHistory.date,
                  schema.priceHistory.source,
                ],
                set: { close: sql`excluded.close`, fetchedAt: stamp },
              }),
          );
        }
        const [firstStmt, ...restStmts] = statements;
        if (firstStmt) await db.batch([firstStmt, ...restStmts]);
        fallbackSaved.set(symbol, gapPoints.length);
        result.perSymbol[symbol] = {
          saved: gapPoints.length,
          totalRecords: points.length,
          first: points[0]?.date ?? null,
          last: points[points.length - 1]?.date ?? null,
        };
        result.total += gapPoints.length;
        break;
      } catch {
        // Try the next ticker form; final failure stays recorded below.
      }
    }
  }
  if (fallbackSaved.size > 0) {
    result.failures = result.failures.filter((f) => !fallbackSaved.has(f.split(":")[0] ?? ""));
  }
  const now = new Date();
  const failureBySymbol = new Map<string, string>();
  for (const failure of result.failures) {
    const symbol = failure.split(":")[0] ?? "";
    if (symbol) failureBySymbol.set(symbol, failure);
  }
  // Recompute stored coverage for every processed symbol from the actual
  // canonical price rows, so progress never claims more than is stored.
  const processedSymbols = targets.map((m) => m.symbol);
  const coverage = processedSymbols.length > 0
    ? await db
        .select({
          symbol: schema.priceHistoryCanonical.symbol,
          rows: sql<number>`count(*)`,
          first: sql<string | null>`min(${schema.priceHistoryCanonical.date})`,
          last: sql<string | null>`max(${schema.priceHistoryCanonical.date})`,
        })
        .from(schema.priceHistoryCanonical)
        .where(inArray(schema.priceHistoryCanonical.symbol, processedSymbols))
        .groupBy(schema.priceHistoryCanonical.symbol)
    : [];
  const coverageBySymbol = new Map(coverage.map((c) => [c.symbol, c]));
  const statements: BatchItem<"sqlite">[] = [];
  let succeeded = 0;
  for (const member of targets) {
    const saved = result.perSymbol[member.symbol];
    const cov = coverageBySymbol.get(member.symbol);
    if (saved) succeeded += 1;
    statements.push(
      db.update(schema.universeMembers).set({
        priceFirstDate: cov?.first ?? member.priceFirstDate,
        priceLastDate: cov?.last ?? member.priceLastDate,
        priceRows: cov?.rows ?? member.priceRows,
        priceBackfilledAt: mode === "backfill" && saved ? now : member.priceBackfilledAt,
        priceFetchedAt: now,
        priceError: saved ? null : (failureBySymbol.get(member.symbol) ?? "일봉 수집 실패").slice(0, 240),
      }).where(eq(schema.universeMembers.symbol, member.symbol)),
    );
  }
  const [firstStmt, ...restStmts] = statements;
  if (firstStmt) await db.batch([firstStmt, ...restStmts]);
  // Progress from the rows already loaded plus this chunk's result —
  // no second full-table read per chunk. Backfill targets were by
  // construction not yet backfilled, so successes add directly.
  const backfilledBefore = members.filter((m) => m.priceBackfilledAt !== null).length;
  const backfilled = mode === "backfill" ? backfilledBefore + succeeded : backfilledBefore;
  // Confirm grades for the symbols just collected from their stored bars.
  if (targets.length > 0) {
    await recomputeGrades(ctx, targets.map((m) => m.symbol)).catch(() => undefined);
  }
  return {
    mode,
    processed: targets.length,
    succeeded,
    savedRows: result.total,
    failures: result.failures.slice(0, 20),
    members: members.length,
    backfilled,
    remainingBackfill: members.length - backfilled,
  };
}

// --- Full listed universe: every security, graded by cap + liquidity ---
// Sources (verified live 2026-12-17): Nasdaq screener download = 7,371
// securities with vendor market cap / last sale / day volume / sector /
// industry; SEC company_tickers_exchange = 10,344 ticker->CIK+exchange
// rows; S&P 500 constituent CSV marks the top-500 subset. Common equity
// + ADR (~5,600) are graded with the finalized v1 thresholds; preferred/
// warrant/unit/right/note/fund securities are inventoried and counted
// but not graded (their vendor cap repeats the issuer cap).
export const SEC_TICKERS_EXCHANGE_URL =
  "https://www.sec.gov/files/company_tickers_exchange.json";

export interface FullUniverseRefreshResult {
  listed: number;
  equity: number;
  sp500: number;
  added: number;
  delisted: number;
  withMarketCap: number;
  withDerivedMarketCap: number;
  withCik: number;
  byType: Record<string, number>;
  byProvisionalGrade: Record<string, number>;
}

function screenerNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[$,%]/g, "").trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export async function refreshFullUniverse(
  ctx: Ctx,
  contactEmail?: string,
): Promise<FullUniverseRefreshResult> {
  const db = ctx.db<typeof schema>();
  let email = contactEmail;
  if (!email) {
    const rows = await db.select().from(schema.settings)
      .where(eq(schema.settings.key, "sec_contact_email")).limit(1)
      .catch(() => []);
    email = rows[0]?.value ?? "contact@example.com";
  }
  const [screenerRes, secRes, listRes] = await Promise.all([
    // Bounded at ~41s worst case (was 184s, then 91s): when Nasdaq
    // tarpits, the caller keeps the stored inventory and still
    // collects prices.
    fetchWithRetry(UNIVERSE_SCREENER_URL, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      timeoutMs: 20000,
      retries: 1,
    }),
    fetchWithRetry(SEC_TICKERS_EXCHANGE_URL, {
      headers: {
        "User-Agent": `Financial Intelligence Space (Muse personal research tool) ${email}`,
        Accept: "application/json",
      },
      timeoutMs: 60000,
      retries: 2,
    }).catch(() => null),
    fetchWithRetry(UNIVERSE_LIST_URL, { timeoutMs: 30000, retries: 2 }).catch(() => null),
  ]);

  const payload: unknown = JSON.parse(screenerRes.text);
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
  const screenerRows = data && Array.isArray(data.rows) ? data.rows : [];
  if (screenerRows.length < 5000 || screenerRows.length > 12000) {
    throw new ProviderError(
      `Nasdaq 스크리너 종목 수가 예상 범위 밖입니다 (${screenerRows.length}개). 기존 전체종목 목록을 유지합니다.`,
      screenerRes.status,
      UNIVERSE_SCREENER_URL,
    );
  }

  // SEC ticker -> CIK + exchange (SEC spells dual class BRK-B; store both).
  const secBySymbol = new Map<string, { cik: string; exchange: string | null }>();
  if (secRes) {
    try {
      const secPayload: unknown = JSON.parse(secRes.text);
      const fields = isRecord(secPayload) && Array.isArray(secPayload.fields)
        ? secPayload.fields.map((f) => String(f)) : [];
      const rows = isRecord(secPayload) && Array.isArray(secPayload.data)
        ? secPayload.data : [];
      const iCik = fields.indexOf("cik");
      const iTicker = fields.indexOf("ticker");
      const iExchange = fields.indexOf("exchange");
      for (const row of rows) {
        if (!Array.isArray(row) || iTicker < 0) continue;
        const ticker = String(row[iTicker] ?? "").trim().toUpperCase();
        const cikRaw = iCik >= 0 ? row[iCik] : null;
        if (!ticker || cikRaw === null || cikRaw === undefined) continue;
        const entry = {
          cik: String(cikRaw).padStart(10, "0"),
          exchange: iExchange >= 0 ? (asString(row[iExchange]) ?? null) : null,
        };
        secBySymbol.set(ticker, entry);
        secBySymbol.set(ticker.replace(/-/g, "."), entry);
      }
    } catch {
      // CIK/exchange enrichment only; screener inventory still refreshes.
    }
  }

  // S&P 500 subset (GICS sector stays authoritative for constituents).
  const spBySymbol = new Map<string, {
    name: string; sector: string | null; subIndustry: string | null;
    dateAdded: string | null; cik: string | null;
  }>();
  if (listRes) {
    const rows = parseCsv(listRes.text);
    const header = rows[0] ?? [];
    const col = (name: string) => header.indexOf(name);
    const [cSymbol, cName, cSector, cSub, cAdded, cCik] = [
      col("Symbol"), col("Security"), col("GICS Sector"), col("GICS Sub-Industry"),
      col("Date added"), col("CIK"),
    ];
    if (cSymbol >= 0 && cName >= 0) {
      for (const r of rows.slice(1)) {
        const symbol = (r[cSymbol] ?? "").trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) continue;
        spBySymbol.set(symbol, {
          name: (r[cName] ?? "").trim(),
          sector: cSector >= 0 ? (r[cSector] ?? "").trim() || null : null,
          subIndustry: cSub >= 0 ? (r[cSub] ?? "").trim() || null : null,
          dateAdded: cAdded >= 0 ? (r[cAdded] ?? "").trim() || null : null,
          cik: cCik >= 0 ? (r[cCik] ?? "").trim() || null : null,
        });
      }
    }
    if (spBySymbol.size < 450 || spBySymbol.size > 560) spBySymbol.clear();
  }

  const now = new Date();
  const existing = await db.select({
    symbol: schema.universeMembers.symbol,
    sector: schema.universeMembers.sector,
    subIndustry: schema.universeMembers.subIndustry,
    cik: schema.universeMembers.cik,
    dateAdded: schema.universeMembers.dateAdded,
    marketCap: schema.universeMembers.marketCap,
    active: schema.universeMembers.active,
    listed: schema.universeMembers.listed,
    inSp500: schema.universeMembers.inSp500,
    securityType: schema.universeMembers.securityType,
    exchange: schema.universeMembers.exchange,
    lastSale: schema.universeMembers.lastSale,
    sharesOutstanding: schema.universeMembers.sharesOutstanding,
    firstSeenAt: schema.universeMembers.firstSeenAt,
  }).from(schema.universeMembers);
  const existingBySymbol = new Map(existing.map((m) => [m.symbol, m]));
  const seen = new Set<string>();
  const byType: Record<string, number> = {};
  const byProvisionalGrade: Record<string, number> = {};
  let added = 0;
  let equity = 0;
  let withMarketCap = 0;
  let withDerivedMarketCap = 0;
  let withCik = 0;
  // ~7,400 securities as ~37 multi-row upserts (200 rows each)
  // instead of 7,400 single-row statements per list refresh.
  type MemberValues = typeof schema.universeMembers.$inferInsert;
  const valueRows: MemberValues[] = [];
  const statements: BatchItem<"sqlite">[] = [];

  for (const row of screenerRows) {
    if (!isRecord(row)) continue;
    const rawSymbol = (asString(row.symbol) ?? "").trim().toUpperCase();
    const name = (asString(row.name) ?? "").trim();
    if (!rawSymbol || !name) continue;
    // Canonical form matches the constituent list (BRK/B -> BRK.B);
    // preferred (^) and warrant (.WS) spellings are kept as published.
    const symbol = rawSymbol.replace(/\//g, ".");
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    const prior = existingBySymbol.get(symbol);
    if (!prior) added += 1;
    const securityType = classifySecurityType(symbol, name);
    byType[securityType] = (byType[securityType] ?? 0) + 1;
    const isEquity = isEquityType(securityType);
    if (isEquity) equity += 1;
    const capRaw = screenerNumber(row.marketCap);
    const lastSale = screenerNumber(row.lastsale);
    // Screener prints 0.00 for SPACs/CEFs/dual classes without a vendor
    // cap; that is "unknown", not a zero market cap. The effective cap
    // then falls back to SEC shares outstanding (collected separately,
    // stored on the row) x this snapshot's last sale, source-labeled
    // shares_x_price and repriced on every refresh. With neither a
    // vendor cap nor a confirmed share count the cap stays null and the
    // security grades unclassified instead of excluded.
    const vendorCap = capRaw !== null && capRaw > 0 ? capRaw : null;
    const derivedCap = vendorCap === null && isEquity
      ? derivedMarketCap(prior?.sharesOutstanding ?? null, lastSale ?? prior?.lastSale ?? null)
      : null;
    const marketCap = vendorCap ?? derivedCap;
    const marketCapSource = vendorCap !== null
      ? "nasdaq"
      : derivedCap !== null ? "shares_x_price" : null;
    if (isEquity && marketCap !== null) withMarketCap += 1;
    if (isEquity && derivedCap !== null) withDerivedMarketCap += 1;
    const dayVolume = screenerNumber(row.volume);
    const dayChangePct = screenerNumber(row.pctchange);
    const sp = spBySymbol.get(symbol);
    const sec = secBySymbol.get(symbol) ?? secBySymbol.get(rawSymbol);
    const cik = sp?.cik ?? sec?.cik ?? prior?.cik ?? null;
    if (isEquity && cik) withCik += 1;
    // Provisional grade: single-day dollar volume from this snapshot.
    // Confirmed grade (60d median) replaces it once bars are stored.
    const provisionalGrade = isEquity
      ? classifyGrade(
          marketCap,
          lastSale !== null && dayVolume !== null && lastSale > 0 && dayVolume > 0
            ? lastSale * dayVolume
            : null,
          marketCapSource,
        ).grade
      : null;
    if (provisionalGrade) {
      byProvisionalGrade[provisionalGrade] = (byProvisionalGrade[provisionalGrade] ?? 0) + 1;
    }
    const values = {
      symbol,
      name: sp?.name || name,
      sector: sp?.sector ?? prior?.sector ?? null,
      subIndustry: sp?.subIndustry ?? prior?.subIndustry ?? null,
      cik,
      dateAdded: sp?.dateAdded ?? prior?.dateAdded ?? null,
      marketCap,
      marketCapSource,
      active: spBySymbol.size > 0 ? sp !== undefined : (prior?.active ?? false),
      listed: true,
      inSp500: spBySymbol.size > 0 ? sp !== undefined : (prior?.inSp500 ?? false),
      securityType,
      exchange: sec?.exchange ?? prior?.exchange ?? null,
      nasdaqSector: asString(row.sector),
      industry: asString(row.industry),
      country: asString(row.country),
      ipoYear: screenerNumber(row.ipoyear),
      lastSale,
      dayVolume,
      dayChangePct,
      screenerAt: now,
      provisionalGrade,
      firstSeenAt: prior?.firstSeenAt ?? now,
      lastSeenAt: now,
    };
    valueRows.push(values);
  }
  for (let i = 0; i < valueRows.length; i += 200) {
    statements.push(
      db.insert(schema.universeMembers).values(valueRows.slice(i, i + 200)).onConflictDoUpdate({
        target: schema.universeMembers.symbol,
        set: {
          name: sql`excluded.name`, sector: sql`excluded.sector`,
          subIndustry: sql`excluded.sub_industry`, cik: sql`excluded.cik`,
          dateAdded: sql`excluded.date_added`, marketCap: sql`excluded.market_cap`,
          marketCapSource: sql`excluded.market_cap_source`,
          active: sql`excluded.active`, listed: true, inSp500: sql`excluded.in_sp500`,
          securityType: sql`excluded.security_type`, exchange: sql`excluded.exchange`,
          nasdaqSector: sql`excluded.nasdaq_sector`, industry: sql`excluded.industry`,
          country: sql`excluded.country`, ipoYear: sql`excluded.ipo_year`,
          lastSale: sql`excluded.last_sale`, dayVolume: sql`excluded.day_volume`,
          dayChangePct: sql`excluded.day_change_pct`, screenerAt: now,
          provisionalGrade: sql`excluded.provisional_grade`, lastSeenAt: now,
        },
      }),
    );
  }

  // Securities that disappeared from the screener: delisted, never deleted.
  const delisted = existing.filter((m) => m.listed && !seen.has(m.symbol)).map((m) => m.symbol);
  for (let i = 0; i < delisted.length; i += 400) {
    statements.push(
      db.update(schema.universeMembers).set({ listed: false })
        .where(inArray(schema.universeMembers.symbol, delisted.slice(i, i + 400))),
    );
  }
  // S&P constituents missing from the screener keep their subset flag.
  if (spBySymbol.size > 0) {
    for (const [symbol, sp] of spBySymbol) {
      if (seen.has(symbol)) continue;
      const prior = existingBySymbol.get(symbol);
      statements.push(
        db.insert(schema.universeMembers).values({
          symbol, name: sp.name, sector: sp.sector, subIndustry: sp.subIndustry,
          cik: sp.cik ?? prior?.cik ?? null, dateAdded: sp.dateAdded,
          marketCap: prior?.marketCap ?? null, active: true, listed: false,
          inSp500: true, securityType: prior?.securityType ?? "common",
          firstSeenAt: prior?.firstSeenAt ?? now, lastSeenAt: now,
        }).onConflictDoUpdate({
          target: schema.universeMembers.symbol,
          set: { active: true, inSp500: true, lastSeenAt: now },
        }),
      );
    }
  }

  for (let i = 0; i < statements.length; i += 500) {
    const chunk = statements.slice(i, i + 500);
    const [first, ...rest] = chunk;
    if (first) await db.batch([first, ...rest]);
  }
  return {
    listed: seen.size,
    equity,
    sp500: spBySymbol.size,
    added,
    delisted: delisted.length,
    withMarketCap,
    withDerivedMarketCap,
    withCik,
    byType,
    byProvisionalGrade,
  };
}

// Confirmed grade from stored bars: 60-trading-day median dollar volume.
// Symbols with no stored bars keep grade=null (not yet computed, never
// estimated). Symbols with bars but <40 volume days (e.g. BF.B, whose
// stored closes carry no volume) also keep grade=null and fall back to
// the provisional day-dollar-volume grade instead of a confirmed
// unclassified, so a confirmed cap is not masked by missing volume.
export async function recomputeGrades(
  ctx: Ctx,
  symbols?: string[],
): Promise<{ updated: number; byGrade: Record<string, number> }> {
  const db = ctx.db<typeof schema>();
  // Only the symbols being regraded (a 120-symbol chunk used to load
  // all ~7,400 member rows to find them), needed columns only.
  const memberCols = {
    symbol: schema.universeMembers.symbol,
    marketCap: schema.universeMembers.marketCap,
    marketCapSource: schema.universeMembers.marketCapSource,
    lastSale: schema.universeMembers.lastSale,
    dayVolume: schema.universeMembers.dayVolume,
    listed: schema.universeMembers.listed,
    securityType: schema.universeMembers.securityType,
  };
  const members = symbols
    ? await db.select(memberCols).from(schema.universeMembers)
        .where(inArray(schema.universeMembers.symbol, symbols))
    : (await db.select(memberCols).from(schema.universeMembers)
        .where(eq(schema.universeMembers.listed, true)))
        .filter((m) => isEquityType(m.securityType));
  const byGrade: Record<string, number> = {};
  let updated = 0;
  for (let i = 0; i < members.length; i += 300) {
    const batch = members.slice(i, i + 300);
    const batchSymbols = batch.map((m) => m.symbol);
    const maxRow = await db
      .select({ last: sql<string | null>`max(${schema.priceHistoryCanonical.date})` })
      .from(schema.priceHistoryCanonical)
      .where(inArray(schema.priceHistoryCanonical.symbol, batchSymbols));
    const latestDate = maxRow[0]?.last ?? null;
    if (!latestDate) continue;
    const cutoff = new Date(`${latestDate}T00:00:00Z`);
    cutoff.setUTCDate(cutoff.getUTCDate() - 110);
    const rows = await db
      .select({
        symbol: schema.priceHistoryCanonical.symbol,
        date: schema.priceHistoryCanonical.date,
        close: schema.priceHistoryCanonical.close,
        volume: schema.priceHistoryCanonical.volume,
      })
      .from(schema.priceHistoryCanonical)
      .where(
        sql`${schema.priceHistoryCanonical.symbol} IN (${sql.join(batchSymbols.map((s) => sql`${s}`), sql`, `)}) AND ${schema.priceHistoryCanonical.date} >= ${cutoff.toISOString().slice(0, 10)}`,
      )
      .orderBy(schema.priceHistoryCanonical.symbol, schema.priceHistoryCanonical.date);
    const barsBy = new Map<string, { date: string; close: number; volume: number | null }[]>();
    for (const row of rows) {
      const list = barsBy.get(row.symbol) ?? [];
      list.push({ date: row.date, close: row.close, volume: row.volume });
      barsBy.set(row.symbol, list);
    }
    const statements: BatchItem<"sqlite">[] = [];
    for (const member of batch) {
      const bars = barsBy.get(member.symbol) ?? [];
      if (bars.length === 0) continue;
      const dollarVolume60 = medianDollarVolume60(bars);
      const dayDollarVolume = member.lastSale !== null && member.dayVolume !== null
        && member.lastSale > 0 && member.dayVolume > 0
        ? member.lastSale * member.dayVolume
        : null;
      const classified = classifyGrade(
        member.marketCap,
        dollarVolume60 ?? dayDollarVolume,
        member.marketCapSource,
      );
      byGrade[classified.grade] = (byGrade[classified.grade] ?? 0) + 1;
      updated += 1;
      statements.push(
        db.update(schema.universeMembers).set(
          dollarVolume60 !== null
            ? {
                grade: classified.grade,
                dollarVolume60,
                gradeAsOf: bars[bars.length - 1]?.date ?? null,
              }
            : {
                // No usable 60d volume: provisional grade only.
                grade: null,
                dollarVolume60: null,
                gradeAsOf: bars[bars.length - 1]?.date ?? null,
                provisionalGrade: classified.grade,
              },
        ).where(eq(schema.universeMembers.symbol, member.symbol)),
      );
    }
    for (let j = 0; j < statements.length; j += 500) {
      const chunk = statements.slice(j, j + 500);
      const [first, ...rest] = chunk;
      if (first) await db.batch([first, ...rest]);
    }
  }
  // P2-2c: record grade intervals for what just changed (diff-based;
  // a recording failure must not undo the grades just stored, and the
  // next recording run self-heals from current state).
  await recordGradeUniverseHistory(ctx, { symbols, source: "recompute" })
    .catch(() => undefined);
  return { updated, byGrade };
}

// --- Shares-outstanding market-cap fallback ------------------------------
// The Nasdaq screener publishes no market cap for ~335 listed equity
// securities (SPAC class A shares, closed-end funds, dual classes such
// as BF.B/HEI.A; verified live 2026-12-17: 5,267 of 5,602 equity rows
// carry a vendor cap, the 335 missing are exactly the unclassified
// set). Their cap is derived as SEC-reported shares outstanding x
// latest price and labeled shares_x_price wherever shown.
//
// Share-count sources, freshest wins:
// 1. Stored SEC Company Facts (dei shares already collected).
// 2. SEC companyconcept API: us-gaap CommonStockSharesOutstanding
//    (balance-sheet shares), dei EntityCommonStockSharesOutstanding
//    (cover shares), cef OutstandingSecurityHeldShares (closed-end
//    fund proxy shares). These APIs only carry non-dimensional facts,
//    so multi-class issuers (SPAC class A/B, BF.A/B) are absent or
//    stale there — verified live for ACGC/BTT/BF/HEI.A.
// 3. The latest periodic filing's inline-XBRL cover, where dei shares
//    are tagged per share class; the class matching the listed
//    security (name "Class A", symbol suffix .B, ...) is used, so a
//    SPAC's founder class B is not counted into the listed class A
//    cap. With no class match the classes are summed (total-company
//    cap, the vendor dual-class convention) and labeled as such.
// A share count older than ~18 months is not accepted: the security
// stays unclassified with the reason recorded instead of a stale cap.
export interface SharesCollectResult {
  attempted: number;
  filled: number; // derived caps filled (shares x price) this chunk
  sharesRecorded: number; // share counts confirmed/stored (stage 4)
  remainingMissing: number;
  byConcept: Record<string, number>;
  failures: string[];
}

interface ShareFact {
  shares: number;
  classLabel: string;
  concept: string;
  periodEnd: string;
  filed: string | null;
  sourceUrl: string;
}

const SHARES_CONCEPTS = [
  { taxonomy: "us-gaap", concept: "CommonStockSharesOutstanding" },
  { taxonomy: "dei", concept: "EntityCommonStockSharesOutstanding" },
  { taxonomy: "cef", concept: "OutstandingSecurityHeldShares" },
] as const;

const SHARES_FRESH_DAYS = 200; // accept without checking the filing cover
const SHARES_MAX_AGE_DAYS = 550; // older than this is not a current cap
const SHARES_REFETCH_DAYS = 45; // derived caps re-verify shares this often

function daysAgo(dateKey: string | null): number {
  if (!dateKey) return Infinity;
  const t = Date.parse(`${dateKey}T00:00:00Z`);
  return Number.isFinite(t) ? (Date.now() - t) / 86_400_000 : Infinity;
}

async function secFetchText(url: string, email: string, timeoutMs = 45000): Promise<string> {
  const { text } = await fetchWithRetry(url, {
    headers: {
      "User-Agent": `Financial Intelligence Space (Muse personal research tool) ${email}`,
      Accept: "application/json,text/html,*/*",
    },
    timeoutMs,
    retries: 1,
  });
  // Stay well under SEC fair-access (10 req/s) across the worker lanes.
  await new Promise((r) => setTimeout(r, 120));
  return text;
}

async function shareFactFromConceptApi(
  cik: string,
  taxonomy: string,
  concept: string,
  email: string,
): Promise<ShareFact | null> {
  const url = `https://data.sec.gov/api/xbrl/companyconcept/CIK${cik}/${taxonomy}/${concept}.json`;
  let payload: unknown;
  try {
    payload = JSON.parse(await secFetchText(url, email));
  } catch {
    return null; // 404 = concept not reported non-dimensionally
  }
  const units = isRecord(payload) && isRecord(payload.units) ? payload.units : null;
  const entries = units && Array.isArray(units.shares) ? units.shares : [];
  let best: ShareFact | null = null;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const end = asString(entry.end);
    const val = asNumber(entry.val);
    if (!end || val === null || !(val > 0)) continue;
    const filed = asString(entry.filed);
    if (!best || end > best.periodEnd
      || (end === best.periodEnd && (filed ?? "") > (best.filed ?? ""))) {
      best = {
        shares: val,
        classLabel: "전체 종류",
        concept: `${taxonomy}:${concept}`,
        periodEnd: end,
        filed,
        sourceUrl: url,
      };
    }
  }
  return best;
}

function shareClassKey(member: string): string | null {
  const local = (member.split(":").pop() ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const m = local.match(/class([abc])/) ?? local.match(/^([abc])class/);
  return m?.[1]?.toUpperCase() ?? null;
}

function wantedShareClass(symbol: string, name: string): string | null {
  const fromName = name.match(/\bclass\s+([ABC])\b/i);
  if (fromName?.[1]) return fromName[1].toUpperCase();
  const fromSymbol = symbol.match(/\.([ABC])$/);
  return fromSymbol?.[1] ?? null;
}

// Parse dei cover shares (per share class) from an inline-XBRL filing.
function parseCoverShares(
  html: string,
  symbol: string,
  name: string,
  filed: string,
  sourceUrl: string,
): ShareFact | null {
  // Contexts live in the ix:header: id -> instant date + class member.
  const contexts = new Map<string, { instant: string | null; member: string | null }>();
  for (const m of html.matchAll(/<xbrli:context[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/xbrli:context>/g)) {
    const body = m[2] ?? "";
    const instant = body.match(/<xbrli:instant>([^<]+)<\/xbrli:instant>/)?.[1]?.trim()
      ?? body.match(/<xbrli:endDate>([^<]+)<\/xbrli:endDate>/)?.[1]?.trim()
      ?? null;
    const member = body.match(/<xbrldi:explicitMember[^>]*>([^<]+)<\/xbrldi:explicitMember>/)?.[1]?.trim() ?? null;
    if (m[1]) contexts.set(m[1], { instant, member });
  }
  const facts: { shares: number; classKey: string | null; periodEnd: string; concept: string }[] = [];
  const factRe = /<ix:nonFraction[^>]*\bname="(dei:EntityCommonStockSharesOutstanding|cef:OutstandingSecurityHeldShares)"[^>]*>([\s\S]*?)<\/ix:nonFraction>/g;
  for (const m of html.matchAll(factRe)) {
    const tag = m[0].slice(0, m[0].indexOf(">") + 1);
    const contextRef = tag.match(/\bcontextRef="([^"]+)"/)?.[1] ?? null;
    const scale = Number(tag.match(/\bscale="(-?\d+)"/)?.[1] ?? "0");
    const sign = /\bsign="-"/.test(tag) ? -1 : 1;
    const raw = (m[2] ?? "").replace(/<[^>]+>/g, "").replace(/[^0-9.]/g, "");
    const value = Number(raw);
    if (!Number.isFinite(value) || !(value > 0)) continue;
    const context = contextRef ? contexts.get(contextRef) : undefined;
    const periodEnd = context?.instant ?? filed;
    facts.push({
      shares: sign * value * 10 ** (Number.isFinite(scale) ? scale : 0),
      classKey: context?.member ? shareClassKey(context.member) : null,
      periodEnd,
      concept: m[1] ?? "dei:EntityCommonStockSharesOutstanding",
    });
  }
  const usable = facts.filter((f) => f.shares > 0 && daysAgo(f.periodEnd) <= SHARES_MAX_AGE_DAYS);
  if (usable.length === 0) return null;
  // Latest cover date only; dedupe identical class/value repeats.
  const latestEnd = usable.reduce((a, f) => (f.periodEnd > a ? f.periodEnd : a), "");
  const seen = new Set<string>();
  const current = usable.filter((f) => {
    if (f.periodEnd !== latestEnd) return false;
    const key = `${f.classKey ?? ""}:${f.shares}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const matchedConcept = current[0]?.concept ?? "dei:EntityCommonStockSharesOutstanding";
  const wanted = wantedShareClass(symbol, name);
  const matched = wanted ? current.find((f) => f.classKey === wanted) : undefined;
  if (matched) {
    return {
      shares: matched.shares,
      classLabel: `Class ${wanted}`,
      concept: `${matchedConcept} (공시 표지)`,
      periodEnd: matched.periodEnd,
      filed,
      sourceUrl,
    };
  }
  if (current.length === 1 && current[0]) {
    return {
      shares: current[0].shares,
      classLabel: current[0].classKey ? `Class ${current[0].classKey}` : "단일 종류",
      concept: `${matchedConcept} (공시 표지)`,
      periodEnd: current[0].periodEnd,
      filed,
      sourceUrl,
    };
  }
  // No class match: sum the classes (total-company cap, labeled).
  return {
    shares: current.reduce((a, f) => a + f.shares, 0),
    classLabel: "전체 종류 합계",
    concept: `${matchedConcept} (공시 표지)`,
    periodEnd: latestEnd,
    filed,
    sourceUrl,
  };
}

async function shareFactFromFilingCover(
  cik: string,
  symbol: string,
  name: string,
  email: string,
): Promise<ShareFact | null> {
  const submissionsUrl = `https://data.sec.gov/submissions/CIK${cik}.json`;
  let payload: unknown;
  try {
    payload = JSON.parse(await secFetchText(submissionsUrl, email));
  } catch {
    return null;
  }
  const filings = isRecord(payload) && isRecord(payload.filings) ? payload.filings : null;
  const recent = filings && isRecord(filings.recent) ? filings.recent : null;
  if (!recent) return null;
  const forms = Array.isArray(recent.form) ? recent.form.map(String) : [];
  const filedDates = Array.isArray(recent.filingDate) ? recent.filingDate.map(String) : [];
  const accessions = Array.isArray(recent.accessionNumber) ? recent.accessionNumber.map(String) : [];
  const docs = Array.isArray(recent.primaryDocument) ? recent.primaryDocument.map(String) : [];
  // Periodic covers first; closed-end funds tag shares in the proxy
  // (DEF 14A, cef taxonomy) rather than the N-CSR, and newly listed
  // issuers only have a registration statement, so those are tried
  // next, newest first within each group, up to three documents.
  const groups = [
    new Set(["10-Q", "10-K", "20-F", "40-F", "N-CSR", "N-CSRS"]),
    new Set(["DEF 14A", "S-1", "S-1/A", "F-1", "F-1/A", "424B4", "424B5", "S-4", "F-4", "N-2", "N-2ASR"]),
    new Set(["8-K"]),
  ];
  const candidates: number[] = [];
  for (const allowed of groups) {
    let best = -1;
    for (let i = 0; i < forms.length; i += 1) {
      const form = forms[i] ?? "";
      const doc = docs[i] ?? "";
      if (!allowed.has(form) || !/\.html?$/.test(doc)) continue;
      if (daysAgo(filedDates[i] ?? null) > SHARES_MAX_AGE_DAYS) continue;
      if (best < 0 || (filedDates[i] ?? "") > (filedDates[best] ?? "")) best = i;
    }
    if (best >= 0) candidates.push(best);
  }
  const cikInt = String(Number(cik));
  for (const index of candidates.slice(0, 3)) {
    const accession = accessions[index] ?? "";
    const doc = docs[index] ?? "";
    const filed = filedDates[index] ?? "";
    if (!accession || !doc) continue;
    const url = `https://www.sec.gov/Archives/edgar/data/${cikInt}/${accession.replace(/-/g, "")}/${doc}`;
    let html: string;
    try {
      html = await secFetchText(url, email, 90000);
    } catch {
      continue;
    }
    if (html.length > 25_000_000) continue;
    const fact = parseCoverShares(html, symbol, name, filed, url);
    if (fact) return fact;
  }
  return null;
}

export async function collectSharesOutstanding(
  ctx: Ctx,
  contactEmail: string,
  maxSymbols: number,
  maxSeconds: number,
  forceRetry = false,
): Promise<SharesCollectResult> {
  const db = ctx.db<typeof schema>();
  const startedMs = Date.now();
  const all = await db.select({
    symbol: schema.universeMembers.symbol,
    name: schema.universeMembers.name,
    cik: schema.universeMembers.cik,
    marketCap: schema.universeMembers.marketCap,
    marketCapSource: schema.universeMembers.marketCapSource,
    listed: schema.universeMembers.listed,
    securityType: schema.universeMembers.securityType,
    lastSale: schema.universeMembers.lastSale,
    dayVolume: schema.universeMembers.dayVolume,
    grade: schema.universeMembers.grade,
    provisionalGrade: schema.universeMembers.provisionalGrade,
    sharesOutstanding: schema.universeMembers.sharesOutstanding,
    sharesFetchedAt: schema.universeMembers.sharesFetchedAt,
  }).from(schema.universeMembers);
  const equity = all.filter((m) => m.listed && isEquityType(m.securityType));
  const refetchBefore = Date.now() - SHARES_REFETCH_DAYS * 86_400_000;
  // A security whose share count just proved unconfirmable is retried
  // after a week (a new filing may land), not on every chunk, so
  // repeated runs progress through the whole missing-cap list.
  const retryBefore = Date.now() - 7 * 86_400_000;
  // Priority: missing caps (0), derived-cap re-verification (1), then
  // (stage 4) core/extended vendor-cap names with missing/stale share
  // counts (2), so shares history covers the graded universe. Missing
  // values respect the weekly retry gate unless forceRetry; held
  // values re-verify after SHARES_REFETCH_DAYS.
  const priorityOf = (m: (typeof equity)[number]): number | null => {
    const fetchedMs = m.sharesFetchedAt?.getTime() ?? null;
    const retryDue = forceRetry || fetchedMs === null || fetchedMs < retryBefore;
    const refetchDue = fetchedMs === null || fetchedMs < refetchBefore;
    if (m.marketCapSource !== "nasdaq") {
      return m.marketCap === null ? (retryDue ? 0 : null) : (refetchDue ? 1 : null);
    }
    const grade = m.grade ?? m.provisionalGrade;
    if (grade !== "core" && grade !== "extended") return null;
    return (m.sharesOutstanding === null ? retryDue : refetchDue) ? 2 : null;
  };
  const targets = equity
    .flatMap((m) => {
      const priority = priorityOf(m);
      return priority === null ? [] : [{ member: m, priority }];
    })
    .sort((a, b) => a.priority - b.priority
      || ((b.member.lastSale ?? 0) * (b.member.dayVolume ?? 0))
        - ((a.member.lastSale ?? 0) * (a.member.dayVolume ?? 0)))
    .slice(0, Math.max(1, maxSymbols))
    .map((entry) => entry.member);

  // Derived-cap symbols still carrying a stored confirmed-unclassified
  // grade (volume-less closes, e.g. BF.B) get their grade recomputed
  // to the provisional fallback without refetching shares.
  const staleGrade = equity
    .filter((m) => m.marketCapSource === "shares_x_price" && m.grade === "unclassified")
    .map((m) => m.symbol);
  if (staleGrade.length > 0) {
    await recomputeGrades(ctx, staleGrade).catch(() => undefined);
  }
  const byConcept: Record<string, number> = {};
  const failures: string[] = [];
  const filledSymbols: string[] = [];
  let sharesRecorded = 0;
  let attempted = 0;
  let nextIndex = 0;

  async function collectOne(member: (typeof targets)[number]): Promise<void> {
    const now = new Date();
    const stampFailure = async (reason: string) => {
      failures.push(`${member.symbol}: ${reason}`);
      await db.update(schema.universeMembers).set({
        sharesFetchedAt: now,
        sharesError: reason.slice(0, 240),
      }).where(eq(schema.universeMembers.symbol, member.symbol)).catch(() => undefined);
    };
    if (!member.cik) {
      await stampFailure("CIK가 없어 SEC 발행주식수를 확인할 수 없습니다.");
      return;
    }
    const cik = member.cik.padStart(10, "0");
    const candidates: ShareFact[] = [];
    // Stored Company Facts first (no extra SEC call when already held).
    const stored = await loadFacts(ctx, {
      tickers: [member.symbol],
      concepts: [
        "EntityCommonStockSharesOutstanding",
        "CommonStockSharesOutstanding",
      ],
      unit: "shares",
      valueGtZero: true,
    }).catch(() => []);
    for (const row of stored) {
      candidates.push({
        shares: row.value,
        classLabel: "전체 종류",
        concept: `${row.taxonomy ?? "dei"}:${row.concept} (저장 재무)`,
        periodEnd: row.periodEnd,
        filed: row.filed,
        sourceUrl: row.sourceUrl ?? `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`,
      });
    }
    let best = candidates.reduce<ShareFact | null>(
      (a, c) => (!a || c.periodEnd > a.periodEnd ? c : a), null,
    );
    if (!best || daysAgo(best.periodEnd) > SHARES_FRESH_DAYS) {
      for (const { taxonomy, concept } of SHARES_CONCEPTS) {
        const fact = await shareFactFromConceptApi(cik, taxonomy, concept, contactEmail);
        if (fact && (!best || fact.periodEnd > best.periodEnd)) best = fact;
        if (best && daysAgo(best.periodEnd) <= SHARES_FRESH_DAYS) break;
      }
    }
    if (!best || daysAgo(best.periodEnd) > SHARES_FRESH_DAYS) {
      const cover = await shareFactFromFilingCover(cik, member.symbol, member.name, contactEmail);
      if (cover && (!best || cover.periodEnd >= best.periodEnd)) best = cover;
    }
    if (!best) {
      await stampFailure("SEC 공시에서 발행주식수를 찾지 못했습니다 (XBRL 주식수 개념·공시 표지 모두 없음).");
      return;
    }
    if (daysAgo(best.periodEnd) > SHARES_MAX_AGE_DAYS) {
      await stampFailure(
        `발행주식수가 오래됐습니다 (기준일 ${best.periodEnd}, ${best.concept}). 오래된 주식수로 시가총액을 만들지 않습니다.`,
      );
      return;
    }
    // Price: screener last sale, else latest stored close.
    let price = member.lastSale !== null && member.lastSale > 0 ? member.lastSale : null;
    if (price === null) {
      const bars = await db.select({ close: schema.priceHistoryCanonical.close })
        .from(schema.priceHistoryCanonical)
        .where(eq(schema.priceHistoryCanonical.symbol, member.symbol))
        .orderBy(desc(schema.priceHistoryCanonical.date)).limit(1).catch(() => []);
      price = bars[0]?.close ?? null;
    }
    // Stage 4: a vendor (nasdaq) cap is never overwritten by the derived
    // figure; vendor-cap names only gain the confirmed share count.
    const vendorCap = member.marketCapSource === "nasdaq";
    const cap = vendorCap ? null : derivedMarketCap(best.shares, price);
    const dayDollarVolume = member.lastSale !== null && member.dayVolume !== null
      && member.lastSale > 0 && member.dayVolume > 0
      ? member.lastSale * member.dayVolume
      : null;
    await db.update(schema.universeMembers).set({
      sharesOutstanding: best.shares,
      sharesClass: best.classLabel,
      sharesConcept: best.concept,
      sharesPeriodEnd: best.periodEnd,
      sharesFiled: best.filed,
      sharesSourceUrl: best.sourceUrl,
      sharesFetchedAt: now,
      sharesError: !vendorCap && cap === null
        ? "발행주식수는 확인했으나 가격이 없어 시가총액을 계산하지 못했습니다." : null,
      ...(cap !== null
        ? {
            marketCap: cap,
            marketCapSource: "shares_x_price",
            provisionalGrade: classifyGrade(cap, dayDollarVolume, "shares_x_price").grade,
          }
        : {}),
    }).where(eq(schema.universeMembers.symbol, member.symbol));
    sharesRecorded += 1;
    byConcept[best.concept] = (byConcept[best.concept] ?? 0) + 1;
    if (cap !== null) filledSymbols.push(member.symbol);
    else if (!vendorCap) {
      failures.push(`${member.symbol}: 발행주식수는 확인했으나 가격이 없습니다.`);
    }
  }

  async function worker(): Promise<void> {
    while (nextIndex < targets.length) {
      if (attempted > 0 && Date.now() - startedMs >= maxSeconds * 1000) return;
      const member = targets[nextIndex];
      nextIndex += 1;
      if (!member) break;
      attempted += 1;
      try {
        await collectOne(member);
      } catch (error) {
        failures.push(
          `${member.symbol}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200),
        );
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (filledSymbols.length > 0) {
    // Confirmed grades follow at once for symbols that already have bars.
    await recomputeGrades(ctx, filledSymbols).catch(() => undefined);
  }
  const remainingRows = await db
    .select({ n: sql<number>`count(*)` })
    .from(schema.universeMembers)
    .where(sql`${schema.universeMembers.listed} = 1
      AND ${schema.universeMembers.securityType} IN ('common', 'adr')
      AND ${schema.universeMembers.marketCap} IS NULL`);
  const remainingMissing = Number(remainingRows[0]?.n ?? 0);
  return {
    attempted,
    filled: filledSymbols.length,
    sharesRecorded,
    remainingMissing,
    byConcept,
    failures: failures.slice(0, 30),
  };
}

async function collectNasdaq(ctx: Ctx): Promise<CollectResult> {
  const db = ctx.db<typeof schema>();
  const watch = await db.select().from(schema.watchlist);
  const symbols = [
    ...INSTRUMENTS.map((i) => ({ key: i.key, group: i.group as string })),
    ...watch
      .filter((w) => !INSTRUMENTS.some((i) => i.key === w.ticker))
      .map((w) => ({ key: w.ticker, group: "watchlist" })),
  ];
  // Routine refresh: last 2 years upserted over the backfilled history.
  const from = new Date(Date.now() - 2 * 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { total, failures } = await collectNasdaqHistory(ctx, symbols, from, undefined, {
    concurrency: 4,
    delayMs: 300,
  });
  // Nasdaq tarpit (observed 2026-12-17→22: 0 bytes until timeout,
  // last success 3.3 days before the 2026-12-22 audit): the tracked
  // instruments saved nothing, so the full-universe screener refresh
  // below would only burn its own 45s timeouts against the same
  // throttled egress. Skip it this run and gap-fill the tracked bars
  // from the verified Yahoo chart surface instead (missing dates
  // only, source="yahoo", never overwriting Nasdaq bars). The
  // endpoint recorded for the run names Yahoo so the fallback is
  // visible in provider status, and the next scheduled run retries
  // Nasdaq first again.
  if (total === 0) {
    const gap = await collectYahooHistory(
      ctx,
      symbols.map((s) => s.key),
      "1y",
    ).catch(() => null);
    if (gap && gap.succeeded > 0) {
      return {
        endpoint: "https://query1.finance.yahoo.com/v8/finance/chart/{symbol} (Nasdaq 무응답 시 gap-fill)",
        httpStatus: 200,
        itemCount: gap.barRowsInserted + gap.adjustedRows,
      };
    }
    throw new ProviderError(
      `Nasdaq 일봉 수집 실패: ${failures.join(", ")}${gap ? ` / Yahoo gap-fill 실패: ${gap.failures.join(", ")}` : ""}`.slice(0, 240),
      null,
      "https://api.nasdaq.com/",
    );
  }
  // Full listed universe rides the same post-close run: refresh the
  // whole screener inventory (list/cap/day volume/provisional grade for
  // every security) when stale (>20h), continue the grade-priority 10y
  // backfill while equity symbols remain, otherwise upsert recent bars
  // for the stalest 600. Universe failures never sink the tracked-24.
  let universeRows = 0;
  try {
    const equityAgg = await db
      .select({
        n: sql<number>`count(*)`,
        fresh: sql<number>`sum(CASE WHEN ${schema.universeMembers.screenerAt} IS NOT NULL
          AND ${schema.universeMembers.screenerAt} > ${Date.now() - 20 * 3600 * 1000} THEN 1 ELSE 0 END)`,
        remaining: sql<number>`sum(CASE WHEN ${schema.universeMembers.priceBackfilledAt} IS NULL THEN 1 ELSE 0 END)`,
      })
      .from(schema.universeMembers)
      .where(sql`${schema.universeMembers.listed} = 1
        AND ${schema.universeMembers.securityType} IN ('common', 'adr')`);
    const equityCount = Number(equityAgg[0]?.n ?? 0);
    const screenerStale = equityCount === 0 || Number(equityAgg[0]?.fresh ?? 0) === 0;
    if (screenerStale) {
      await refreshFullUniverse(ctx);
      // Stage 4: attribute history follows the screener refresh.
      await recordAttributeHistory(ctx, { source: "list_refresh" }).catch(() => undefined);
    }
    // Shares-x-price cap fallback rides the same run: fill/refresh a
    // chunk of the securities the screener gives no cap for, so their
    // grades and collection priority stay current. Failures are
    // recorded per symbol and never sink the price collection.
    try {
      const emailRows = await db.select().from(schema.settings)
        .where(eq(schema.settings.key, "sec_contact_email")).limit(1)
        .catch(() => []);
      await collectSharesOutstanding(ctx, emailRows[0]?.value ?? "contact@example.com", 60, 240);
      await recordAttributeHistory(ctx, { source: "shares_collect" }).catch(() => undefined);
    } catch {
      // Per-symbol shares_error carries the reason; next run retries.
    }
    const remaining = Number(equityAgg[0]?.remaining ?? 0);
    const universe = remaining > 0 || equityCount === 0
      ? await collectUniversePrices(ctx, "backfill", 60, "full")
      : await collectUniversePrices(ctx, "recent", 600, "full");
    universeRows = universe.savedRows;
  } catch {
    // Recorded per-symbol in universe_members.price_error; the next
    // close run retries. Tracked instruments above already succeeded.
  }
  if (total === 0 && universeRows === 0) {
    throw new ProviderError(`Nasdaq 일봉 수집 실패: ${failures.join(", ")}`.slice(0, 240), null, "https://api.nasdaq.com/");
  }
  return {
    endpoint: "https://api.nasdaq.com/api/quote/{symbol}/historical",
    httpStatus: 200,
    itemCount: total + universeRows,
  };
}

const COLLECTORS: Record<ProviderId, (ctx: Ctx) => Promise<CollectResult>> = {
  bls: collectBls,
  fred: () => collectViaConnector("fred"),
  treasury: collectTreasury,
  fedreg: collectFedReg,
  fedrss: collectFedRss,
  quotes: collectQuotes,
  congress: () => collectViaConnector("congress"),
  bea: () => collectViaConnector("bea"),
  calendar: collectCalendar,
  finnhub: () => collectViaConnector("finnhub"),
  nasdaq: collectNasdaq,
};

// --- Runner: logging, status, in-flight guard, cache window ---

const inFlight = new Map<string, Promise<ProviderRunResult>>();
const CACHE_WINDOW_MS = 60_000;

export interface ProviderRunResult {
  provider: ProviderId;
  ok: boolean;
  skipped: boolean;
  httpStatus: number | null;
  itemCount: number | null;
  error: string | null;
  // Set when collection was handed to a background connector task instead
  // of completing inline (FRED/BEA).
  message: string | null;
}

export async function markProviderAttempt(ctx: Ctx, provider: ProviderId): Promise<void> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  await db
    .insert(schema.providerStatus)
    .values({ provider, lastAttemptAt: now, lastSuccessAt: null, lastHttpStatus: null, lastError: null, itemCount: null })
    .onConflictDoUpdate({
      target: schema.providerStatus.provider,
      set: { lastAttemptAt: now, lastError: null },
    });
}

// Single logging/status path for inline collectors and connector ingests:
// attempt vs success times stay separate, failures keep stored data.
// Error text stored in logs/status must be a short human-readable
// reason, never a raw HTML error page (fed-rss 404 stored a full page).
export function cleanErrorText(raw: string): string {
  const noTags = raw.replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  return (noTags || raw.replace(/\s+/g, " ").trim()).slice(0, 300);
}

export async function recordProviderOutcome(
  ctx: Ctx,
  provider: ProviderId,
  outcome: {
    endpoint: string;
    httpStatus: number | null;
    itemCount: number | null;
    error: string | null;
    startedAt: Date;
  },
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const ok = outcome.error === null;
  await db.insert(schema.providerLogs).values({
    provider,
    endpoint: redactSecrets(outcome.endpoint),
    httpStatus: outcome.httpStatus,
    ok,
    itemCount: outcome.itemCount,
    durationMs: Math.max(0, Date.now() - outcome.startedAt.getTime()),
    error: outcome.error ? cleanErrorText(redactSecrets(outcome.error)) : null,
    calledAt: outcome.startedAt,
  });
  if (ok) {
    await db
      .insert(schema.providerStatus)
      .values({
        provider,
        lastAttemptAt: outcome.startedAt,
        lastSuccessAt: new Date(),
        lastHttpStatus: outcome.httpStatus,
        lastError: null,
        itemCount: outcome.itemCount,
      })
      .onConflictDoUpdate({
        target: schema.providerStatus.provider,
        set: {
          lastAttemptAt: outcome.startedAt,
          lastSuccessAt: new Date(),
          lastHttpStatus: outcome.httpStatus,
          lastError: null,
          itemCount: outcome.itemCount,
        },
      });
  } else {
    await db
      .insert(schema.providerStatus)
      .values({
        provider,
        lastAttemptAt: outcome.startedAt,
        lastSuccessAt: null,
        lastHttpStatus: outcome.httpStatus,
        lastError: cleanErrorText(redactSecrets(outcome.error ?? "")),
        itemCount: null,
      })
      .onConflictDoUpdate({
        target: schema.providerStatus.provider,
        set: {
          lastAttemptAt: outcome.startedAt,
          lastHttpStatus: outcome.httpStatus,
          lastError: cleanErrorText(redactSecrets(outcome.error ?? "")),
        },
      });
  }
}

export async function runProvider(
  ctx: Ctx,
  provider: ProviderId,
  options: { force?: boolean; mockFailure?: boolean; manualProbe?: boolean } = {},
): Promise<ProviderRunResult> {
  const existing = inFlight.get(provider);
  if (existing) return existing;
  const run = (async (): Promise<ProviderRunResult> => {
    const db = ctx.db<typeof schema>();
    if (!options.force && !options.mockFailure) {
      const rows = await db
        .select()
        .from(schema.providerStatus)
        .where(eq(schema.providerStatus.provider, provider))
        .limit(1);
      const lastSuccess = rows[0]?.lastSuccessAt?.getTime() ?? 0;
      if (Date.now() - lastSuccess < CACHE_WINDOW_MS) {
        return {
          provider,
          ok: true,
          skipped: true,
          httpStatus: rows[0]?.lastHttpStatus ?? null,
          itemCount: rows[0]?.itemCount ?? null,
          error: null,
          message: null,
        };
      }
    }
    // Stage 4 circuit breaker: a source with 3+ consecutive failures
    // is not called until its backoff passes (half-open probe after).
    // Skipping is not a failure: stored data stays, screens show last
    // success + delay. A manual refresh is the operator's probe.
    if (!options.manualProbe && !options.mockFailure) {
      const circuit = await loadProviderCircuit(ctx, provider);
      if (circuit.state === "open") {
        return { provider, ok: true, skipped: true, httpStatus: null,
          itemCount: null, error: null, message: circuit.detailKo };
      }
    }
    const startedAt = new Date();
    try {
      const result = options.mockFailure
        ? await (async (): Promise<CollectResult> => {
            // Deliberate mock HTTP 500 for the failure-recovery drill: the
            // same logging/status path runs, stored data is untouched.
            await new Promise((r) => setTimeout(r, 300));
            throw new ProviderError(
              "모의 장애 시험: HTTP 500 (의도적으로 발생시킨 실패)",
              500,
              `mock://${provider}/failure-drill`,
            );
          })()
        : await COLLECTORS[provider](ctx);
      await recordProviderOutcome(ctx, provider, {
        endpoint: result.endpoint,
        httpStatus: result.httpStatus,
        itemCount: result.itemCount,
        error: null,
        startedAt,
      });
      return {
        provider,
        ok: true,
        skipped: false,
        httpStatus: result.httpStatus,
        itemCount: result.itemCount,
        error: null,
        message: null,
      };
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError(String(error).slice(0, 240), null, provider);
      // Attempt time moves; last success and stored data do not.
      await recordProviderOutcome(ctx, provider, {
        endpoint: providerError.endpoint,
        httpStatus: providerError.httpStatus,
        itemCount: null,
        error: providerError.message,
        startedAt,
      });
      return {
        provider,
        ok: false,
        skipped: false,
        httpStatus: providerError.httpStatus,
        itemCount: null,
        error: providerError.message,
        message: null,
      };
    } finally {
      // Prune logs to the most recent 5000 rows (call-volume monitoring).
      const stale = await db
        .select({ id: schema.providerLogs.id })
        .from(schema.providerLogs)
        .orderBy(desc(schema.providerLogs.id))
        .offset(5000)
        .catch(() => []);
      if (stale.length > 0) {
        await db
          .delete(schema.providerLogs)
          .where(inArray(schema.providerLogs.id, stale.map((r) => r.id)))
          .catch(() => undefined);
      }
    }
  })();
  inFlight.set(provider, run);
  try {
    return await run;
  } finally {
    inFlight.delete(provider);
  }
}

// --- Yahoo chart: adjusted close, dividends/splits, bar gap-fill ---
// Verified live 2026-12-21 from this execution environment: the
// query1.finance.yahoo.com chart endpoint returns OHLCV, adjclose and
// dividend/split events (AAPL/SPY). Stooq is bot-blocked here and the
// Nasdaq dividend/option endpoints time out, so Yahoo chart is the
// working free source for adjusted prices and the Nasdaq-outage bar
// fallback. It is an unofficial vendor surface: rows are stored with
// source="yahoo-chart" (adjusted) / "yahoo" (bars) and never overwrite
// Nasdaq bars (gap-fill writes only uncovered dates, P0-4).
export interface YahooCollectResult {
  processed: number;
  succeeded: number;
  adjustedRows: number;
  barRowsInserted: number;
  corporateActions: number;
  failures: string[];
}

const etDateOf = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toLocaleDateString("en-CA", {
    timeZone: "America/New_York",
  });

export async function collectYahooHistory(
  ctx: Ctx,
  symbols: string[],
  range: "1y" | "5y" | "10y" | "max" = "5y",
  opts: { fillBars?: boolean; delayMs?: number } = {},
): Promise<YahooCollectResult> {
  const db = ctx.db<typeof schema>();
  const result: YahooCollectResult = {
    processed: 0, succeeded: 0, adjustedRows: 0,
    barRowsInserted: 0, corporateActions: 0, failures: [],
  };
  for (const rawSymbol of symbols) {
    const symbol = rawSymbol.toUpperCase();
    result.processed += 1;
    // Yahoo spells dual classes with a dash (BF-B).
    const yahooSymbol = symbol.replace(/\./g, "-").replace(/\//g, "-");
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=${range}&interval=1d&events=div%2Csplit`;
    try {
      const { text } = await fetchWithRetry(url, {
        headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
        timeoutMs: 15000,
        retries: 1,
      });
      const payload: unknown = JSON.parse(text);
      const chart = isRecord(payload) && isRecord(payload.chart) ? payload.chart : null;
      const first = chart && Array.isArray(chart.result) ? chart.result[0] : null;
      if (!isRecord(first)) throw new Error("Yahoo chart 응답에 결과가 없습니다");
      const timestamps = Array.isArray(first.timestamp) ? first.timestamp : [];
      const indicators = isRecord(first.indicators) ? first.indicators : {};
      const quoteArr = Array.isArray(indicators.quote) ? indicators.quote : [];
      const quote = isRecord(quoteArr[0]) ? quoteArr[0] : {};
      const adjArr = Array.isArray(indicators.adjclose) ? indicators.adjclose : [];
      const adj = isRecord(adjArr[0]) && Array.isArray(adjArr[0].adjclose)
        ? adjArr[0].adjclose : [];
      const col = (name: string): unknown[] =>
        Array.isArray(quote[name]) ? (quote[name] as unknown[]) : [];
      const opens = col("open"); const highs = col("high");
      const lows = col("low"); const closes = col("close");
      const volumes = col("volume");
      const events = isRecord(first.events) ? first.events : {};
      const dividendByDate = new Map<string, number>();
      if (isRecord(events.dividends)) {
        for (const ev of Object.values(events.dividends)) {
          if (!isRecord(ev)) continue;
          const amount = asNumber(ev.amount);
          const date = asNumber(ev.date);
          if (amount !== null && date !== null) {
            dividendByDate.set(etDateOf(date), amount);
          }
        }
      }
      const splitByDate = new Map<string, number>();
      if (isRecord(events.splits)) {
        for (const ev of Object.values(events.splits)) {
          if (!isRecord(ev)) continue;
          const num = asNumber(ev.numerator);
          const den = asNumber(ev.denominator);
          const date = asNumber(ev.date);
          if (num !== null && den !== null && den !== 0 && date !== null) {
            splitByDate.set(etDateOf(date), num / den);
          }
        }
      }
      const now = new Date();
      const adjustedRows: (typeof schema.adjustedPrices.$inferInsert)[] = [];
      const barRows: (typeof schema.priceHistory.$inferInsert)[] = [];
      for (let i = 0; i < timestamps.length; i += 1) {
        const ts = asNumber(timestamps[i]);
        const close = asNumber(closes[i]);
        const adjClose = asNumber(adj[i]);
        if (ts === null || close === null || close <= 0) continue;
        const date = etDateOf(ts);
        if (adjClose !== null && adjClose > 0) {
          adjustedRows.push({
            symbol, date, close, adjClose,
            dividend: dividendByDate.get(date) ?? null,
            splitFactor: splitByDate.get(date) ?? null,
            source: "yahoo-chart", fetchedAt: now,
          });
        }
        if (opts.fillBars !== false) {
          barRows.push({
            symbol, date,
            open: asNumber(opens[i]), high: asNumber(highs[i]),
            low: asNumber(lows[i]), close,
            volume: asNumber(volumes[i]),
            source: "yahoo", fetchedAt: now,
          });
        }
      }
      if (adjustedRows.length === 0 && barRows.length === 0) {
        throw new Error("Yahoo chart에 일봉이 없습니다");
      }
      const statements: BatchItem<"sqlite">[] = [];
      for (let i = 0; i < adjustedRows.length; i += 400) {
        statements.push(
          db.insert(schema.adjustedPrices)
            .values(adjustedRows.slice(i, i + 400))
            .onConflictDoUpdate({
              target: [
                schema.adjustedPrices.symbol,
                schema.adjustedPrices.date,
                schema.adjustedPrices.source,
              ],
              set: {
                close: sql`excluded.close`,
                adjClose: sql`excluded.adj_close`,
                dividend: sql`excluded.dividend`,
                splitFactor: sql`excluded.split_factor`,
                fetchedAt: now,
              },
            }),
        );
      }
      // Gap-fill only (P0-4): Yahoo bars are written only for dates
      // no other source covers, so the unofficial surface never
      // creates a parallel copy beside a Nasdaq/finance bar. Its own
      // earlier gap-fill rows are updated in place on revision.
      const covered = barRows.length > 0
        ? await datesCoveredByOtherSources(db, symbol, "yahoo")
        : new Set<string>();
      const gapBarRows = barRows.filter((r) => !covered.has(r.date));
      for (let i = 0; i < gapBarRows.length; i += 400) {
        statements.push(
          db.insert(schema.priceHistory)
            .values(gapBarRows.slice(i, i + 400))
            .onConflictDoUpdate({
              target: [
                schema.priceHistory.symbol,
                schema.priceHistory.date,
                schema.priceHistory.source,
              ],
              set: {
                open: sql`excluded.open`,
                high: sql`excluded.high`,
                low: sql`excluded.low`,
                close: sql`excluded.close`,
                volume: sql`excluded.volume`,
                fetchedAt: now,
              },
            }),
        );
      }
      const actionRows: (typeof schema.corporateActions.$inferInsert)[] = [
        ...[...dividendByDate.entries()].map(([eventDate, amount]) => ({
          symbol, eventDate, actionType: "dividend", amount, ratio: null,
          source: "yahoo-chart", sourceUrl: url, fetchedAt: now,
        })),
        ...[...splitByDate.entries()].map(([eventDate, ratio]) => ({
          symbol, eventDate, actionType: "split", amount: null, ratio,
          source: "yahoo-chart", sourceUrl: url, fetchedAt: now,
        })),
      ];
      if (actionRows.length > 0) {
        statements.push(
          db.insert(schema.corporateActions).values(actionRows)
            .onConflictDoUpdate({
              target: [
                schema.corporateActions.symbol,
                schema.corporateActions.eventDate,
                schema.corporateActions.actionType,
                schema.corporateActions.source,
              ],
              set: {
                amount: sql`excluded.amount`,
                ratio: sql`excluded.ratio`,
                fetchedAt: now,
              },
            }),
        );
      }
      const [firstStmt, ...restStmts] = statements;
      if (firstStmt) await db.batch([firstStmt, ...restStmts]);
      result.succeeded += 1;
      result.adjustedRows += adjustedRows.length;
      result.barRowsInserted += gapBarRows.length;
      result.corporateActions += actionRows.length;
    } catch (error) {
      result.failures.push(
        `${symbol}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200),
      );
    }
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 250));
  }
  return result;
}

// --- SEC all-filer current-filings stream (Atom) ---
// Verified live 2026-12-21: browse-edgar getcurrent Atom returns the
// latest filings across all filers with a declared User-Agent. This
// complements per-company submissions (filings table); it is a stream
// of the most recent ~100 filings, not a complete archive.
export async function collectSecFilingStream(
  ctx: Ctx,
  contactEmail: string,
  count = 100,
): Promise<{ fetched: number; stored: number }> {
  const db = ctx.db<typeof schema>();
  const url = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=&company=&dateb=&owner=include&count=${count}&output=atom`;
  const { text } = await fetchWithRetry(url, {
    headers: {
      "User-Agent": `FinancialMonitor/1.0 (personal research; ${contactEmail})`,
      Accept: "application/atom+xml,text/xml,*/*",
    },
    timeoutMs: 20000,
    retries: 1,
  });
  const members = await db.select({
    symbol: schema.universeMembers.symbol,
    cik: schema.universeMembers.cik,
  }).from(schema.universeMembers);
  const tickerByCik = new Map<string, string>();
  for (const m of members) {
    if (!m.cik) continue;
    const normalized = String(Number(m.cik));
    if (normalized !== "NaN" && !tickerByCik.has(normalized)) {
      tickerByCik.set(normalized, m.symbol);
    }
  }
  const decode = (s: string) => s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
  const entries = [...text.matchAll(/<entry>([\s\S]*?)<\/entry>/g)];
  const now = new Date();
  const rows: (typeof schema.secFilingStream.$inferInsert)[] = [];
  for (const match of entries) {
    const body = match[1] ?? "";
    const pick = (re: RegExp) => {
      const m = body.match(re);
      return m?.[1] ? decode(m[1]) : null;
    };
    const title = pick(/<title>([\s\S]*?)<\/title>/);
    const indexUrl = pick(/<link[^>]*href="([^"]+)"/);
    const updated = pick(/<updated>([\s\S]*?)<\/updated>/);
    const form = pick(/<category[^>]*term="([^"]+)"/);
    const accession = pick(/accession-number=([0-9-]+)/);
    const summary = pick(/<summary[^>]*>([\s\S]*?)<\/summary>/);
    const filedAt = summary?.match(/Filed:\s*([0-9-]+)/)?.[1] ?? null;
    const titleMatch = title?.match(/^(.+?)\s+-\s+(.+?)\s+\((\d+)\)/);
    const cikRaw = titleMatch?.[3] ?? null;
    if (!accession || !indexUrl || !form) continue;
    rows.push({
      accessionNumber: accession,
      cik: cikRaw ? cikRaw.padStart(10, "0") : "",
      ticker: cikRaw ? (tickerByCik.get(String(Number(cikRaw))) ?? null) : null,
      companyName: titleMatch?.[2] ?? null,
      form,
      filedAt,
      acceptanceDatetime: updated,
      title,
      items: null,
      indexUrl,
      documentUrl: null,
      fetchedAt: now,
    });
  }
  if (rows.length > 0) {
    await db.insert(schema.secFilingStream).values(rows).onConflictDoNothing();
  }
  // Bound the stream table to the most recent 5000 rows.
  const stale = await db.select({ id: schema.secFilingStream.id })
    .from(schema.secFilingStream)
    .orderBy(desc(schema.secFilingStream.id)).offset(5000).catch(() => []);
  if (stale.length > 0) {
    await db.delete(schema.secFilingStream)
      .where(inArray(schema.secFilingStream.id, stale.map((r) => r.id)))
      .catch(() => undefined);
  }
  return { fetched: entries.length, stored: rows.length };
}

// --- Treasury auction results (FiscalData API) ---
// Verified live 2026-12-21. Announced-but-not-yet-auctioned rows carry
// null results, so collection filters to auction_date <= today and
// keeps nulls null. The official data has no when-issued yield, so an
// auction tail cannot be computed and is never synthesized.
export async function collectTreasuryAuctionResults(
  ctx: Ctx,
  pageSize = 500,
): Promise<{ fetched: number; stored: number; latestAuctionDate: string | null }> {
  const db = ctx.db<typeof schema>();
  const today = new Date().toISOString().slice(0, 10);
  const numOrNull = (v: unknown) => {
    if (v === null || v === undefined || v === "null" || v === "") return null;
    return asNumber(v);
  };
  const now = new Date();
  type AuctionRow = typeof schema.treasuryAuctions.$inferInsert;
  const byKey = new Map<string, AuctionRow>();
  const merge = (row: AuctionRow) => {
    const key = `${row.cusip}|${row.auctionDate}`;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, row); return; }
    // Later sources win field-by-field, but a null never erases a
    // stored result (FiscalData publishes recent auctions with null
    // result fields months before the values land).
    const merged: AuctionRow = { ...prev };
    for (const [k, v] of Object.entries(row)) {
      if (v !== null && v !== undefined) {
        (merged as Record<string, unknown>)[k] = v;
      }
    }
    byKey.set(key, merged);
  };
  let fetched = 0;
  // FiscalData history first (deep backfill). Verified 2026-12-21: its
  // auctions dataset lags ~2 months (latest record 2026-10-30, results
  // null), so it cannot be the only source for recent auctions.
  try {
    const url = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/od/auctions_query"
      + `?format=json&page[size]=${pageSize}&sort=-auction_date&filter=auction_date:lte:${today}`;
    const { text } = await fetchWithRetry(url, { timeoutMs: 30000, retries: 1 });
    const payload: unknown = JSON.parse(text);
    const data = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
    fetched += data.length;
    for (const row of data) {
      if (!isRecord(row)) continue;
      const cusip = asString(row.cusip);
      const auctionDate = asString(row.auction_date);
      if (!cusip || !auctionDate) continue;
      merge({
        cusip,
        auctionDate,
        securityType: asString(row.security_type),
        securityTerm: asString(row.security_term),
        issueDate: asString(row.issue_date),
        maturityDate: asString(row.maturity_date),
        offeringAmount: numOrNull(row.offering_amt),
        highYield: numOrNull(row.high_yield),
        highDiscountRate: numOrNull(row.high_discnt_rate),
        bidToCover: numOrNull(row.bid_to_cover_ratio),
        totalAccepted: numOrNull(row.total_accepted),
        indirectAccepted: numOrNull(row.indirect_bidder_accepted),
        directAccepted: numOrNull(row.direct_bidder_accepted),
        dealerAccepted: numOrNull(row.primary_dealer_accepted),
        fetchedAt: now,
      });
    }
  } catch { /* TreasuryDirect below is the recent-results source */ }
  // TreasuryDirect auctioned-securities API: official results within
  // days of each auction (verified 2026-12-21, latest 2026-12-17 with
  // high yield/discount rate and bid-to-cover populated).
  const tdUrl = "https://www.treasurydirect.gov/TA_WS/securities/auctioned?format=json&days=180";
  const { text: tdText } = await fetchWithRetry(tdUrl, { timeoutMs: 30000, retries: 1 });
  const tdPayload: unknown = JSON.parse(tdText);
  const tdData = Array.isArray(tdPayload) ? tdPayload : [];
  fetched += tdData.length;
  for (const row of tdData) {
    if (!isRecord(row)) continue;
    const cusip = asString(row.cusip);
    const auctionDate = asString(row.competitiveAuctionCloseDate)?.slice(0, 10) ?? null;
    if (!cusip || !auctionDate || auctionDate > today) continue;
    const bidToCover = numOrNull(row.bidToCoverRatio);
    const highYield = numOrNull(row.highYield) ?? numOrNull(row.investmentRate);
    const highDiscountRate = numOrNull(row.highRate);
    // Announced-but-not-yet-auctioned rows carry no results; skip them
    // instead of storing empty shells.
    if (bidToCover === null && highYield === null && highDiscountRate === null) continue;
    merge({
      cusip,
      auctionDate,
      securityType: asString(row.securityType),
      securityTerm: asString(row.securityTerm),
      issueDate: asString(row.issueDate)?.slice(0, 10) ?? null,
      maturityDate: asString(row.maturityDate)?.slice(0, 10) ?? null,
      offeringAmount: numOrNull(row.offeringAmount),
      highYield,
      highDiscountRate,
      bidToCover,
      totalAccepted: numOrNull(row.totalParAwardedInsideOfOfferingAmount),
      indirectAccepted: numOrNull(row.indirectBiddersCompetitiveParAwarded),
      directAccepted: numOrNull(row.directBiddersCompetitiveParAwarded),
      dealerAccepted: numOrNull(row.primaryDealersCompetitiveParAwarded),
      fetchedAt: now,
    });
  }
  const rows = [...byKey.values()];
  const statements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    statements.push(
      db.insert(schema.treasuryAuctions).values(rows.slice(i, i + 200))
        .onConflictDoUpdate({
          target: [schema.treasuryAuctions.cusip, schema.treasuryAuctions.auctionDate],
          set: {
            securityType: sql`COALESCE(excluded.security_type, ${schema.treasuryAuctions.securityType})`,
            securityTerm: sql`COALESCE(excluded.security_term, ${schema.treasuryAuctions.securityTerm})`,
            issueDate: sql`COALESCE(excluded.issue_date, ${schema.treasuryAuctions.issueDate})`,
            maturityDate: sql`COALESCE(excluded.maturity_date, ${schema.treasuryAuctions.maturityDate})`,
            offeringAmount: sql`COALESCE(excluded.offering_amount, ${schema.treasuryAuctions.offeringAmount})`,
            highYield: sql`COALESCE(excluded.high_yield, ${schema.treasuryAuctions.highYield})`,
            highDiscountRate: sql`COALESCE(excluded.high_discount_rate, ${schema.treasuryAuctions.highDiscountRate})`,
            bidToCover: sql`COALESCE(excluded.bid_to_cover, ${schema.treasuryAuctions.bidToCover})`,
            totalAccepted: sql`COALESCE(excluded.total_accepted, ${schema.treasuryAuctions.totalAccepted})`,
            indirectAccepted: sql`COALESCE(excluded.indirect_accepted, ${schema.treasuryAuctions.indirectAccepted})`,
            directAccepted: sql`COALESCE(excluded.direct_accepted, ${schema.treasuryAuctions.directAccepted})`,
            dealerAccepted: sql`COALESCE(excluded.dealer_accepted, ${schema.treasuryAuctions.dealerAccepted})`,
            fetchedAt: now,
          },
        }),
    );
  }
  const [firstStmt, ...restStmts] = statements;
  if (firstStmt) await db.batch([firstStmt, ...restStmts]);
  const latestAuctionDate = rows.reduce<string | null>(
    (acc, r) => (acc === null || r.auctionDate > acc ? r.auctionDate : acc), null,
  );
  return { fetched, stored: rows.length, latestAuctionDate };
}
