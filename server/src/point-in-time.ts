// P2-2d point-in-time read path (2026-12-24 design §5.2·§5.3·§5.4·§6).
//
// One explicit as-of query: given a ticker and a 기준일 (as-of date),
// return only what was knowable on that date —
// - financial facts whose filing date (filing_dict.filed) is on or
//   before the date; later restatements never leak into the known
//   values, and facts with a missing/invalid filed date are excluded
//   and counted, never assigned an invented date (design §5.3);
// - the latest consensus revision snapshot with as_of <= cutoff per
//   report (P0-4 revision history, security_id link from 0033);
// - the grade interval and universe-composition state valid at the
//   cutoff (P2-2c recording; before recording started the answer is
//   "시점 정보 없음", never the current value — design §6-2);
// - the unadjusted canonical close on/before the date (source
//   priority view, §6-3), with the adjusted close shown only as a
//   retrospectively-adjusted figure (§5.4, §9-2: no adjustment-factor
//   history is kept).
// Default screens keep reading the latest values; this path is opt-in
// for analysis/backtest use, and every result carries its basis date,
// the intervals used, and the exclusion counts (§6-4).

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { loadFacts, type FactRow } from "./financials-store";
import { FINANCIAL_METRICS } from "./history";
import { GRADE_LABEL_KO, type Grade } from "./grades";

const FILED_RE = /^\d{4}-\d{2}-\d{2}$/;

// Canonical metrics shown in the point-in-time panel: exact-candidate
// concepts only (broader/narrower candidates are never merged here,
// same rule as the normalized financials screen).
const PIT_METRIC_IDS = [
  "revenue", "gross_profit", "operating_income", "net_income",
  "eps_diluted", "operating_cash_flow", "assets", "liabilities",
  "equity", "cash",
];

interface MetricValue {
  value: number;
  periodEnd: string;
  periodStart: string | null;
  filed: string;
  form: string | null;
  concept: string;
  accession: string;
  sourceUrl: string | null;
}

function pickMetricValue(
  facts: FactRow[],
  def: (typeof FINANCIAL_METRICS)[number],
): MetricValue | null {
  const exact = def.candidates
    .filter((candidate) => candidate.relation === "exact")
    .map((candidate) => candidate.concept);
  const rows = facts.filter((fact) => {
    if (!exact.includes(fact.concept) || fact.unit !== def.unit) return false;
    if (def.kind === "instant") return fact.periodStart === null;
    // Flow metrics: annual periods only, so a quarter never stands in
    // for a year. Duration from the reported period bounds.
    if (fact.periodStart === null) return false;
    const days = (Date.parse(`${fact.periodEnd}T00:00:00Z`)
      - Date.parse(`${fact.periodStart}T00:00:00Z`)) / 86_400_000;
    return days >= 300 && days <= 400;
  });
  rows.sort((a, b) =>
    b.periodEnd.localeCompare(a.periodEnd)
    || exact.indexOf(a.concept) - exact.indexOf(b.concept)
    || b.filed.localeCompare(a.filed));
  const top = rows[0];
  if (!top) return null;
  return {
    value: top.value,
    periodEnd: top.periodEnd,
    periodStart: top.periodStart,
    filed: top.filed,
    form: top.form,
    concept: top.concept,
    accession: top.accession,
    sourceUrl: top.sourceUrl,
  };
}

const metricValueSchema = z.object({
  value: z.number(),
  periodEnd: z.string(),
  periodStart: z.string().nullable(),
  filed: z.string(),
  form: z.string().nullable(),
  concept: z.string(),
  accession: z.string(),
  sourceUrl: z.string().nullable(),
}).nullable();

async function gradeAt(
  ctx: Ctx,
  securityId: number | null,
  ticker: string,
  kind: "confirmed" | "provisional",
  cutoffMs: number,
) {
  const db = ctx.db<typeof schema>();
  const rows = securityId !== null
    ? await db.select().from(schema.gradeHistory)
        .where(eq(schema.gradeHistory.securityId, securityId))
    : await db.select().from(schema.gradeHistory)
        .where(eq(schema.gradeHistory.ticker, ticker));
  const covering = rows
    .filter((row) => row.gradeKind === kind
      && row.validFrom.getTime() <= cutoffMs
      && (row.validTo === null || row.validTo.getTime() > cutoffMs))
    .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime())[0];
  if (!covering) {
    return {
      kind, state: "no_info", grade: null, gradeLabelKo: null,
      criteriaVersion: null, validFrom: null, validTo: null,
      computedAt: null, marketCap: null, marketCapSource: null,
      dollarVolume: null, dollarVolumeKind: null, gradeAsOf: null,
      source: null,
    };
  }
  return {
    kind,
    state: "known",
    grade: covering.grade,
    gradeLabelKo: GRADE_LABEL_KO[covering.grade as Grade] ?? covering.grade,
    criteriaVersion: covering.criteriaVersion,
    validFrom: covering.validFrom.toISOString(),
    validTo: covering.validTo?.toISOString() ?? null,
    computedAt: covering.computedAt.toISOString(),
    marketCap: covering.marketCap,
    marketCapSource: covering.marketCapSource,
    dollarVolume: covering.dollarVolume,
    dollarVolumeKind: covering.dollarVolumeKind,
    gradeAsOf: covering.gradeAsOf,
    source: covering.source,
  };
}

export function createPointInTimeActions() {
  return {
    getPointInTime: defineAction({
      description:
        "Point-in-time (as-of) read for one ticker (P2-2d + stage 4): financial facts filed on/before the basis date only (later restatements excluded and counted, missing filed dates excluded and counted), latest consensus revision known at the cutoff, grade/universe intervals valid then, market-cap observation and shares interval with derivation method, S&P 500 membership and GICS/Nasdaq classification intervals (no_info before recording started, never current values), and the unadjusted canonical close with the adjusted close labeled retrospective. Read-only; default screens keep latest values.",
      request: z.object({
        ticker: z.string().trim().min(1).max(12),
        asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
      response: z.object({
        ticker: z.string(),
        asOfDate: z.string(),
        cutoffIso: z.string(),
        security: z.object({
          found: z.boolean(),
          securityId: z.number().nullable(),
          issuerName: z.string().nullable(),
          securityType: z.string().nullable(),
          cik: z.string().nullable(),
          currentStatus: z.string().nullable(),
          tickerIntervalAtAsOf: z.object({
            ticker: z.string(),
            exchange: z.string().nullable(),
            validFrom: z.string(),
            validTo: z.string().nullable(),
          }).nullable(),
          identityNoteKo: z.string(),
        }),
        grades: z.array(z.object({
          kind: z.string(),
          state: z.string(),
          grade: z.string().nullable(),
          gradeLabelKo: z.string().nullable(),
          criteriaVersion: z.string().nullable(),
          validFrom: z.string().nullable(),
          validTo: z.string().nullable(),
          computedAt: z.string().nullable(),
          marketCap: z.number().nullable(),
          marketCapSource: z.string().nullable(),
          dollarVolume: z.number().nullable(),
          dollarVolumeKind: z.string().nullable(),
          gradeAsOf: z.string().nullable(),
          source: z.string().nullable(),
        })),
        universe: z.object({
          state: z.string(),
          event: z.string().nullable(),
          eventAt: z.string().nullable(),
          listedState: z.boolean().nullable(),
          detail: z.string().nullable(),
        }),
        capitalization: z.object({
          state: z.string(),
          marketCap: z.number().nullable(),
          marketCapSource: z.string().nullable(),
          observationDate: z.string().nullable(),
          sharesOutstanding: z.number().nullable(),
          sharesConcept: z.string().nullable(),
          sharesPeriodEnd: z.string().nullable(),
          sharesFiled: z.string().nullable(),
          sharesValidFrom: z.string().nullable(),
          derivedCap: z.number().nullable(),
          noteKo: z.string(),
        }),
        indexMembership: z.object({
          state: z.string(),
          member: z.boolean().nullable(),
          since: z.string().nullable(),
          source: z.string().nullable(),
          detail: z.string().nullable(),
        }),
        classification: z.object({
          gics: z.object({
            state: z.string(), sector: z.string().nullable(),
            industry: z.string().nullable(), validFrom: z.string().nullable(),
          }),
          nasdaq: z.object({
            state: z.string(), sector: z.string().nullable(),
            industry: z.string().nullable(), validFrom: z.string().nullable(),
          }),
        }),
        price: z.object({
          date: z.string().nullable(),
          close: z.number().nullable(),
          source: z.string().nullable(),
          adjustedClose: z.number().nullable(),
          adjustedSource: z.string().nullable(),
          noteKo: z.string(),
        }),
        financials: z.object({
          factsTotal: z.number(),
          factsKnown: z.number(),
          factsAfterAsOf: z.number(),
          factsExcludedNoFiledDate: z.number(),
          filingsKnown: z.number(),
          earliestFiledKnown: z.string().nullable(),
          latestFiledKnown: z.string().nullable(),
          restatedAfterAsOf: z.number(),
          metrics: z.array(z.object({
            id: z.string(),
            labelKo: z.string(),
            unit: z.string(),
            kind: z.string(),
            known: metricValueSchema,
            latestNow: metricValueSchema,
            changedAfterAsOf: z.boolean(),
          })),
        }),
        consensus: z.object({
          snapshotsTotal: z.number(),
          snapshotsKnown: z.number(),
          snapshotsAfterAsOf: z.number(),
          linkedSecurityId: z.number().nullable(),
          unlinkedSnapshots: z.number(),
          items: z.array(z.object({
            period: z.string(),
            reportDate: z.string().nullable(),
            source: z.string(),
            epsEstimate: z.number().nullable(),
            revenueEstimate: z.number().nullable(),
            epsActual: z.number().nullable(),
            revenueActual: z.number().nullable(),
            asOf: z.string(),
            revisionsKnown: z.number(),
            revisedAfterAsOf: z.boolean(),
            latestNowAsOf: z.string(),
          })),
        }),
        notesKo: z.array(z.string()),
      }),
      async handler(ctx, args) {
        const ticker = args.ticker.toUpperCase();
        const asOfDate = args.asOfDate;
        const parsed = new Date(`${asOfDate}T00:00:00Z`);
        if (Number.isNaN(parsed.getTime())
          || parsed.toISOString().slice(0, 10) !== asOfDate) {
          throw new Error("기준일 형식이 올바르지 않습니다 (YYYY-MM-DD).");
        }
        const todayUtc = new Date().toISOString().slice(0, 10);
        if (asOfDate > todayUtc) {
          throw new Error("기준일은 오늘 이후일 수 없습니다. 시점 조회는 과거에 알 수 있었던 값만 반환합니다.");
        }
        // Knowledge-time cutoff: the whole basis date counts as known
        // (filings carry a date only, so filed <= asOfDate; timestamped
        // records use end-of-day UTC).
        const cutoffMs = Date.parse(`${asOfDate}T23:59:59.999Z`);
        const db = ctx.db<typeof schema>();

        // ---- security identity (P2-2b intervals) ----
        const tickerRows = await db.select().from(schema.securityTickers)
          .where(eq(schema.securityTickers.ticker, ticker))
          .orderBy(desc(schema.securityTickers.validFrom));
        const intervalAtAsOf = tickerRows.find((row) =>
          row.validFrom.getTime() <= cutoffMs
          && (row.validTo === null || row.validTo.getTime() > cutoffMs)) ?? null;
        const identityRow = intervalAtAsOf ?? tickerRows[0] ?? null;
        const securityRow = identityRow
          ? (await db.select().from(schema.securities)
              .where(eq(schema.securities.securityId, identityRow.securityId)))[0] ?? null
          : null;
        const member = (await db.select({
          name: schema.universeMembers.name,
          securityId: schema.universeMembers.securityId,
        }).from(schema.universeMembers)
          .where(eq(schema.universeMembers.symbol, ticker)))[0] ?? null;
        const securityId = securityRow?.securityId ?? member?.securityId ?? null;

        // ---- grades + universe state at cutoff (P2-2c) ----
        const grades = [
          await gradeAt(ctx, securityId, ticker, "confirmed", cutoffMs),
          await gradeAt(ctx, securityId, ticker, "provisional", cutoffMs),
        ];
        const universeRows = securityId !== null
          ? await db.select().from(schema.universeHistory)
              .where(eq(schema.universeHistory.securityId, securityId))
          : await db.select().from(schema.universeHistory)
              .where(eq(schema.universeHistory.ticker, ticker));
        const composition = universeRows
          .filter((row) => ["baseline", "added", "removed"].includes(row.event)
            && row.eventAt.getTime() <= cutoffMs)
          .sort((a, b) => b.eventAt.getTime() - a.eventAt.getTime()
            || b.id - a.id)[0] ?? null;

        // ---- attribute history at cutoff (stage 4) ----
        // Market cap: latest dated observation on/before the basis
        // date, with its derivation method. Shares: interval
        // covering the cutoff. Before recording started both are
        // no_info, never current values.
        const capRows = securityId !== null
          ? await db.select().from(schema.marketCapHistory)
              .where(eq(schema.marketCapHistory.securityId, securityId))
          : await db.select().from(schema.marketCapHistory)
              .where(eq(schema.marketCapHistory.ticker, ticker));
        const capObs = capRows
          .filter((row) => row.asOfDate <= asOfDate)
          .sort((a, b) => b.asOfDate.localeCompare(a.asOfDate)
            || b.id - a.id)[0] ?? null;
        const sharesRows = securityId !== null
          ? await db.select().from(schema.sharesHistory)
              .where(eq(schema.sharesHistory.securityId, securityId))
          : await db.select().from(schema.sharesHistory)
              .where(eq(schema.sharesHistory.ticker, ticker));
        const sharesInterval = sharesRows
          .filter((row) => row.validFrom.getTime() <= cutoffMs
            && (row.validTo === null || row.validTo.getTime() > cutoffMs))
          .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime())[0]
          ?? null;

        // Index membership: covering interval = member. No covering
        // interval is only "known non-member" when recording had
        // started and this security was already observed by then;
        // otherwise it is no_info.
        const indexRows = securityId !== null
          ? await db.select().from(schema.indexMembershipHistory)
              .where(eq(schema.indexMembershipHistory.securityId, securityId))
          : await db.select().from(schema.indexMembershipHistory)
              .where(eq(schema.indexMembershipHistory.ticker, ticker));
        const indexInterval = indexRows
          .filter((row) => row.validFrom.getTime() <= cutoffMs
            && (row.validTo === null || row.validTo.getTime() > cutoffMs))
          .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime())[0]
          ?? null;
        const indexRecordingStart = await db.all<{ t: number | null }>(
          sql.raw(`SELECT MIN(valid_from) t FROM index_membership_history`));
        const indexStartMs = indexRecordingStart[0]?.t ?? null;
        const indexKnownNonMember = !indexInterval
          && indexStartMs !== null && indexStartMs <= cutoffMs
          && (securityRow === null
            || securityRow.firstSeenAt.getTime() <= cutoffMs);

        const classRows = securityId !== null
          ? await db.select().from(schema.classificationHistory)
              .where(eq(schema.classificationHistory.securityId, securityId))
          : await db.select().from(schema.classificationHistory)
              .where(eq(schema.classificationHistory.ticker, ticker));
        const classAt = (taxonomy: string) => {
          const row = classRows
            .filter((entry) => entry.taxonomy === taxonomy
              && entry.validFrom.getTime() <= cutoffMs
              && (entry.validTo === null || entry.validTo.getTime() > cutoffMs))
            .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime())[0];
          return row ? {
            state: "known",
            sector: row.sector,
            industry: row.industry,
            validFrom: row.validFrom.toISOString(),
          } : {
            state: "no_info", sector: null, industry: null, validFrom: null,
          };
        };

        // ---- price at cutoff (§5.4: unadjusted canonical is the
        // point-in-time basis; adjusted is retrospective) ----
        const priceRows = await db.all<{
          date: string; close: number; source: string;
        }>(sql`
          SELECT date, close, source FROM price_history_canonical
          WHERE symbol = ${ticker} AND date <= ${asOfDate}
          ORDER BY date DESC LIMIT 1`);
        const priceRow = priceRows[0] ?? null;
        const adjustedRows = priceRow
          ? await db.select({
              adjClose: schema.adjustedPrices.adjClose,
              source: schema.adjustedPrices.source,
            }).from(schema.adjustedPrices)
              .where(sql`${schema.adjustedPrices.symbol} = ${ticker}
                AND ${schema.adjustedPrices.date} = ${priceRow.date}`)
              .limit(1)
          : [];
        const adjustedRow = adjustedRows[0] ?? null;

        // ---- financials known at cutoff (§5.3) ----
        const facts = await loadFacts(ctx, { tickers: [ticker] });
        const validFiled = facts.filter((fact) => FILED_RE.test(fact.filed));
        const known = validFiled.filter((fact) => fact.filed <= asOfDate);
        const after = validFiled.filter((fact) => fact.filed > asOfDate);
        // Restatements after the cutoff: same fact identity whose
        // latest later-filed value differs from the latest known one.
        const latestByKey = (rows: FactRow[]) => {
          const map = new Map<string, FactRow>();
          for (const row of rows) {
            const key = [row.concept, row.unit, row.periodStartKey, row.periodEnd].join("|");
            const prev = map.get(key);
            if (!prev || row.filed > prev.filed) map.set(key, row);
          }
          return map;
        };
        const knownByKey = latestByKey(known);
        const afterByKey = latestByKey(after);
        let restatedAfterAsOf = 0;
        for (const [key, later] of afterByKey) {
          const before = knownByKey.get(key);
          if (before && before.value !== later.value) restatedAfterAsOf += 1;
        }
        const filedKnown = known.map((fact) => fact.filed).sort();
        const metrics = PIT_METRIC_IDS.flatMap((id) => {
          const def = FINANCIAL_METRICS.find((metric) => metric.id === id);
          if (!def) return [];
          const knownValue = pickMetricValue(known, def);
          const latestNow = pickMetricValue(validFiled, def);
          return [{
            id: def.id,
            labelKo: def.labelKo,
            unit: def.unit,
            kind: def.kind,
            known: knownValue,
            latestNow,
            changedAfterAsOf: JSON.stringify(knownValue) !== JSON.stringify(latestNow),
          }];
        });

        // ---- consensus known at cutoff (§5.2) ----
        const snapshots = await db.select().from(schema.consensusSnapshots)
          .where(eq(schema.consensusSnapshots.symbol, ticker))
          .orderBy(desc(schema.consensusSnapshots.asOf));
        const knownSnaps = snapshots.filter(
          (row) => row.asOf.getTime() <= cutoffMs);
        const groups = new Map<string, typeof snapshots>();
        for (const row of snapshots) {
          const key = `${row.period}|${row.source}`;
          groups.set(key, [...(groups.get(key) ?? []), row]);
        }
        const consensusItems = [...groups.values()].flatMap((rows) => {
          const knownRows = rows.filter((row) => row.asOf.getTime() <= cutoffMs);
          const latestKnown = knownRows[0];
          if (!latestKnown) return [];
          return [{
            period: latestKnown.period,
            reportDate: latestKnown.reportDate,
            source: latestKnown.source,
            epsEstimate: latestKnown.epsEstimate,
            revenueEstimate: latestKnown.revenueEstimate,
            epsActual: latestKnown.epsActual,
            revenueActual: latestKnown.revenueActual,
            asOf: latestKnown.asOf.toISOString(),
            revisionsKnown: knownRows.length,
            revisedAfterAsOf: rows.length > knownRows.length,
            latestNowAsOf: (rows[0]?.asOf ?? latestKnown.asOf).toISOString(),
          }];
        }).sort((a, b) => (b.reportDate ?? "").localeCompare(a.reportDate ?? ""))
          .slice(0, 20);
        const linkedIds = [...new Set(
          snapshots.map((row) => row.securityId).filter((id) => id !== null),
        )];

        return {
          ticker,
          asOfDate,
          cutoffIso: new Date(cutoffMs).toISOString(),
          security: {
            found: securityRow !== null || member !== null,
            securityId,
            issuerName: securityRow?.issuerName ?? member?.name ?? null,
            securityType: securityRow?.securityType ?? null,
            cik: securityRow?.cik ?? null,
            currentStatus: securityRow?.status ?? null,
            tickerIntervalAtAsOf: intervalAtAsOf ? {
              ticker: intervalAtAsOf.ticker,
              exchange: intervalAtAsOf.exchange,
              validFrom: intervalAtAsOf.validFrom.toISOString(),
              validTo: intervalAtAsOf.validTo?.toISOString() ?? null,
            } : null,
            identityNoteKo: intervalAtAsOf
              ? "기준일에 유효했던 티커 구간으로 보안 ID를 확정했습니다. 티커 구간의 시작은 이 저장소가 처음 관측한 시점이며 상장 시점이 아닙니다."
              : "기준일을 덮는 티커 구간이 없어 시점 정보 없음입니다. 보안 ID·발행사명은 현재 연결을 참고로만 표시하며, 재무·가격은 티커 문자열 기준으로 조회했습니다.",
          },
          grades,
          universe: composition ? {
            state: "known",
            event: composition.event,
            eventAt: composition.eventAt.toISOString(),
            listedState: composition.event !== "removed"
              && composition.newValue !== "unlisted",
            detail: composition.detail,
          } : {
            state: "no_info", event: null, eventAt: null,
            listedState: null, detail: null,
          },
          capitalization: {
            state: capObs || sharesInterval ? "known" : "no_info",
            marketCap: capObs?.marketCap ?? null,
            marketCapSource: capObs?.marketCapSource ?? null,
            observationDate: capObs?.asOfDate ?? null,
            sharesOutstanding: sharesInterval?.sharesOutstanding ?? null,
            sharesConcept: sharesInterval?.sharesConcept ?? null,
            sharesPeriodEnd: sharesInterval?.periodEnd ?? null,
            sharesFiled: sharesInterval?.filed ?? null,
            sharesValidFrom: sharesInterval?.validFrom.toISOString() ?? null,
            derivedCap: sharesInterval && priceRow
              ? sharesInterval.sharesOutstanding * priceRow.close
              : null,
            noteKo: "시가총액은 기준일 이전 가장 최근 관측값이며 산출 방식(Nasdaq 벤더 값 대 발행주식수×가격 파생)을 함께 표시합니다. 파생 시가총액은 주식수 구간 × 기준일 비조정 종가로, 복수 주식종류 등에서 벤더 값과 다를 수 있습니다. 기록 시작 이전은 시점 정보 없음입니다.",
          },
          indexMembership: indexInterval ? {
            state: "known",
            member: true,
            since: indexInterval.validFrom.toISOString(),
            source: indexInterval.source,
            detail: indexInterval.detail,
          } : indexKnownNonMember ? {
            state: "known",
            member: false,
            since: null,
            source: null,
            detail: "기록 구간 안에서 S&P 500 구성원이 아니었습니다.",
          } : {
            state: "no_info", member: null, since: null,
            source: null, detail: null,
          },
          classification: {
            gics: classAt("gics"),
            nasdaq: classAt("nasdaq"),
          },
          price: {
            date: priceRow?.date ?? null,
            close: priceRow?.close ?? null,
            source: priceRow?.source ?? null,
            adjustedClose: adjustedRow?.adjClose ?? null,
            adjustedSource: adjustedRow?.source ?? null,
            noteKo: "비조정 종가(출처 우선순위 정본)가 시점 분석의 기본입니다. 조정종가는 현재 시점 기준으로 소급 조정된 값이라 조정 사건 이후 정보가 과거 가격에 반영돼 있습니다.",
          },
          financials: {
            factsTotal: facts.length,
            factsKnown: known.length,
            factsAfterAsOf: after.length,
            factsExcludedNoFiledDate: facts.length - validFiled.length,
            filingsKnown: new Set(known.map((fact) => fact.accession)).size,
            earliestFiledKnown: filedKnown[0] ?? null,
            latestFiledKnown: filedKnown[filedKnown.length - 1] ?? null,
            restatedAfterAsOf,
            metrics,
          },
          consensus: {
            snapshotsTotal: snapshots.length,
            snapshotsKnown: knownSnaps.length,
            snapshotsAfterAsOf: snapshots.length - knownSnaps.length,
            linkedSecurityId: linkedIds.length === 1 ? (linkedIds[0] ?? null) : null,
            unlinkedSnapshots: snapshots.filter(
              (row) => row.securityId === null).length,
            items: consensusItems,
          },
          notesKo: [
            "기준일 당일 공시·스냅샷까지 포함합니다(공시일은 날짜 단위, 스냅샷·등급 구간은 기준일 종료 시각 UTC 기준). 기준일 이후 기록된 값은 반환하지 않고 제외 건수로만 셉니다.",
            "재무 지표는 기준일에 공개돼 있던 최신 연간(흐름)·잔액(시점) 값이며, 오른쪽 최신본과 다르면 기준일 이후 새 공시·정정이 있었다는 뜻입니다. 공시일이 없는 사실은 임의 날짜로 채우지 않고 제외합니다.",
            "등급·유니버스 구성은 기록 시작(P2-2c) 이후 구간만 알 수 있습니다. 그 이전 기준일은 시점 정보 없음으로 표시하고 현재 값으로 대체하지 않습니다.",
            "시가총액·발행주식수·S&P 500 구성·섹터/산업 분류는 4단계 기록 시작 이후만 알 수 있습니다. 기준선 구간의 시작은 기록 시작 시점이지 편입·변경 시점이 아니며, 지수 구성은 S&P 500만 보유합니다.",
            "컨센서스 이력은 개정 스냅샷 보존(P0-4) 이후만 존재합니다. 기준일 이전 스냅샷이 없으면 그 시점 컨센서스는 알 수 없습니다.",
          ],
        };
      },
    }),
  };
}
