// Materialized read models (separation plan stage 2).
//
// Builders for the default news list, indicator summaries, policy
// events, bills, calendar windows and the operations summary. Each
// builder reads stored rows only; the snapshot layer
// (snapshot-cache.ts) decides whether a read serves the stored
// payload, the stale last-good payload, or a live read-only compute,
// and the collection pipeline materializes fresh payloads after
// ingest (warmReadModels). Filtered/searched variants keep the
// direct stored-row query — only the heavy default views are
// materialized, so a search never serves a stale filtered answer.

import type { Ctx } from "@hatch/space-sdk";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import * as schema from "./schema";
import {
  loadIndicatorSummaries, loadNewsItems, loadProviderStatuses, toPolicyEvent,
  type IndicatorSummary,
} from "./dashboard-data";
import { BILL_STAGE_LABELS } from "./providers";
import {
  getOrComputeSnapshot, materializeSnapshot, snapshotFingerprint, snapshotMeta,
  type SnapshotKey, type SnapshotMeta, type SnapshotResult,
} from "./snapshot-cache";

export type { SnapshotMeta };

/** Read a materialized model: stored/stale-last-good/live, never a write. */
export async function readSnapshotModel<T>(
  ctx: Ctx,
  cacheKey: SnapshotKey,
  build: () => Promise<T>,
): Promise<{ payload: T; snapshot: SnapshotMeta }> {
  const fingerprint = await snapshotFingerprint(ctx, cacheKey);
  const snap = await getOrComputeSnapshot(ctx, cacheKey, fingerprint, build);
  return { payload: snap.payload, snapshot: snapshotMeta(cacheKey, snap) };
}

export interface NewsDefaultPayload {
  items: Awaited<ReturnType<typeof loadNewsItems>>;
  total: number;
}

/** Default archive view: newest-updated first, first page of 50. */
export async function buildNewsDefault(ctx: Ctx): Promise<NewsDefaultPayload> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.newsEvents)
    .orderBy(desc(schema.newsEvents.updatedAt)).limit(500);
  const items = await loadNewsItems(ctx, rows);
  const sorted = [...items].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt)
    || b.firstSeenAt.localeCompare(a.firstSeenAt)
    || b.id - a.id);
  return { items: sorted.slice(0, 50), total: sorted.length };
}

export async function buildIndicators(ctx: Ctx): Promise<{ items: IndicatorSummary[] }> {
  return { items: await loadIndicatorSummaries(ctx) };
}

export async function buildPolicyDefault(ctx: Ctx) {
  const rows = await ctx.db<typeof schema>().select().from(schema.policyEvents)
    .orderBy(desc(schema.policyEvents.publishedAt), desc(schema.policyEvents.id))
    .limit(300);
  return { items: rows.slice(0, 120).map(toPolicyEvent) };
}

export async function buildBillsDefault(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const [rows, policyRows, newsRows] = await Promise.all([
    db.select().from(schema.bills).orderBy(desc(schema.bills.latestActionDate)).limit(120),
    db.select().from(schema.policyEvents)
      .where(eq(schema.policyEvents.provider, "fedreg"))
      .orderBy(desc(schema.policyEvents.publishedAt)).limit(120),
    db.select({
      id: schema.newsEvents.id,
      titleKo: schema.newsEvents.titleKo,
      summaryKo: schema.newsEvents.summaryKo,
    }).from(schema.newsEvents).orderBy(desc(schema.newsEvents.updatedAt)).limit(120),
  ]);
  const items = rows.slice(0, 60).map((r) => {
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
  return { items, total: rows.length };
}

export interface CalendarItem {
  id: string;
  source: string;
  kind: string;
  titleKo: string;
  titleEn: string | null;
  eventDate: string;
  eventTimeEt: string | null;
  startsAtUtc: string | null;
  referencePeriod: string | null;
  confirmed: boolean;
  sourceUrl: string;
  relatedSeries: string | null;
  consensusValue: number | null;
  consensusNote: string | null;
  previousDate: string | null;
  changeNote: string | null;
  actualLabel: string | null;
  previousLabel: string | null;
}

export async function buildCalendar(
  ctx: Ctx,
  pastDays: number,
  futureDays: number,
): Promise<{ items: CalendarItem[] }> {
  const db = ctx.db<typeof schema>();
  const from = new Date(Date.now() - pastDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const to = new Date(Date.now() + futureDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
  // SQL window filter: loading the whole calendar table (plus every
  // indicator summary) left the home panel stuck loading.
  const allRows = await db.select().from(schema.calendarEvents)
    .where(and(gte(schema.calendarEvents.eventDate, from),
      lte(schema.calendarEvents.eventDate, to)))
    .orderBy(schema.calendarEvents.eventDate, schema.calendarEvents.eventTimeEt)
    .limit(2000);
  // The same release can arrive twice (FRED release calendar and the
  // BLS agent task). Keep the row carrying a reference period.
  const deduped = new Map<string, (typeof allRows)[number]>();
  for (const row of allRows) {
    const key = row.kind === "indicator" && row.relatedSeries
      ? `${row.eventDate}|${row.relatedSeries}`
      : row.id;
    const prior = deduped.get(key);
    if (!prior || (!prior.referencePeriod && row.referencePeriod)) deduped.set(key, row);
  }
  const rows = [...deduped.values()].sort((a, b) =>
    `${a.eventDate} ${a.eventTimeEt ?? ""}`.localeCompare(`${b.eventDate} ${b.eventTimeEt ?? ""}`),
  );
  const relatedIds = new Set(rows.map((r) => r.relatedSeries)
    .filter((v): v is string => Boolean(v)));
  const summaries = relatedIds.size > 0
    ? await loadIndicatorSummaries(ctx, relatedIds, 2) : [];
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
        actualLabel: ind && ind.latestValue !== null
          ? `최근 실제치 ${fmt(ind.latestValue, ind.unit)} (기준 ${ind.latestPeriod})`
          : null,
        previousLabel: ind && ind.prevValue !== null
          ? `이전치 ${fmt(ind.prevValue, ind.unit)}` : null,
      };
    }),
  };
}

export interface OperationsSummary {
  jobs: {
    jobKey: string;
    enabled: boolean;
    autoPaused: boolean;
    consecutiveFailures: number;
    pausedUntil: string | null;
    lastSuccessAt: string | null;
    lastRunAt: string | null;
    lastStatus: string | null;
  }[];
  providers: {
    provider: string;
    labelKo: string;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
  }[];
  runs24h: number;
  failures24h: number;
}

/** Light operations summary for the SLO section (full detail stays in getOperations). */
export async function buildOperationsSummary(ctx: Ctx): Promise<OperationsSummary> {
  const db = ctx.db<typeof schema>();
  const [states, providers, counts] = await Promise.all([
    db.select().from(schema.operationJobState),
    loadProviderStatuses(ctx),
    db.all<{ runs: number; failures: number }>(sql`
      SELECT count(*) AS runs,
        coalesce(sum(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failures
      FROM operation_runs WHERE started_at >= ${Date.now() - 24 * 3600_000}`),
  ]);
  const jobs = await Promise.all(states.map(async (state) => {
    const last = await db.select({
      startedAt: schema.operationRuns.startedAt,
      status: schema.operationRuns.status,
    }).from(schema.operationRuns)
      .where(eq(schema.operationRuns.jobKey, state.jobKey))
      .orderBy(desc(schema.operationRuns.id)).limit(1);
    return {
      jobKey: state.jobKey,
      enabled: state.enabled,
      autoPaused: state.autoPaused,
      consecutiveFailures: state.consecutiveFailures,
      pausedUntil: state.pausedUntil?.toISOString() ?? null,
      lastSuccessAt: state.lastSuccessAt?.toISOString() ?? null,
      lastRunAt: last[0]?.startedAt.toISOString() ?? null,
      lastStatus: last[0]?.status ?? null,
    };
  }));
  return {
    jobs: jobs.sort((a, b) => a.jobKey.localeCompare(b.jobKey)),
    providers: providers.map((p) => ({
      provider: p.provider,
      labelKo: p.labelKo,
      lastAttemptAt: p.lastAttemptAt,
      lastSuccessAt: p.lastSuccessAt,
      lastError: p.lastError,
    })),
    runs24h: Number(counts[0]?.runs ?? 0),
    failures24h: Number(counts[0]?.failures ?? 0),
  };
}

/** Which read models a collection scope refreshes after ingest. */
export const WARM_SCOPES = {
  news: ["news-default:v1", "bills:v1", "operations-summary:v1"],
  indicators: ["indicators:v1", "calendar-home:v1", "calendar:v1", "operations-summary:v1"],
  policy: ["policy:v1", "bills:v1", "operations-summary:v1"],
  calendar: ["calendar-home:v1", "calendar:v1", "operations-summary:v1"],
  quotes: ["operations-summary:v1"],
  operations: ["operations-summary:v1"],
  all: [
    "news-default:v1", "indicators:v1", "policy:v1", "bills:v1",
    "calendar-home:v1", "calendar:v1", "operations-summary:v1",
  ],
} as const satisfies Record<string, readonly SnapshotKey[]>;

export type WarmScope = keyof typeof WARM_SCOPES;

const BUILDERS: Partial<Record<SnapshotKey, (ctx: Ctx) => Promise<unknown>>> = {
  "news-default:v1": buildNewsDefault,
  "indicators:v1": buildIndicators,
  "policy:v1": buildPolicyDefault,
  "bills:v1": buildBillsDefault,
  "calendar-home:v1": (ctx) => buildCalendar(ctx, 0, 30),
  "calendar:v1": (ctx) => buildCalendar(ctx, 14, 60),
  "operations-summary:v1": buildOperationsSummary,
};

/**
 * Materialize the read models a collection scope touched. Called
 * from ingest/collect/write paths only; failures are reported per
 * model and never fail the collection that triggered warming —
 * the stale last-good payload keeps serving with its basis time.
 */
export async function warmReadModels(
  ctx: Ctx,
  scope: WarmScope,
): Promise<{ cacheKey: string; ok: boolean; persisted: boolean; error: string | null }[]> {
  const results: { cacheKey: string; ok: boolean; persisted: boolean; error: string | null }[] = [];
  for (const cacheKey of WARM_SCOPES[scope]) {
    const build = BUILDERS[cacheKey];
    if (!build) continue;
    try {
      const snap: SnapshotResult<unknown> = await materializeSnapshot(ctx, cacheKey, () => build(ctx));
      results.push({ cacheKey, ok: true, persisted: snap.persisted, error: null });
    } catch (error) {
      results.push({
        cacheKey, ok: false, persisted: false,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      });
    }
  }
  return results;
}
