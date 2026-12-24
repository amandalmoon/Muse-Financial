// Stage 4 history accumulation (2026-12-24 completeness plan §4):
// the diff-based interval recording of P2-2c widened to shares
// outstanding, market cap, index membership and sector/industry
// classification. Recording starts now and is never backfilled: the
// first run writes current values as a baseline, and every earlier
// interval stays "시점 정보 없음" (no point-in-time information)
// instead of being filled with current values.
//
// Shapes differ by attribute, on purpose:
// - shares_history is an interval: a new row only when the reported
//   count/concept/class/period actually changes (filing-driven).
// - market_cap_history is a dated observation: cap moves with price
//   daily, so an interval per change would be a daily row anyway
//   with worse semantics. Each observation keeps its derivation
//   method (nasdaq vendor figure vs shares_x_price derived) and the
//   shares snapshot behind it; the observation date is the screener
//   (or shares-fetch, for derived caps) date, never the recording
//   date, so a stale screener cannot mint a fresh-looking row.
// - index_membership_history is an interval per index (sp500 is the
//   only membership held); additions/removals are the interval
//   starts/ends. A baseline interval's valid_from is the recording
//   start, explicitly not the entry date.
// - classification_history keeps GICS (S&P list, current members
//   only — the stored GICS sector goes stale after removal, so the
//   interval closes when membership ends) separate from the Nasdaq
//   screener taxonomy (listed securities only).
//
// Scope is common equity + ADR, matching grade classification:
// preferred/warrant/unit/fund vendor caps repeat the issuer cap and
// their taxonomy rows are inventory, not analysis input. Recording
// is diff-based against open intervals / same-date observations, so
// every refresh path is caught and re-running writes nothing.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { isEquityType } from "./grades";
import { invalidate } from "./invalidate";

export type AttributeHistorySource =
  | "baseline" | "list_refresh" | "shares_collect" | "manual";

export interface AttributeHistorySummary {
  recordedAt: string;
  membersScanned: number;
  skippedNoSecurityId: number;
  baseline: boolean;
  sharesIntervalsOpened: number;
  sharesIntervalsClosed: number;
  marketCapObservationsWritten: number;
  indexIntervalsOpened: number;
  indexIntervalsClosed: number;
  classificationIntervalsOpened: number;
  classificationIntervalsClosed: number;
  sharesHistoryRows: number;
  marketCapHistoryRows: number;
  indexMembershipRows: number;
  classificationHistoryRows: number;
  currentSharesIntervals: number;
  currentIndexMembers: number;
  latestMarketCapDate: string | null;
}

function chunks<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

async function runBatch(ctx: Ctx, statements: BatchItem<"sqlite">[]): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const chunk of chunks(statements, 400)) {
    const [first, ...rest] = chunk;
    if (first) await db.batch([first, ...rest]);
  }
}

async function count(ctx: Ctx, query: string): Promise<number> {
  const rows = await ctx.db<typeof schema>().all<{ n: number }>(sql.raw(query));
  return Number(rows[0]?.n ?? 0);
}

const dateOf = (value: Date | null): string | null =>
  value === null ? null : value.toISOString().slice(0, 10);

/**
 * Record attribute history by diffing current member state against
 * what is already recorded. Full scan only: index membership and
 * classification removals cannot be told from unscanned members, and
 * the scan is one pass over ~7.4k member rows plus open intervals.
 */
export async function recordAttributeHistory(
  ctx: Ctx,
  options: { source: Exclude<AttributeHistorySource, "baseline"> },
): Promise<AttributeHistorySummary> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const members = await db.select({
    symbol: schema.universeMembers.symbol,
    listed: schema.universeMembers.listed,
    inSp500: schema.universeMembers.inSp500,
    securityType: schema.universeMembers.securityType,
    securityId: schema.universeMembers.securityId,
    sector: schema.universeMembers.sector,
    subIndustry: schema.universeMembers.subIndustry,
    nasdaqSector: schema.universeMembers.nasdaqSector,
    industry: schema.universeMembers.industry,
    marketCap: schema.universeMembers.marketCap,
    marketCapSource: schema.universeMembers.marketCapSource,
    sharesOutstanding: schema.universeMembers.sharesOutstanding,
    sharesClass: schema.universeMembers.sharesClass,
    sharesConcept: schema.universeMembers.sharesConcept,
    sharesPeriodEnd: schema.universeMembers.sharesPeriodEnd,
    sharesFiled: schema.universeMembers.sharesFiled,
    sharesSourceUrl: schema.universeMembers.sharesSourceUrl,
    screenerAt: schema.universeMembers.screenerAt,
    sharesFetchedAt: schema.universeMembers.sharesFetchedAt,
  }).from(schema.universeMembers);
  const equity = members.filter((m) => isEquityType(m.securityType));
  const stamped = equity.filter(
    (m): m is typeof m & { securityId: number } => m.securityId !== null,
  );
  const skippedNoSecurityId = equity.length - stamped.length;

  // Baseline is a table-level state: the first recording overall.
  // A security first appearing later is an addition/fill, never a
  // baseline row, so its interval start stays meaningful.
  const priorRows = await count(ctx,
    `SELECT (SELECT COUNT(*) FROM shares_history)
          + (SELECT COUNT(*) FROM market_cap_history)
          + (SELECT COUNT(*) FROM index_membership_history)
          + (SELECT COUNT(*) FROM classification_history) AS n`);
  const baseline = priorRows === 0;
  const source: AttributeHistorySource = baseline ? "baseline" : options.source;
  // Index/classification rows do not take the shares_collect source.
  const listSource: "baseline" | "list_refresh" | "manual" =
    source === "shares_collect" ? "list_refresh" : source;

  // ---- open intervals ----
  const openShares = new Map<number, {
    id: number; sharesOutstanding: number; sharesClass: string | null;
    sharesConcept: string | null; periodEnd: string | null; filed: string | null;
  }>();
  for (const row of await db.select().from(schema.sharesHistory)
    .where(sql`${schema.sharesHistory.validTo} IS NULL`)) {
    openShares.set(row.securityId, row);
  }
  const openIndex = new Map<number, { id: number }>();
  for (const row of await db.select({
    id: schema.indexMembershipHistory.id,
    securityId: schema.indexMembershipHistory.securityId,
  }).from(schema.indexMembershipHistory)
    .where(sql`${schema.indexMembershipHistory.validTo} IS NULL`)) {
    openIndex.set(row.securityId, row);
  }
  const openClass = new Map<string, {
    id: number; sector: string | null; industry: string | null;
  }>();
  for (const row of await db.select().from(schema.classificationHistory)
    .where(sql`${schema.classificationHistory.validTo} IS NULL`)) {
    openClass.set(`${row.securityId}:${row.taxonomy}`, row);
  }

  // ---- market-cap observation candidates + same-date compare ----
  interface CapCandidate {
    securityId: number; ticker: string; asOfDate: string;
    marketCap: number; marketCapSource: string;
    sharesOutstanding: number | null;
  }
  const capCandidates: CapCandidate[] = [];
  for (const member of stamped) {
    if (!member.listed || member.marketCap === null || member.marketCap <= 0
      || (member.marketCapSource !== "nasdaq"
        && member.marketCapSource !== "shares_x_price")) continue;
    // Observation date = when the inputs were observed. A derived
    // cap reprices on screener refresh and re-verifies shares on
    // shares collect, so the later of the two is its knowledge date.
    const observedMs = Math.max(
      member.screenerAt?.getTime() ?? 0,
      member.marketCapSource === "shares_x_price"
        ? member.sharesFetchedAt?.getTime() ?? 0
        : 0,
    );
    const asOfDate = observedMs > 0
      ? new Date(observedMs).toISOString().slice(0, 10)
      : dateOf(now);
    if (asOfDate === null) continue;
    capCandidates.push({
      securityId: member.securityId,
      ticker: member.symbol,
      asOfDate,
      marketCap: member.marketCap,
      marketCapSource: member.marketCapSource,
      sharesOutstanding: member.sharesOutstanding,
    });
  }
  const existingCaps = new Map<string, {
    marketCap: number; marketCapSource: string;
    sharesOutstanding: number | null;
  }>();
  if (capCandidates.length > 0) {
    // Same-date rows inside a 60-day window cover every normal
    // refresh cadence; an older observation date simply upserts
    // (still correct, counted as written).
    const rows = await db.all<{
      security_id: number; as_of_date: string; market_cap: number;
      market_cap_source: string; shares_outstanding: number | null;
    }>(sql.raw(
      `SELECT security_id, as_of_date, market_cap, market_cap_source,
              shares_outstanding
       FROM market_cap_history
       WHERE as_of_date >= date('now', '-60 days')`,
    ));
    for (const row of rows) {
      existingCaps.set(`${row.security_id}:${row.as_of_date}`, {
        marketCap: row.market_cap,
        marketCapSource: row.market_cap_source,
        sharesOutstanding: row.shares_outstanding,
      });
    }
  }
  const capWrites = capCandidates.filter((candidate) => {
    const existing = existingCaps.get(
      `${candidate.securityId}:${candidate.asOfDate}`);
    return !existing
      || existing.marketCap !== candidate.marketCap
      || existing.marketCapSource !== candidate.marketCapSource
      || existing.sharesOutstanding !== candidate.sharesOutstanding;
  });

  // ---- interval diffs ----
  const closes: BatchItem<"sqlite">[] = [];
  const sharesInserts: (typeof schema.sharesHistory.$inferInsert)[] = [];
  const indexInserts: (typeof schema.indexMembershipHistory.$inferInsert)[] = [];
  const classInserts: (typeof schema.classificationHistory.$inferInsert)[] = [];
  let sharesClosed = 0;
  let indexClosed = 0;
  let classClosed = 0;

  for (const member of stamped) {
    // Shares outstanding interval.
    const openShare = openShares.get(member.securityId);
    const sharesKnown = member.sharesOutstanding !== null
      && member.sharesOutstanding > 0;
    if (!sharesKnown) {
      if (openShare) {
        closes.push(db.update(schema.sharesHistory).set({ validTo: now })
          .where(eq(schema.sharesHistory.id, openShare.id)));
        sharesClosed += 1;
      }
    } else if (!openShare
      || openShare.sharesOutstanding !== member.sharesOutstanding
      || openShare.sharesClass !== member.sharesClass
      || openShare.sharesConcept !== member.sharesConcept
      || openShare.periodEnd !== member.sharesPeriodEnd
      || openShare.filed !== member.sharesFiled) {
      if (openShare) {
        closes.push(db.update(schema.sharesHistory).set({ validTo: now })
          .where(eq(schema.sharesHistory.id, openShare.id)));
        sharesClosed += 1;
      }
      sharesInserts.push({
        securityId: member.securityId,
        ticker: member.symbol,
        sharesOutstanding: member.sharesOutstanding as number,
        sharesClass: member.sharesClass,
        sharesConcept: member.sharesConcept,
        periodEnd: member.sharesPeriodEnd,
        filed: member.sharesFiled,
        sourceUrl: member.sharesSourceUrl,
        validFrom: now,
        validTo: null,
        source,
      });
    }

    // S&P 500 membership interval.
    const openMember = openIndex.get(member.securityId);
    if (member.inSp500 && !openMember) {
      indexInserts.push({
        securityId: member.securityId,
        ticker: member.symbol,
        indexName: "sp500",
        validFrom: now,
        validTo: null,
        source: listSource,
        detail: baseline
          ? "기록 시작 시점 구성원 (편입 시점 아님, 이전 구간은 시점 정보 없음)"
          : "S&P 500 편입 (목록 갱신에서 확인)",
      });
    } else if (!member.inSp500 && openMember) {
      closes.push(db.update(schema.indexMembershipHistory).set({ validTo: now })
        .where(eq(schema.indexMembershipHistory.id, openMember.id)));
      indexClosed += 1;
    }

    // Classification intervals. GICS is authoritative only for
    // current S&P members (the stored sector is kept after removal
    // and would go stale); the Nasdaq taxonomy only while listed.
    const taxonomies = [
      {
        taxonomy: "gics" as const,
        sector: member.inSp500 ? member.sector : null,
        industry: member.inSp500 ? member.subIndustry : null,
      },
      {
        taxonomy: "nasdaq" as const,
        sector: member.listed ? member.nasdaqSector : null,
        industry: member.listed ? member.industry : null,
      },
    ];
    for (const entry of taxonomies) {
      const key = `${member.securityId}:${entry.taxonomy}`;
      const open = openClass.get(key);
      const known = entry.sector !== null || entry.industry !== null;
      if (!known) {
        if (open) {
          closes.push(db.update(schema.classificationHistory)
            .set({ validTo: now })
            .where(eq(schema.classificationHistory.id, open.id)));
          classClosed += 1;
        }
        continue;
      }
      if (open && open.sector === entry.sector
        && open.industry === entry.industry) continue;
      if (open) {
        closes.push(db.update(schema.classificationHistory)
          .set({ validTo: now })
          .where(eq(schema.classificationHistory.id, open.id)));
        classClosed += 1;
      }
      classInserts.push({
        securityId: member.securityId,
        ticker: member.symbol,
        taxonomy: entry.taxonomy,
        sector: entry.sector,
        industry: entry.industry,
        validFrom: now,
        validTo: null,
        source: listSource,
      });
    }
  }

  // Closes first so partial unique indexes on open intervals hold.
  await runBatch(ctx, closes);
  for (const chunk of chunks(sharesInserts, 200)) {
    await db.insert(schema.sharesHistory).values(chunk);
  }
  for (const chunk of chunks(indexInserts, 200)) {
    await db.insert(schema.indexMembershipHistory).values(chunk);
  }
  for (const chunk of chunks(classInserts, 200)) {
    await db.insert(schema.classificationHistory).values(chunk);
  }
  for (const chunk of chunks(capWrites, 200)) {
    await db.insert(schema.marketCapHistory).values(chunk.map((c) => ({
      securityId: c.securityId,
      ticker: c.ticker,
      asOfDate: c.asOfDate,
      marketCap: c.marketCap,
      marketCapSource: c.marketCapSource,
      sharesOutstanding: c.sharesOutstanding,
      recordedAt: now,
    }))).onConflictDoUpdate({
      target: [schema.marketCapHistory.securityId, schema.marketCapHistory.asOfDate],
      set: {
        ticker: sql`excluded.ticker`,
        marketCap: sql`excluded.market_cap`,
        marketCapSource: sql`excluded.market_cap_source`,
        sharesOutstanding: sql`excluded.shares_outstanding`,
        recordedAt: sql`excluded.recorded_at`,
      },
    });
  }

  const latestCap = await db.all<{ d: string | null }>(sql.raw(
    `SELECT MAX(as_of_date) d FROM market_cap_history`));
  return {
    recordedAt: now.toISOString(),
    membersScanned: equity.length,
    skippedNoSecurityId,
    baseline,
    sharesIntervalsOpened: sharesInserts.length,
    sharesIntervalsClosed: sharesClosed,
    marketCapObservationsWritten: capWrites.length,
    indexIntervalsOpened: indexInserts.length,
    indexIntervalsClosed: indexClosed,
    classificationIntervalsOpened: classInserts.length,
    classificationIntervalsClosed: classClosed,
    sharesHistoryRows: await count(ctx, `SELECT COUNT(*) n FROM shares_history`),
    marketCapHistoryRows: await count(ctx,
      `SELECT COUNT(*) n FROM market_cap_history`),
    indexMembershipRows: await count(ctx,
      `SELECT COUNT(*) n FROM index_membership_history`),
    classificationHistoryRows: await count(ctx,
      `SELECT COUNT(*) n FROM classification_history`),
    currentSharesIntervals: await count(ctx,
      `SELECT COUNT(*) n FROM shares_history WHERE valid_to IS NULL`),
    currentIndexMembers: await count(ctx,
      `SELECT COUNT(*) n FROM index_membership_history WHERE valid_to IS NULL`),
    latestMarketCapDate: latestCap[0]?.d ?? null,
  };
}

const summarySchema = z.object({
  recordedAt: z.string(),
  membersScanned: z.number(),
  skippedNoSecurityId: z.number(),
  baseline: z.boolean(),
  sharesIntervalsOpened: z.number(),
  sharesIntervalsClosed: z.number(),
  marketCapObservationsWritten: z.number(),
  indexIntervalsOpened: z.number(),
  indexIntervalsClosed: z.number(),
  classificationIntervalsOpened: z.number(),
  classificationIntervalsClosed: z.number(),
  sharesHistoryRows: z.number(),
  marketCapHistoryRows: z.number(),
  indexMembershipRows: z.number(),
  classificationHistoryRows: z.number(),
  currentSharesIntervals: z.number(),
  currentIndexMembers: z.number(),
  latestMarketCapDate: z.string().nullable(),
});

export function createAttributeHistoryActions() {
  return {
    getAttributeHistory: defineAction({
      description:
        "Attribute history accumulation status (stage 4): recording start and row/current counts for shares-outstanding intervals, market-cap dated observations (with derivation method), S&P 500 membership intervals and GICS/Nasdaq classification intervals, plus recent membership/classification/shares changes. Intervals before recording started are absent by design (no point-in-time information), never backfilled.",
      request: z.object({}),
      response: z.object({
        recordingStartedAt: z.string().nullable(),
        shares: z.object({
          rows: z.number(), currentIntervals: z.number(),
          membersWithShares: z.number(), coreExtendedWithShares: z.number(),
          coreExtendedTotal: z.number(),
        }),
        marketCap: z.object({
          rows: z.number(), latestDate: z.string().nullable(),
          latestDateSecurities: z.number(), observationDates: z.number(),
          nasdaqRows: z.number(), derivedRows: z.number(),
        }),
        indexMembership: z.object({
          rows: z.number(), currentMembers: z.number(),
          membersInUniverse: z.number(),
          additions: z.number(), removals: z.number(),
        }),
        classification: z.object({
          rows: z.number(), currentGics: z.number(), currentNasdaq: z.number(),
          changes: z.number(),
        }),
        recentIndexEvents: z.array(z.object({
          ticker: z.string(), event: z.string(), eventAt: z.string(),
          detail: z.string().nullable(),
        })),
        recentClassificationChanges: z.array(z.object({
          ticker: z.string(), taxonomy: z.string(),
          sector: z.string().nullable(), industry: z.string().nullable(),
          validFrom: z.string(),
        })),
        recentSharesChanges: z.array(z.object({
          ticker: z.string(), sharesOutstanding: z.number(),
          periodEnd: z.string().nullable(), filed: z.string().nullable(),
          validFrom: z.string(),
        })),
        notesKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const started = await db.all<{ t: number | null }>(sql.raw(
          `SELECT MIN(t) t FROM (
             SELECT MIN(valid_from) t FROM shares_history
             UNION ALL SELECT MIN(recorded_at) FROM market_cap_history
             UNION ALL SELECT MIN(valid_from) FROM index_membership_history
             UNION ALL SELECT MIN(valid_from) FROM classification_history)`,
        ));
        const startedMs = started[0]?.t ?? null;
        const capAgg = await db.all<{
          latest: string | null; dates: number;
          nasdaq_rows: number; derived_rows: number;
        }>(sql.raw(
          `SELECT MAX(as_of_date) latest,
                  COUNT(DISTINCT as_of_date) dates,
                  SUM(CASE WHEN market_cap_source = 'nasdaq' THEN 1 ELSE 0 END) nasdaq_rows,
                  SUM(CASE WHEN market_cap_source = 'shares_x_price' THEN 1 ELSE 0 END) derived_rows
           FROM market_cap_history`,
        ));
        const latestDate = capAgg[0]?.latest ?? null;
        const recentIndex = await db.all<{
          ticker: string; event: string; event_at: number;
          detail: string | null;
        }>(sql.raw(
          `SELECT ticker, event, event_at, detail FROM (
             SELECT ticker, 'added' event, valid_from event_at, detail, id
             FROM index_membership_history WHERE source != 'baseline'
             UNION ALL
             SELECT ticker, 'removed' event, valid_to event_at, detail, id
             FROM index_membership_history WHERE valid_to IS NOT NULL)
           ORDER BY event_at DESC, id DESC LIMIT 10`,
        ));
        const recentClass = await db.all<{
          ticker: string; taxonomy: string; sector: string | null;
          industry: string | null; valid_from: number;
        }>(sql.raw(
          `SELECT ticker, taxonomy, sector, industry, valid_from
           FROM classification_history WHERE source != 'baseline'
           ORDER BY id DESC LIMIT 10`,
        ));
        const recentShares = await db.all<{
          ticker: string; shares_outstanding: number;
          period_end: string | null; filed: string | null;
          valid_from: number;
        }>(sql.raw(
          `SELECT ticker, shares_outstanding, period_end, filed, valid_from
           FROM shares_history WHERE source != 'baseline'
           ORDER BY id DESC LIMIT 10`,
        ));
        return {
          recordingStartedAt: startedMs === null
            ? null : new Date(startedMs).toISOString(),
          shares: {
            rows: await count(ctx, `SELECT COUNT(*) n FROM shares_history`),
            currentIntervals: await count(ctx,
              `SELECT COUNT(*) n FROM shares_history WHERE valid_to IS NULL`),
            membersWithShares: await count(ctx,
              `SELECT COUNT(*) n FROM universe_members
               WHERE listed = 1 AND security_type IN ('common', 'adr')
                 AND shares_outstanding IS NOT NULL`),
            coreExtendedWithShares: await count(ctx,
              `SELECT COUNT(*) n FROM universe_members
               WHERE listed = 1 AND security_type IN ('common', 'adr')
                 AND COALESCE(grade, provisional_grade) IN ('core', 'extended')
                 AND shares_outstanding IS NOT NULL`),
            coreExtendedTotal: await count(ctx,
              `SELECT COUNT(*) n FROM universe_members
               WHERE listed = 1 AND security_type IN ('common', 'adr')
                 AND COALESCE(grade, provisional_grade) IN ('core', 'extended')`),
          },
          marketCap: {
            rows: await count(ctx, `SELECT COUNT(*) n FROM market_cap_history`),
            latestDate,
            latestDateSecurities: latestDate === null ? 0 : await count(ctx,
              `SELECT COUNT(*) n FROM market_cap_history
               WHERE as_of_date = '${latestDate}'`),
            observationDates: Number(capAgg[0]?.dates ?? 0),
            nasdaqRows: Number(capAgg[0]?.nasdaq_rows ?? 0),
            derivedRows: Number(capAgg[0]?.derived_rows ?? 0),
          },
          indexMembership: {
            rows: await count(ctx,
              `SELECT COUNT(*) n FROM index_membership_history`),
            currentMembers: await count(ctx,
              `SELECT COUNT(*) n FROM index_membership_history
               WHERE valid_to IS NULL`),
            membersInUniverse: await count(ctx,
              `SELECT COUNT(*) n FROM universe_members
               WHERE in_sp500 = 1 AND security_type IN ('common', 'adr')`),
            additions: await count(ctx,
              `SELECT COUNT(*) n FROM index_membership_history
               WHERE source != 'baseline'`),
            removals: await count(ctx,
              `SELECT COUNT(*) n FROM index_membership_history
               WHERE valid_to IS NOT NULL`),
          },
          classification: {
            rows: await count(ctx,
              `SELECT COUNT(*) n FROM classification_history`),
            currentGics: await count(ctx,
              `SELECT COUNT(*) n FROM classification_history
               WHERE taxonomy = 'gics' AND valid_to IS NULL`),
            currentNasdaq: await count(ctx,
              `SELECT COUNT(*) n FROM classification_history
               WHERE taxonomy = 'nasdaq' AND valid_to IS NULL`),
            changes: await count(ctx,
              `SELECT COUNT(*) n FROM classification_history
               WHERE source != 'baseline'`),
          },
          recentIndexEvents: recentIndex.map((row) => ({
            ticker: row.ticker,
            event: row.event,
            eventAt: new Date(row.event_at).toISOString(),
            detail: row.detail,
          })),
          recentClassificationChanges: recentClass.map((row) => ({
            ticker: row.ticker,
            taxonomy: row.taxonomy,
            sector: row.sector,
            industry: row.industry,
            validFrom: new Date(row.valid_from).toISOString(),
          })),
          recentSharesChanges: recentShares.map((row) => ({
            ticker: row.ticker,
            sharesOutstanding: row.shares_outstanding,
            periodEnd: row.period_end,
            filed: row.filed,
            validFrom: new Date(row.valid_from).toISOString(),
          })),
          notesKo: [
            "기록 시작 이전 구간은 시점 정보 없음입니다. 과거 시가총액·주식수·지수 구성·분류를 현재 값으로 소급해 채우지 않습니다. 기준선 구간의 시작은 기록 시작 시점이지 편입·변경 시점이 아닙니다.",
            "시가총액은 가격 따라 매일 움직여 구간이 아니라 관측일 단위 관측으로 쌓고, 산출 방식(Nasdaq 벤더 값 대 발행주식수×가격 파생)을 행마다 남깁니다. 관측일은 스크리너(파생값은 주식수 확인일과 비교해 늦은 쪽) 날짜라 목록 갱신이 멈추면 관측도 멈춥니다.",
            "발행주식수 구간은 공시로 확인된 값이 바뀔 때만 새 행이 생기며 개념·종류·기준일·공시일을 함께 보존합니다. 핵심·확장급은 순환 수집으로 채워 가고, 확인되지 않은 종목은 비워 둡니다.",
            "지수 구성은 S&P 500만 보유합니다. GICS 분류는 현재 구성원에게만 유효하다고 보고 제외 시 구간을 닫으며, Nasdaq 분류는 상장 중에만 구간을 유지합니다.",
          ],
        };
      },
    }),

    recordAttributeHistory: defineAction({
      description:
        "Records shares/market-cap/index-membership/classification history by diffing current member state against recorded history (stage 4). First run writes the baseline; unchanged attributes write nothing. Idempotent.",
      request: z.object({}),
      response: summarySchema,
      async handler(ctx) {
        const summary = await recordAttributeHistory(ctx, { source: "manual" });
        invalidate(ctx, "operations", "universe");
        return summary;
      },
    }),
  };
}
