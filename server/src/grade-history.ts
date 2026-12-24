// P2-2c grade / universe history recording (2026-12-24 design §5.1,
// §5.5). Recording starts now and is never backfilled: the first run
// writes the then-current confirmed/provisional grades and universe
// composition as a baseline, and every earlier interval stays
// "시점 정보 없음" (no point-in-time information) instead of being
// filled with current values (design §3-3).
//
// Recording is diff-based: current universe_members state is compared
// with the open grade_history intervals and the latest composition
// event per security. That catches every recalculation path (list
// refresh provisional grades, recomputeGrades confirmed grades, the
// shares-outstanding fallback) without each path reporting old values,
// and re-running with no change writes nothing. A new grade row is
// added only when the grade actually changed; the previous interval is
// closed at the same instant. valid_from/computed_at are the knowledge
// time (when this store computed/recorded the grade), never backdated
// to the bar date behind it — grade_as_of keeps that separately.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import { CLASSIFICATION_VERSION, GRADE_LABEL_KO, isEquityType, type Grade } from "./grades";
import { invalidate } from "./invalidate";

export type HistorySource = "baseline" | "list_refresh" | "recompute" | "manual";

export interface HistoryRecordSummary {
  recordedAt: string;
  membersScanned: number;
  skippedNoSecurityId: number;
  baselineGradeRows: number;
  gradeChanges: number;
  gradeIntervalsClosed: number;
  baselineUniverseEvents: number;
  addedEvents: number;
  removedEvents: number;
  tickerChangeEvents: number;
  gradeHistoryRows: number;
  universeHistoryRows: number;
  currentConfirmed: number;
  currentProvisional: number;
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

const gradeLabel = (grade: string | null): string =>
  grade === null ? "판정 없음" : GRADE_LABEL_KO[grade as Grade] ?? grade;

/**
 * Record grade intervals and universe composition events by diffing
 * current member state against what is already recorded. `symbols`
 * scopes the scan (recomputeGrades chunks); composition events are
 * only diffed on a full scan, since a scoped scan cannot tell a
 * disappearance from an unscanned member.
 */
export async function recordGradeUniverseHistory(
  ctx: Ctx,
  options: { symbols?: string[]; source: Exclude<HistorySource, "baseline"> },
): Promise<HistoryRecordSummary> {
  const db = ctx.db<typeof schema>();
  const now = new Date();
  const memberCols = {
    symbol: schema.universeMembers.symbol,
    listed: schema.universeMembers.listed,
    securityType: schema.universeMembers.securityType,
    securityId: schema.universeMembers.securityId,
    grade: schema.universeMembers.grade,
    provisionalGrade: schema.universeMembers.provisionalGrade,
    marketCap: schema.universeMembers.marketCap,
    marketCapSource: schema.universeMembers.marketCapSource,
    dollarVolume60: schema.universeMembers.dollarVolume60,
    gradeAsOf: schema.universeMembers.gradeAsOf,
    lastSale: schema.universeMembers.lastSale,
    dayVolume: schema.universeMembers.dayVolume,
  };
  const members = options.symbols
    ? await db.select(memberCols).from(schema.universeMembers)
        .where(inArray(schema.universeMembers.symbol, options.symbols))
    : await db.select(memberCols).from(schema.universeMembers);
  const stamped = members.filter(
    (m): m is typeof m & { securityId: number } => m.securityId !== null,
  );
  const skippedNoSecurityId = members.length - stamped.length;
  const securityIds = stamped.map((m) => m.securityId);

  // Open grade intervals + whether any history exists per security/kind
  // (distinguishes a baseline row from a grade returning after a gap).
  const openByKey = new Map<string, { id: number; grade: string }>();
  const seenKinds = new Set<string>();
  for (const chunk of chunks(securityIds, 900)) {
    const rows = await db.select({
      id: schema.gradeHistory.id,
      securityId: schema.gradeHistory.securityId,
      grade: schema.gradeHistory.grade,
      gradeKind: schema.gradeHistory.gradeKind,
      validTo: schema.gradeHistory.validTo,
    }).from(schema.gradeHistory)
      .where(inArray(schema.gradeHistory.securityId, chunk));
    for (const row of rows) {
      const key = `${row.securityId}:${row.gradeKind}`;
      seenKinds.add(key);
      if (row.validTo === null) openByKey.set(key, { id: row.id, grade: row.grade });
    }
  }

  // Latest composition event per security (full scan only).
  const latestComposition = new Map<number, { event: string; ticker: string }>();
  if (!options.symbols) {
    const rows = await db.all<{ security_id: number; event: string; ticker: string }>(
      sql.raw(
        `SELECT security_id, event, ticker FROM universe_history
         WHERE event IN ('baseline', 'added', 'removed')
           AND id IN (SELECT MAX(id) FROM universe_history
                      WHERE event IN ('baseline', 'added', 'removed')
                      GROUP BY security_id)`,
      ),
    );
    for (const row of rows) {
      latestComposition.set(row.security_id, { event: row.event, ticker: row.ticker });
    }
  }

  const closes: BatchItem<"sqlite">[] = [];
  const gradeInserts: (typeof schema.gradeHistory.$inferInsert)[] = [];
  const eventInserts: (typeof schema.universeHistory.$inferInsert)[] = [];
  let baselineGradeRows = 0;
  let gradeChanges = 0;
  let baselineUniverseEvents = 0;
  let addedEvents = 0;
  let removedEvents = 0;
  let tickerChangeEvents = 0;

  for (const member of stamped) {
    // ---- grade intervals (common equity + ADR only, as graded) ----
    if (isEquityType(member.securityType)) {
      const dayDollarVolume = member.lastSale !== null && member.dayVolume !== null
        && member.lastSale > 0 && member.dayVolume > 0
        ? member.lastSale * member.dayVolume
        : null;
      const kinds = [
        {
          kind: "confirmed" as const, grade: member.grade,
          dollarVolume: member.dollarVolume60,
          dollarVolumeKind: member.dollarVolume60 !== null ? "median60" : null,
          gradeAsOf: member.gradeAsOf,
        },
        {
          kind: "provisional" as const, grade: member.provisionalGrade,
          dollarVolume: dayDollarVolume,
          dollarVolumeKind: dayDollarVolume !== null ? "day" : null,
          gradeAsOf: null,
        },
      ];
      for (const entry of kinds) {
        const key = `${member.securityId}:${entry.kind}`;
        const open = openByKey.get(key);
        if (entry.grade === null) {
          // Grade became uncomputable: close the interval, record the
          // loss as an event, never keep presenting the stale grade.
          if (open) {
            closes.push(
              db.update(schema.gradeHistory).set({ validTo: now })
                .where(eq(schema.gradeHistory.id, open.id)),
            );
            gradeChanges += 1;
            eventInserts.push({
              securityId: member.securityId, ticker: member.symbol,
              event: "grade_change", eventAt: now,
              prevValue: open.grade, newValue: null,
              detail: `${entry.kind === "confirmed" ? "확정" : "임시"} 등급 판정 불가로 구간 종료 (이전 ${gradeLabel(open.grade)})`,
            });
          }
          continue;
        }
        if (open && open.grade === entry.grade) continue;
        const isBaseline = !seenKinds.has(key);
        if (open) {
          closes.push(
            db.update(schema.gradeHistory).set({ validTo: now })
              .where(eq(schema.gradeHistory.id, open.id)),
          );
        }
        gradeInserts.push({
          securityId: member.securityId,
          ticker: member.symbol,
          grade: entry.grade,
          gradeKind: entry.kind,
          criteriaVersion: CLASSIFICATION_VERSION,
          marketCap: member.marketCap,
          marketCapSource: member.marketCapSource,
          dollarVolume: entry.dollarVolume,
          dollarVolumeKind: entry.dollarVolumeKind,
          gradeAsOf: entry.gradeAsOf,
          computedAt: now,
          validFrom: now,
          validTo: null,
          source: isBaseline ? "baseline" : options.source,
        });
        if (isBaseline) {
          baselineGradeRows += 1;
        } else {
          gradeChanges += 1;
          eventInserts.push({
            securityId: member.securityId, ticker: member.symbol,
            event: "grade_change", eventAt: now,
            prevValue: open?.grade ?? null, newValue: entry.grade,
            detail: `${entry.kind === "confirmed" ? "확정" : "임시"} 등급 ${gradeLabel(open?.grade ?? null)} → ${gradeLabel(entry.grade)}`,
          });
        }
      }
    }

    // ---- universe composition events (full scan only) ----
    if (!options.symbols) {
      const recorded = latestComposition.get(member.securityId);
      if (!recorded && latestComposition.size === 0) {
        // Very first recording: composition baseline, explicitly not
        // an entry date. Later first appearances are 'added' events.
        baselineUniverseEvents += 1;
        eventInserts.push({
          securityId: member.securityId, ticker: member.symbol,
          event: "baseline", eventAt: now,
          prevValue: null, newValue: member.listed ? "listed" : "unlisted",
          detail: member.listed
            ? "기록 시작 시점 상장 구성 (편입 시점 아님, 이전 구간은 시점 정보 없음)"
            : "기록 시작 시점에 목록에서 사라진 상태 (제외 시점 아님, 이전 구간은 시점 정보 없음)",
        });
      } else if (!recorded) {
        addedEvents += 1;
        eventInserts.push({
          securityId: member.securityId, ticker: member.symbol,
          event: "added", eventAt: now,
          prevValue: null, newValue: member.listed ? "listed" : "unlisted",
          detail: member.listed ? "신규 편입 (목록에 처음 등장)" : "신규 등장 (목록 외 구성종목)",
        });
      } else if (recorded.ticker !== member.symbol) {
        tickerChangeEvents += 1;
        eventInserts.push({
          securityId: member.securityId, ticker: member.symbol,
          event: "ticker_change", eventAt: now,
          prevValue: recorded.ticker, newValue: member.symbol,
          detail: `같은 보안 ID의 티커 ${recorded.ticker} → ${member.symbol}`,
        });
      }
    }
  }

  // Composition added/removed needs the recorded listed state, which
  // for baseline rows lives in new_value. Resolve it in one pass.
  if (!options.symbols) {
    const recordedState = new Map<number, boolean>();
    const rows = await db.all<{ security_id: number; event: string; new_value: string | null }>(
      sql.raw(
        `SELECT security_id, event, new_value FROM universe_history
         WHERE event IN ('baseline', 'added', 'removed')
           AND id IN (SELECT MAX(id) FROM universe_history
                      WHERE event IN ('baseline', 'added', 'removed')
                      GROUP BY security_id)`,
      ),
    );
    for (const row of rows) {
      recordedState.set(
        row.security_id,
        row.event !== "removed" && row.new_value !== "unlisted",
      );
    }
    for (const member of stamped) {
      const was = recordedState.get(member.securityId);
      if (was === undefined || was === member.listed) continue;
      if (member.listed) {
        addedEvents += 1;
        eventInserts.push({
          securityId: member.securityId, ticker: member.symbol,
          event: "added", eventAt: now,
          prevValue: "unlisted", newValue: "listed",
          detail: "목록에 다시 등장 (재편입)",
        });
      } else {
        removedEvents += 1;
        eventInserts.push({
          securityId: member.securityId, ticker: member.symbol,
          event: "removed", eventAt: now,
          prevValue: "listed", newValue: "unlisted",
          detail: "목록에서 사라짐 (상장폐지로 단정하지 않음)",
        });
      }
    }
  }

  // Closes first so the partial unique index on open intervals holds,
  // then new intervals, then events.
  await runBatch(ctx, closes);
  for (const chunk of chunks(gradeInserts, 200)) {
    await db.insert(schema.gradeHistory).values(chunk);
  }
  for (const chunk of chunks(eventInserts, 200)) {
    await db.insert(schema.universeHistory).values(chunk);
  }

  return {
    recordedAt: now.toISOString(),
    membersScanned: members.length,
    skippedNoSecurityId,
    baselineGradeRows,
    gradeChanges,
    gradeIntervalsClosed: closes.length,
    baselineUniverseEvents,
    addedEvents,
    removedEvents,
    tickerChangeEvents,
    gradeHistoryRows: await count(ctx, `SELECT COUNT(*) n FROM grade_history`),
    universeHistoryRows: await count(ctx, `SELECT COUNT(*) n FROM universe_history`),
    currentConfirmed: await count(ctx,
      `SELECT COUNT(*) n FROM grade_history WHERE grade_kind = 'confirmed' AND valid_to IS NULL`),
    currentProvisional: await count(ctx,
      `SELECT COUNT(*) n FROM grade_history WHERE grade_kind = 'provisional' AND valid_to IS NULL`),
  };
}

const recordSummarySchema = z.object({
  recordedAt: z.string(),
  membersScanned: z.number(),
  skippedNoSecurityId: z.number(),
  baselineGradeRows: z.number(),
  gradeChanges: z.number(),
  gradeIntervalsClosed: z.number(),
  baselineUniverseEvents: z.number(),
  addedEvents: z.number(),
  removedEvents: z.number(),
  tickerChangeEvents: z.number(),
  gradeHistoryRows: z.number(),
  universeHistoryRows: z.number(),
  currentConfirmed: z.number(),
  currentProvisional: z.number(),
});

export function createGradeHistoryActions() {
  return {
    getGradeUniverseHistory: defineAction({
      description:
        "Grade and universe-composition history status (P2-2c): recording start, open confirmed/provisional grade intervals by grade, event counts, and recent grade/composition changes. Intervals before recording started are absent by design (no point-in-time information), never backfilled.",
      request: z.object({}),
      response: z.object({
        recordingStartedAt: z.string().nullable(),
        criteriaVersion: z.string(),
        gradeHistoryRows: z.number(),
        universeHistoryRows: z.number(),
        currentByKindGrade: z.array(z.object({
          gradeKind: z.string(), grade: z.string(), gradeLabelKo: z.string(), count: z.number(),
        })),
        eventsByType: z.array(z.object({ event: z.string(), count: z.number() })),
        gradeChangesTotal: z.number(),
        recentGradeChanges: z.array(z.object({
          ticker: z.string(), eventAt: z.string(),
          prevValue: z.string().nullable(), newValue: z.string().nullable(),
          detail: z.string().nullable(),
        })),
        recentCompositionEvents: z.array(z.object({
          ticker: z.string(), event: z.string(), eventAt: z.string(),
          detail: z.string().nullable(),
        })),
        notesKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const started = await db.all<{ t: number | null }>(sql.raw(
          `SELECT MIN(computed_at) t FROM grade_history`,
        ));
        const startedMs = started[0]?.t ?? null;
        const byKindGrade = await db.all<{ grade_kind: string; grade: string; n: number }>(
          sql.raw(
            `SELECT grade_kind, grade, COUNT(*) n FROM grade_history
             WHERE valid_to IS NULL GROUP BY grade_kind, grade
             ORDER BY grade_kind, grade`,
          ),
        );
        const byEvent = await db.all<{ event: string; n: number }>(sql.raw(
          `SELECT event, COUNT(*) n FROM universe_history GROUP BY event ORDER BY event`,
        ));
        const recentGrade = await db.all<{
          ticker: string; event_at: number; prev_value: string | null;
          new_value: string | null; detail: string | null;
        }>(sql.raw(
          `SELECT ticker, event_at, prev_value, new_value, detail
           FROM universe_history WHERE event = 'grade_change'
           ORDER BY id DESC LIMIT 20`,
        ));
        const recentComposition = await db.all<{
          ticker: string; event: string; event_at: number; detail: string | null;
        }>(sql.raw(
          `SELECT ticker, event, event_at, detail FROM universe_history
           WHERE event IN ('added', 'removed', 'ticker_change')
           ORDER BY id DESC LIMIT 10`,
        ));
        return {
          recordingStartedAt: startedMs === null
            ? null
            : new Date(startedMs).toISOString(),
          criteriaVersion: CLASSIFICATION_VERSION,
          gradeHistoryRows: await count(ctx, `SELECT COUNT(*) n FROM grade_history`),
          universeHistoryRows: await count(ctx, `SELECT COUNT(*) n FROM universe_history`),
          currentByKindGrade: byKindGrade.map((row) => ({
            gradeKind: row.grade_kind,
            grade: row.grade,
            gradeLabelKo: gradeLabel(row.grade),
            count: Number(row.n),
          })),
          eventsByType: byEvent.map((row) => ({
            event: row.event, count: Number(row.n),
          })),
          gradeChangesTotal: await count(ctx,
            `SELECT COUNT(*) n FROM universe_history WHERE event = 'grade_change'`),
          recentGradeChanges: recentGrade.map((row) => ({
            ticker: row.ticker,
            eventAt: new Date(row.event_at).toISOString(),
            prevValue: row.prev_value,
            newValue: row.new_value,
            detail: row.detail,
          })),
          recentCompositionEvents: recentComposition.map((row) => ({
            ticker: row.ticker,
            event: row.event,
            eventAt: new Date(row.event_at).toISOString(),
            detail: row.detail,
          })),
          notesKo: [
            "기록 시작 이전 구간은 시점 정보 없음입니다. 과거 등급·구성을 현재 값으로 소급해 채우지 않습니다.",
            "확정 등급(60일 거래대금 중앙값)과 임시 등급(당일 거래대금)은 별도 구간으로 쌓이며, 값이 바뀐 종목만 새 행이 생깁니다. 임시 등급은 당일 거래량에 따라 자주 바뀔 수 있어 변경 건수가 확정보다 많을 수 있습니다.",
            "목록에서 사라진 종목은 제외 사건으로만 기록하고 상장폐지로 단정하지 않습니다. 티커 변경은 같은 보안 ID에 새 티커가 연결될 때만 사건으로 잡히며, 현재 동기화는 티커 변경 후보를 자동 병합하지 않으므로 그 경우 제외+신규 편입으로 남습니다.",
            "등급 구간에는 판정 입력(시가총액·출처, 거래대금·종류, 분류 기준 버전)이 함께 저장돼 과거 등급을 당시 기준으로 재현할 수 있습니다.",
          ],
        };
      },
    }),

    recordGradeUniverseHistory: defineAction({
      description:
        "Records grade intervals and universe composition events by diffing current member state against recorded history (P2-2c). First run writes the baseline; unchanged grades write nothing. Idempotent.",
      request: z.object({}),
      response: recordSummarySchema,
      async handler(ctx) {
        const summary = await recordGradeUniverseHistory(ctx, { source: "manual" });
        invalidate(ctx, "operations", "universe");
        return summary;
      },
    }),
  };
}
