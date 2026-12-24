// Operations verification bundle (2026-12-24 final-check follow-up).
//
// The P0-P2 structure work was verified mostly in the sandbox; the
// final check separated "structure complete" from "operations
// verified" and left five operational items: Nasdaq timeout banner,
// observability tables at 0 rows, narrow 13F/consensus coverage,
// weekly job with no success record + freedata gate mirror, and
// unclear audit pass criteria. This module is the repeatable
// verification for those items: every check reads the real stored
// rows, states its pass/warn/fail criteria next to the evidence,
// and appends one ops_verification_runs row per run so the record
// lives in the actual store, not in a completion report.
//
// widen=true additionally does the coverage work before checking:
// accumulate more SEC FTD evidence files and re-confirm 13F CUSIP
// links, sync consensus snapshots from the stored earnings
// calendar, and delete the legacy freedata gate settings mirror
// (gate state lives in operation_job_state only). Each step is
// isolated; a failure is reported in widenNotes and never deletes
// stored rows.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { desc, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { invalidate } from "./invalidate";
import { loadPriceSourceComparison } from "./completeness";
import { idempotencyKeySchema, withIdempotency } from "./idempotency";
import {
  collectCusipEvidence, confirmCusipLinks, loadCusipLinkStats,
} from "./cusip-links";
import { createRoadmapActions } from "./roadmap";
import { collectYahooRecentUniverse } from "./universe";
import { JOB_SLA, canonicalLastSuccess, evaluateSla } from "./job-sla";
import { marketState } from "./market-calendar";
import { loadEmptyLoopStatus } from "./empty-loops";

// "insufficient" (표본 부족) is a per-check verdict: the sample is
// too small to judge, so it must not read as pass. Overall status
// stays pass/warn/fail, with insufficient counting at warn level.
export type VerificationStatus = "pass" | "warn" | "fail" | "insufficient";
export type OverallStatus = "pass" | "warn" | "fail";

export interface VerificationCheck {
  key: string;
  labelKo: string;
  status: VerificationStatus;
  evidenceKo: string;
  criteriaKo: string;
}

// Audit/verdict criteria, stated once and shown on the operations
// screen so a passed audit with advisory findings is never again
// ambiguous about what "passed" meant.
export const AUDIT_CRITERIA_KO = [
  "결정적 검사(콘솔 오류·깨진 이미지·모바일 가로 오버플로·텍스트 문제·탐색 실패) 실패는 제출을 차단합니다. 이 검사가 깨끗할 때만 빌드가 통과합니다.",
  "품질 프로브의 권고 결함은 건수만으로 통과·실패를 정하지 않습니다. 각 결함은 수정하거나, 수용 사유를 검증 기록에 남긴 뒤에만 통과로 취급합니다.",
  "운영 검증 판정: fail이 1개 이상이면 전체 fail, warn·표본 부족만 있으면 warn, 전부 pass면 pass입니다. warn은 저장 데이터가 신선하지만 대체 출처 보완·미실시 훈련처럼 후속이 남은 상태입니다.",
  "표본 부족: 텔레메트리처럼 표본 하한(클라이언트 표본 20건·액션 5종 이상)에 못 미치면 pass로 치지 않고 표본 부족으로 판정합니다. 서버 자기 표본은 하한에 세지 않습니다.",
  "복원 훈련을 기록하면 재검증이 자동 실행돼 낡은 판정이 남지 않습니다. 훈련 기록이 마지막 검증보다 새로우면 화면에 낡은 판정으로 표시합니다.",
  "샌드박스(복사본) 측정값은 실제 저장소 검증으로 치지 않습니다. 운영 검증 기록은 실제 저장소에 실행된 것만 인정합니다.",
];

const checkSchema = z.object({
  key: z.string(),
  labelKo: z.string(),
  status: z.enum(["pass", "warn", "fail", "insufficient"]),
  evidenceKo: z.string(),
  criteriaKo: z.string(),
});

const runSchema = z.object({
  id: z.number(),
  trigger: z.string(),
  status: z.enum(["pass", "warn", "fail"]),
  summary: z.string(),
  widened: z.boolean(),
  ranAt: z.string(),
  checks: z.array(checkSchema),
});

function parseChecks(json: string): VerificationCheck[] {
  try {
    const parsed: unknown = JSON.parse(json);
    const result = z.array(checkSchema).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

async function scalar(ctx: Ctx, query: string): Promise<number> {
  const rows = await ctx.db<typeof schema>()
    .all<{ n: number | null }>(sql.raw(query));
  return Number(rows[0]?.n ?? 0);
}

async function computeChecks(ctx: Ctx): Promise<VerificationCheck[]> {
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  const checks: VerificationCheck[] = [];

  // 1) Nasdaq provider: a recent timeout with a fresh stored success
  // (Yahoo gap-fill counts, endpoint names it) is degraded, not an
  // outage. The banner follows the same 48h freshness budget.
  const nasdaqRows = await db.select().from(schema.providerStatus)
    .where(eq(schema.providerStatus.provider, "nasdaq")).limit(1);
  const nasdaq = nasdaqRows[0];
  const nasdaqFail7d = await scalar(ctx,
    `SELECT count(*) AS n FROM provider_logs
     WHERE provider = 'nasdaq' AND ok = 0
       AND called_at >= ${now - 7 * 24 * 3600_000}`);
  const nasdaqSuccessAgeH = nasdaq?.lastSuccessAt
    ? (now - nasdaq.lastSuccessAt.getTime()) / 3600_000 : null;
  const nasdaqRecentError = Boolean(nasdaq?.lastError && nasdaq.lastAttemptAt
    && (!nasdaq.lastSuccessAt
      || nasdaq.lastAttemptAt.getTime() > nasdaq.lastSuccessAt.getTime()));
  checks.push({
    key: "nasdaq-provider",
    labelKo: "Nasdaq 일봉 제공처",
    status: nasdaqSuccessAgeH === null || nasdaqSuccessAgeH > 48
      ? "fail" : nasdaqRecentError ? "warn" : "pass",
    evidenceKo: `마지막 성공 ${nasdaqSuccessAgeH === null ? "없음" : `${nasdaqSuccessAgeH.toFixed(1)}시간 전`}`
      + ` · 최근 시도 ${nasdaq?.lastAttemptAt?.toISOString() ?? "없음"}`
      + ` · 최근 오류 ${nasdaq?.lastError ?? "없음"}`
      + ` · 7일 실패 ${nasdaqFail7d}회`,
    criteriaKo: "성공 48시간 이내 + 최근 오류 없음 = pass, 성공 48시간 이내이나 최근 오류 있음(대체 출처·저장본으로 신선도 유지) = warn, 성공 없음/48시간 초과 = fail",
  });

  // 2) Daily-bar freshness from the universe inventory.
  const barRows = await db.all<{ latest: string | null; backfilled: number }>(
    sql.raw(`SELECT max(price_last_date) AS latest,
      sum(CASE WHEN price_backfilled_at IS NOT NULL THEN 1 ELSE 0 END) AS backfilled
      FROM universe_members WHERE listed = 1
        AND security_type IN ('common', 'adr')`));
  const latestBar = barRows[0]?.latest ?? null;
  const barAgeDays = latestBar
    ? (now - new Date(`${latestBar}T00:00:00Z`).getTime()) / 86400_000 : null;
  checks.push({
    key: "daily-bars",
    labelKo: "일봉 최신성",
    status: barAgeDays === null || barAgeDays > 7
      ? "fail" : barAgeDays > 4 ? "warn" : "pass",
    evidenceKo: `최신 일봉 날짜 ${latestBar ?? "없음"}`
      + ` · 소급 완료 ${Number(barRows[0]?.backfilled ?? 0).toLocaleString("ko-KR")}종목`,
    criteriaKo: "최신 일봉 4일 이내(주말·휴장 포함) = pass, 7일 이내 = warn, 그보다 오래됨/없음 = fail",
  });

  // 3) Observability tables: 0 telemetry rows means the reporting
  // path has no actual-store sample yet (warn, not silent pass).
  const telemetryTotal = await scalar(ctx,
    "SELECT count(*) AS n FROM action_telemetry");
  const telemetryClient = await scalar(ctx,
    "SELECT count(*) AS n FROM action_telemetry WHERE source = 'client'");
  const telemetryServer = telemetryTotal - telemetryClient;
  const telemetryLast = await scalar(ctx,
    "SELECT max(recorded_at) AS n FROM action_telemetry");
  const telemetryClientActions = await scalar(ctx,
    "SELECT count(DISTINCT action) AS n FROM action_telemetry WHERE source = 'client'");
  const telemetryEnough = telemetryClient >= 20 && telemetryClientActions >= 5;
  checks.push({
    key: "telemetry",
    labelKo: "액션 지연 텔레메트리",
    status: telemetryEnough ? "pass" : "insufficient",
    evidenceKo: `표본 ${telemetryTotal.toLocaleString("ko-KR")}건`
      + ` (클라이언트 ${telemetryClient.toLocaleString("ko-KR")}건·액션 ${telemetryClientActions}종 · 서버 ${telemetryServer.toLocaleString("ko-KR")}건)`
      + ` · 최근 ${telemetryLast ? new Date(telemetryLast).toISOString() : "없음"}`,
    criteriaKo: "클라이언트 표본 20건 이상 + 액션 5종 이상 = pass, 그 미만 = 표본 부족(pass로 치지 않음). 서버 자기 표본은 하한에 세지 않습니다",
  });

  const errorRows = await db.select().from(schema.clientErrorReports)
    .orderBy(desc(schema.clientErrorReports.lastSeenAt)).limit(5);
  const errorOccurrences = errorRows.reduce((s, r) => s + r.occurrences, 0);
  checks.push({
    key: "client-errors",
    labelKo: "클라이언트 오류 보고",
    status: errorRows.length === 0 ? "pass" : "warn",
    evidenceKo: errorRows.length === 0
      ? "보고된 오류 0건 (오류가 없으면 행이 생기지 않는 것이 정상)"
      : `오류 종류 ${errorRows.length}건 · 발생 ${errorOccurrences}회 · 최근 ${errorRows[0]?.lastSeenAt.toISOString() ?? ""} ${errorRows[0]?.message ?? ""}`,
    criteriaKo: "0건 = pass, 보고 있음 = warn(운영 화면에서 검토). 오류를 만들어 표본을 채우지 않습니다",
  });

  const drills = await db.select().from(schema.restoreDrills)
    .orderBy(desc(schema.restoreDrills.recordedAt)).limit(1);
  const drillAgeDays = drills[0]
    ? (now - drills[0].recordedAt.getTime()) / 86400_000 : null;
  checks.push({
    key: "restore-drills",
    labelKo: "백업 복원 훈련",
    status: drillAgeDays !== null && drillAgeDays <= 100 ? "pass" : "warn",
    evidenceKo: drills[0]
      ? `최근 훈련 백업일 ${drills[0].backupDate} · 결과 ${drills[0].result} · 기록 ${drills[0].recordedAt.toISOString()}`
      : "훈련 기록 없음 (백업은 매일 04:15 KST Drive 작업이 수행, 훈련은 분기 1회 1·2단계)",
    criteriaKo: "100일 이내 훈련 기록 = pass, 없음/오래됨 = warn. 실제 훈련 없이 기록을 만들지 않습니다",
  });

  // 4) 13F CUSIP coverage.
  const cusip = await loadCusipLinkStats(ctx);
  const holdingsTotal = await scalar(ctx,
    "SELECT count(*) AS n FROM institutional_holdings");
  const holdingsStamped = await scalar(ctx,
    "SELECT count(*) AS n FROM institutional_holdings WHERE security_id IS NOT NULL");
  const stampedPct = holdingsTotal > 0
    ? (holdingsStamped / holdingsTotal) * 100 : 0;
  checks.push({
    key: "cusip-13f",
    labelKo: "13F CUSIP 확정 연결",
    status: stampedPct >= 85 ? "pass" : stampedPct >= 70 ? "warn" : "fail",
    evidenceKo: `13F 행 확정 ${holdingsStamped.toLocaleString("ko-KR")}/${holdingsTotal.toLocaleString("ko-KR")}행 (${stampedPct.toFixed(1)}%)`
      + ` · 확정 CUSIP ${cusip.confirmedCusips.toLocaleString("ko-KR")}개`
      + ` · 보유 CUSIP 중 확정 ${cusip.confirmedHoldingsCusips.toLocaleString("ko-KR")}`
      + ` · 모호 ${cusip.ambiguousHoldingsCusips.toLocaleString("ko-KR")}`
      + ` · 유니버스 외(ETF 등) ${cusip.observedNotInUniverseHoldingsCusips.toLocaleString("ko-KR")}`
      + ` · FTD 미관측 ${cusip.unobservedHoldingsCusips.toLocaleString("ko-KR")}`
      + ` · 관측 파일 ${cusip.processedPeriods}개 (최신 ${cusip.latestProcessedPeriod ?? "없음"})`,
    criteriaKo: "13F 행 확정 85% 이상 = pass, 70% 이상 = warn, 미만 = fail. 모호·미관측·유니버스 외는 확정으로 세지 않습니다",
  });

  // 5) Consensus material.
  const consensusRows = await db.all<{
    n: number; symbols: number; latest: number | null; revised: number;
  }>(sql.raw(`SELECT count(*) AS n, count(DISTINCT symbol) AS symbols,
      max(as_of) AS latest,
      (SELECT count(*) FROM (
        SELECT symbol, period FROM consensus_snapshots
        GROUP BY symbol, period, source HAVING count(*) > 1)) AS revised
      FROM consensus_snapshots`));
  const consensus = consensusRows[0];
  const consensusSyncRow = await db.select().from(schema.settings)
    .where(eq(schema.settings.key, "consensus_last_sync_at")).limit(1);
  const consensusSyncMs = consensusSyncRow[0]
    ? new Date(consensusSyncRow[0].value).getTime() : null;
  const consensusLatestMs = Math.max(
    Number(consensus?.latest ?? 0), consensusSyncMs ?? 0) || null;
  const consensusAgeDays = consensusLatestMs
    ? (now - consensusLatestMs) / 86400_000 : null;
  checks.push({
    key: "consensus",
    labelKo: "컨센서스 재료",
    status: consensusAgeDays === null || consensusAgeDays > 30
      ? "fail"
      : consensusAgeDays <= 7 && Number(consensus?.symbols ?? 0) >= 40
        ? "pass" : "warn",
    evidenceKo: `스냅샷 ${Number(consensus?.n ?? 0).toLocaleString("ko-KR")}행`
      + ` · 종목 ${Number(consensus?.symbols ?? 0).toLocaleString("ko-KR")}개`
      + ` · 개정 이력 있는 보고서 ${Number(consensus?.revised ?? 0).toLocaleString("ko-KR")}건`
      + ` · 최신 동기화 ${consensusLatestMs ? new Date(consensusLatestMs).toISOString() : "없음"}`,
    criteriaKo: "최신 동기화 7일 이내 + 종목 40개 이상 = pass, 30일 이내 = warn, 그보다 오래됨/없음 = fail. 무료 실적 일정 범위만 사용합니다",
  });

  // 6) Job SLA incl. weekly success record.
  const states = await db.select().from(schema.operationJobState);
  const market = marketState();
  const breached: string[] = [];
  let weeklyEvidence = "주간 성공 기록 없음";
  for (const jobKey of Object.keys(JOB_SLA)) {
    const lastSuccessRows = await db.all<{ finished_at: number | null }>(
      sql`SELECT max(finished_at) AS finished_at FROM operation_runs
          WHERE job_key = ${jobKey} AND status = 'succeeded'`);
    const runFinishedAt = lastSuccessRows[0]?.finished_at
      ? new Date(Number(lastSuccessRows[0].finished_at)) : null;
    const state = states.find((s) => s.jobKey === jobKey);
    // Canonical last success (job-sla.ts): job state survives run
    // pruning, and the weekly snapshot report itself is proof the
    // weekly job succeeded even if its run row aged out. Reading
    // runs alone was the weekly state/verdict mismatch.
    let weeklyReportAt: Date | null = null;
    if (jobKey === "weekly") {
      const reportRows = await db.select({ generatedAt: schema.weeklyReports.generatedAt })
        .from(schema.weeklyReports)
        .orderBy(desc(schema.weeklyReports.generatedAt)).limit(1);
      weeklyReportAt = reportRows[0]?.generatedAt ?? null;
    }
    const finishedAt = canonicalLastSuccess(
      runFinishedAt, state?.lastSuccessAt, weeklyReportAt,
    );
    if (jobKey === "weekly") {
      weeklyEvidence = finishedAt
        ? `주간 마지막 성공 ${finishedAt.toISOString()}`
          + ` (실행 기록 ${runFinishedAt?.toISOString() ?? "없음"}`
          + ` · 작업 상태 ${state?.lastSuccessAt?.toISOString() ?? "없음"}`
          + ` · 주간 보고서 ${weeklyReportAt?.toISOString() ?? "없음"} 중 최신)`
        : "주간 성공 기록 없음 (실행 기록·작업 상태·주간 보고서 모두 없음)";
    }
    const sla = evaluateSla({
      jobKey,
      lastSuccessAt: finishedAt,
      enabled: state?.enabled ?? jobKey !== "sec",
      autoPaused: state?.autoPaused ?? false,
      consecutiveFailures: state?.consecutiveFailures ?? 0,
      pausedUntil: state?.pausedUntil ?? null,
      now: new Date(now),
      marketOpen: market.open,
    });
    if (sla?.breached) breached.push(`${sla.labelKo}(${sla.detailKo})`);
  }
  checks.push({
    key: "jobs-sla",
    labelKo: "수집 작업 SLA·주간 기록",
    status: breached.length === 0 ? "pass" : breached.length === 1 ? "warn" : "fail",
    evidenceKo: `${weeklyEvidence} · SLA 위반 ${breached.length}건`
      + (breached.length ? `: ${breached.join(" / ")}` : ""),
    criteriaKo: "작업별 SLA(주간 8일 등) 위반 0건 = pass, 1건 = warn, 2건 이상 = fail. 주간은 스냅샷 생성 성공 시점에 기록하고 서술 대기는 별도 표시합니다",
  });

  // 7) Freedata gate unification: settings mirror must be gone.
  const mirrorCount = await scalar(ctx,
    "SELECT count(*) AS n FROM settings WHERE key LIKE 'freedata:last:%'");
  const gateRows = await scalar(ctx,
    "SELECT count(*) AS n FROM operation_job_state WHERE job_key LIKE 'freedata:%' AND last_success_at IS NOT NULL");
  checks.push({
    key: "gate-unification",
    labelKo: "무료 데이터 게이트 단일화",
    status: mirrorCount === 0 ? "pass" : "warn",
    evidenceKo: `operation_job_state 게이트 ${gateRows}개 소스 기록 · settings 미러 잔존 ${mirrorCount}건`,
    criteriaKo: "게이트 정본이 operation_job_state 하나뿐이고 settings 미러 0건 = pass, 미러 잔존 = warn",
  });

  // 8) Quality audit freshness.
  const auditRows = await db.select().from(schema.operationRuns)
    .where(eq(schema.operationRuns.jobKey, "quality-audit"))
    .orderBy(desc(schema.operationRuns.id)).limit(1);
  const audit = auditRows[0];
  const auditAgeH = audit?.finishedAt
    ? (now - audit.finishedAt.getTime()) / 3600_000 : null;
  checks.push({
    key: "quality-audit",
    labelKo: "데이터 품질 감사",
    status: audit?.status === "succeeded" && auditAgeH !== null && auditAgeH <= 36
      ? "pass"
      : audit?.status === "succeeded" && auditAgeH !== null && auditAgeH <= 7 * 24
        ? "warn" : "fail",
    evidenceKo: audit
      ? `최근 감사 ${audit.startedAt.toISOString()} · ${audit.status} · ${audit.summary ?? ""}`
      : "품질 감사 실행 기록 없음",
    criteriaKo: "36시간 이내 성공 = pass, 7일 이내 성공 = warn, 없음/실패/오래됨 = fail",
  });

  // 9) Structure records still present in the actual store.
  const securities = await scalar(ctx, "SELECT count(*) AS n FROM securities");
  const universe = await scalar(ctx, "SELECT count(*) AS n FROM universe_members");
  const gradeHistory = await scalar(ctx, "SELECT count(*) AS n FROM grade_history");
  const universeHistory = await scalar(ctx,
    "SELECT count(*) AS n FROM universe_history");
  checks.push({
    key: "structure-records",
    labelKo: "보안 마스터·이력 기록",
    status: securities > 0 && securities === universe
      && gradeHistory > 0 && universeHistory > 0 ? "pass" : "fail",
    evidenceKo: `보안 마스터 ${securities.toLocaleString("ko-KR")}건 · 유니버스 ${universe.toLocaleString("ko-KR")}건`
      + ` · 등급 이력 ${gradeHistory.toLocaleString("ko-KR")}행 · 구성 이력 ${universeHistory.toLocaleString("ko-KR")}행`,
    criteriaKo: "보안 마스터 건수 = 유니버스 건수이고 등급·구성 이력이 기록 중 = pass, 아니면 fail",
  });

  // 10) Coverage-audit key classification: price:<symbol> rows are
  // intended daily-bar audit rows, not indicator orphans. Only rows
  // matching neither are true orphans.
  const auditTotal = await scalar(ctx, "SELECT count(*) AS n FROM coverage_audit");
  const auditMatched = await scalar(ctx,
    `SELECT count(*) AS n FROM coverage_audit ca
     WHERE EXISTS (SELECT 1 FROM indicator_series s WHERE s.id = ca.series_pk)`);
  const auditPrice = await scalar(ctx,
    "SELECT count(*) AS n FROM coverage_audit WHERE series_pk LIKE 'price:%'");
  const auditOrphans = Math.max(0, auditTotal - auditMatched - auditPrice);
  checks.push({
    key: "coverage-audit-keys",
    labelKo: "커버리지 감사 키 분류",
    status: auditTotal === 0 ? "insufficient" : auditOrphans === 0 ? "pass" : "warn",
    evidenceKo: `감사 행 ${auditTotal.toLocaleString("ko-KR")}건`
      + ` · 지표 시리즈 일치 ${auditMatched.toLocaleString("ko-KR")}건`
      + ` · 일봉 감사(price:) ${auditPrice.toLocaleString("ko-KR")}건`
      + ` · 분류 불가 고아 ${auditOrphans.toLocaleString("ko-KR")}건`,
    criteriaKo: "분류 불가 고아 0건 = pass, 있음 = warn, 감사 행 자체가 없음 = 표본 부족. price: 행은 의도된 일봉 감사라 고아로 세지 않습니다",
  });

  // 11) Nasdaq vs Yahoo same-day close agreement, decomposed by
  // cause (completeness.ts): Yahoo closes are split-adjusted over
  // the whole history, Nasdaq closes are as-traded, so pre-split
  // dates differ by the split factor by convention. The verdict
  // uses the within-1% clean mean plus recent unexplained pairs;
  // explained buckets and historical unexplained pairs stay in the
  // evidence, never relabeled.
  const cmp = await loadPriceSourceComparison(ctx);
  const recentUnexplainedLimit = Math.max(10, cmp.recentPairs * 0.005);
  checks.push({
    key: "price-source-agreement",
    labelKo: "Nasdaq·Yahoo 가격 대조",
    status: cmp.pairs < 100 ? "insufficient"
      : cmp.cleanMeanAbsPct !== null && cmp.cleanMeanAbsPct <= 0.1
        && cmp.over1RecentUnexplained <= recentUnexplainedLimit
        ? "pass" : "warn",
    evidenceKo: `동일 종목·날짜 쌍 ${cmp.pairs.toLocaleString("ko-KR")}건 (Yahoo chart 종가 대 Nasdaq 공식 종가)`
      + ` · 전체 평균 절대 차이 ${cmp.meanAbsPct === null ? "측정 불가" : `${cmp.meanAbsPct.toFixed(4)}%`}`
      + ` · 1% 이내 쌍 평균 ${cmp.cleanMeanAbsPct === null ? "측정 불가" : `${cmp.cleanMeanAbsPct.toFixed(4)}%`}`
      + ` · 1% 초과 ${cmp.over1.toLocaleString("ko-KR")}건 중 분할 비율과 일치(기록 확인·비율 추정 포함) ${cmp.over1SplitFactor.toLocaleString("ko-KR")}건`
      + ` · 종목 단위 지속 오프셋 ${cmp.over1PersistentOffset.toLocaleString("ko-KR")}건`
      + ` · $1 미만 반올림 ${cmp.over1LowPrice.toLocaleString("ko-KR")}건`
      + ` · 최근 90일 설명 불가 ${cmp.over1RecentUnexplained.toLocaleString("ko-KR")}건 (최근 쌍 ${cmp.recentPairs.toLocaleString("ko-KR")}건)`
      + ` · 과거 설명 불가 ${cmp.over1HistoricalUnexplained.toLocaleString("ko-KR")}건`,
    criteriaKo: "대조 쌍 100건 이상 + 1% 이내 쌍 평균 차이 0.1% 이하 + 최근 90일 설명 불가 1% 초과 쌍이 최근 쌍의 0.5%(최소 10건) 이하 = pass. 분할 비율 일치·지속 오프셋 등 조정 방식 차이로 분류되는 쌍은 판정에서 제외하되 건수를 공개하고, 설명 불가 쌍은 과거분까지 evidence에 남깁니다",
  });

  // 12) Stage 3 forecast/linkage deepening: rotations and parsing
  // are chunked, so warn is the honest verdict until the first full
  // cycle lands; a single-letter auto tag without name/alias/explicit
  // evidence is a precision regression (AT&T -> T by name is fine).
  const linkageRows = await db.all<{
    core_total: number; insider_checked: number;
    consensus_requested: number; consensus_seen: number;
    consensus_snapshot: number; ptr_recent: number;
    ptr_recent_attempted: number; ptr_transactions: number;
    ptr_failed: number; managers_history: number;
    news_total: number; news_tagged: number; single_letter_auto: number;
  }>(sql.raw(`
    SELECT
      (SELECT count(*) FROM universe_members
        WHERE listed = 1 AND security_type IN ('common', 'adr')
          AND COALESCE(grade, provisional_grade) = 'core') AS core_total,
      (SELECT count(*) FROM insider_collection_state s
        JOIN universe_members u ON u.symbol = s.symbol
        WHERE COALESCE(u.grade, u.provisional_grade) = 'core'
          AND s.last_checked_at >= ${now - 21 * 86400_000}) AS insider_checked,
      (SELECT count(*) FROM consensus_collection_state s
        JOIN universe_members u ON u.symbol = s.symbol
        WHERE COALESCE(u.grade, u.provisional_grade) = 'core')
        AS consensus_requested,
      (SELECT count(*) FROM consensus_collection_state s
        JOIN universe_members u ON u.symbol = s.symbol
        WHERE COALESCE(u.grade, u.provisional_grade) = 'core'
          AND s.last_seen_at IS NOT NULL) AS consensus_seen,
      (SELECT count(DISTINCT c.symbol) FROM consensus_snapshots c
        JOIN universe_members u ON u.symbol = c.symbol
        WHERE COALESCE(u.grade, u.provisional_grade) = 'core')
        AS consensus_snapshot,
      (SELECT count(*) FROM congress_ptr_filings
        WHERE filing_date >= date('now', '-90 days')) AS ptr_recent,
      (SELECT count(*) FROM congress_ptr_filings f
        JOIN congress_ptr_parse_state s ON s.doc_id = f.doc_id
        WHERE f.filing_date >= date('now', '-90 days'))
        AS ptr_recent_attempted,
      (SELECT count(*) FROM congress_ptr_transactions) AS ptr_transactions,
      (SELECT count(*) FROM congress_ptr_parse_state
        WHERE status = 'failed') AS ptr_failed,
      (SELECT count(*) FROM (
        SELECT manager_cik FROM institutional_holdings
        GROUP BY manager_cik HAVING count(DISTINCT report_period) >= 2
      )) AS managers_history,
      (SELECT count(*) FROM news_events) AS news_total,
      (SELECT count(DISTINCT event_id) FROM news_ticker_tags) AS news_tagged,
      (SELECT count(*) FROM news_ticker_tags
        WHERE source = 'auto' AND length(ticker) = 1
          AND COALESCE(evidence, '') NOT LIKE '회사명%'
          AND COALESCE(evidence, '') NOT LIKE '한국어 표기%'
          AND COALESCE(evidence, '') NOT LIKE '명시 표기%') AS single_letter_auto`));
  const lk = linkageRows[0];
  const coreTotal = Number(lk?.core_total ?? 0);
  const insiderPct = coreTotal > 0
    ? (Number(lk?.insider_checked ?? 0) / coreTotal) * 100 : 0;
  const consensusPct = coreTotal > 0
    ? (Number(lk?.consensus_requested ?? 0) / coreTotal) * 100 : 0;
  const ptrRecent = Number(lk?.ptr_recent ?? 0);
  const ptrAttemptedPct = ptrRecent > 0
    ? (Number(lk?.ptr_recent_attempted ?? 0) / ptrRecent) * 100 : 0;
  const newsPct = Number(lk?.news_total ?? 0) > 0
    ? (Number(lk?.news_tagged ?? 0) / Number(lk?.news_total ?? 1)) * 100 : 0;
  const linkagePass = insiderPct >= 95 && consensusPct >= 95
    && ptrAttemptedPct >= 90 && Number(lk?.ptr_transactions ?? 0) > 0
    && Number(lk?.managers_history ?? 0) >= 20 && newsPct >= 15
    && Number(lk?.single_letter_auto ?? 0) === 0;
  checks.push({
    key: "stage3-linkage",
    labelKo: "3단계 전망·연결 심화",
    status: Number(lk?.single_letter_auto ?? 0) > 0
      ? "fail" : linkagePass ? "pass" : "warn",
    evidenceKo: `내부자 핵심급 21일 내 확인 ${Number(lk?.insider_checked ?? 0).toLocaleString("ko-KR")}/${coreTotal.toLocaleString("ko-KR")}종목 (${insiderPct.toFixed(1)}%)`
      + ` · 컨센서스 핵심급 요청 ${Number(lk?.consensus_requested ?? 0).toLocaleString("ko-KR")}종목 (${consensusPct.toFixed(1)}%), 일정 확인 ${Number(lk?.consensus_seen ?? 0).toLocaleString("ko-KR")}, 스냅샷 보유 ${Number(lk?.consensus_snapshot ?? 0).toLocaleString("ko-KR")}`
      + ` · PTR 최근 90일 파싱 시도 ${Number(lk?.ptr_recent_attempted ?? 0).toLocaleString("ko-KR")}/${ptrRecent.toLocaleString("ko-KR")}건 (${ptrAttemptedPct.toFixed(1)}%), 거래 행 ${Number(lk?.ptr_transactions ?? 0).toLocaleString("ko-KR")}건, 실패 ${Number(lk?.ptr_failed ?? 0).toLocaleString("ko-KR")}건`
      + ` · 13F 2개 분기 이상 매니저 ${Number(lk?.managers_history ?? 0)}곳`
      + ` · 뉴스 기사 커버리지 ${Number(lk?.news_tagged ?? 0).toLocaleString("ko-KR")}/${Number(lk?.news_total ?? 0).toLocaleString("ko-KR")}건 (${newsPct.toFixed(1)}%), 근거 없는 단일 문자 자동 태그 ${Number(lk?.single_letter_auto ?? 0)}개`,
    criteriaKo: "내부자·컨센서스 핵심급 순환 95% 이상 + PTR 최근 공시 파싱 시도 90% 이상·거래 행 존재 + 13F 2개 분기 이상 매니저 20곳 이상 + 뉴스 기사 커버리지 15% 이상 + 근거 없는 단일 문자 자동 태그 0개(회사명·한국어 표기·명시 표기 근거는 정상) = pass, 순환·파싱 진행 중 = warn, 근거 없는 단일 문자 자동 태그 잔존 = fail(정밀도 회귀)",
  });

  // 13) Stage 4 history accumulation: baseline recorded in all four
  // domains, open intervals consistent with current member state,
  // market-cap observations fresh, core/extended shares coverage
  // rising through the rotation (warn while it fills).
  const histRows = await db.all<{
    shares_rows: number; shares_open: number; members_shares: number;
    cap_rows: number; cap_latest: string | null; cap_dates: number;
    index_rows: number; index_open: number; index_universe: number;
    class_rows: number; class_gics: number; class_nasdaq: number;
    core_ext_total: number; core_ext_shares: number;
  }>(sql.raw(`
    SELECT
      (SELECT count(*) FROM shares_history) AS shares_rows,
      (SELECT count(*) FROM shares_history WHERE valid_to IS NULL)
        AS shares_open,
      (SELECT count(*) FROM universe_members
        WHERE listed = 1 AND security_type IN ('common', 'adr')
          AND shares_outstanding IS NOT NULL
          AND security_id IS NOT NULL) AS members_shares,
      (SELECT count(*) FROM market_cap_history) AS cap_rows,
      (SELECT max(as_of_date) FROM market_cap_history) AS cap_latest,
      (SELECT count(DISTINCT as_of_date) FROM market_cap_history)
        AS cap_dates,
      (SELECT count(*) FROM index_membership_history) AS index_rows,
      (SELECT count(*) FROM index_membership_history
        WHERE valid_to IS NULL) AS index_open,
      (SELECT count(*) FROM universe_members
        WHERE in_sp500 = 1 AND security_type IN ('common', 'adr')
          AND security_id IS NOT NULL) AS index_universe,
      (SELECT count(*) FROM classification_history) AS class_rows,
      (SELECT count(*) FROM classification_history
        WHERE taxonomy = 'gics' AND valid_to IS NULL) AS class_gics,
      (SELECT count(*) FROM classification_history
        WHERE taxonomy = 'nasdaq' AND valid_to IS NULL) AS class_nasdaq,
      (SELECT count(*) FROM universe_members
        WHERE listed = 1 AND security_type IN ('common', 'adr')
          AND COALESCE(grade, provisional_grade)
            IN ('core', 'extended')) AS core_ext_total,
      (SELECT count(*) FROM universe_members
        WHERE listed = 1 AND security_type IN ('common', 'adr')
          AND COALESCE(grade, provisional_grade)
            IN ('core', 'extended')
          AND shares_outstanding IS NOT NULL) AS core_ext_shares`));
  const hs = histRows[0];
  const capLatestMs = hs?.cap_latest
    ? Date.parse(`${hs.cap_latest}T00:00:00Z`) : null;
  const capAgeDays = capLatestMs === null
    ? null : Math.floor((now - capLatestMs) / 86400_000);
  const coreExtTotal = Number(hs?.core_ext_total ?? 0);
  const coreExtSharesPct = coreExtTotal > 0
    ? (Number(hs?.core_ext_shares ?? 0) / coreExtTotal) * 100 : 0;
  const historyStarted = Number(hs?.shares_rows ?? 0) > 0
    && Number(hs?.cap_rows ?? 0) > 0
    && Number(hs?.index_rows ?? 0) > 0
    && Number(hs?.class_rows ?? 0) > 0;
  const historyConsistent =
    Number(hs?.index_open ?? 0) === Number(hs?.index_universe ?? -1)
    && Number(hs?.shares_open ?? 0) === Number(hs?.members_shares ?? -1);
  checks.push({
    key: "stage4-history",
    labelKo: "4단계 이력 누적",
    status: !historyStarted ? "fail"
      : historyConsistent && capAgeDays !== null && capAgeDays <= 7
        && coreExtSharesPct >= 90 ? "pass" : "warn",
    evidenceKo: `주식수 구간 ${Number(hs?.shares_rows ?? 0).toLocaleString("ko-KR")}행 (현재 ${Number(hs?.shares_open ?? 0).toLocaleString("ko-KR")}종목, 보유 종목 ${Number(hs?.members_shares ?? 0).toLocaleString("ko-KR")})`
      + ` · 시가총액 관측 ${Number(hs?.cap_rows ?? 0).toLocaleString("ko-KR")}행, 관측일 ${Number(hs?.cap_dates ?? 0)}일, 최신 ${hs?.cap_latest ?? "없음"}`
      + ` · S&P 500 구성 구간 ${Number(hs?.index_rows ?? 0).toLocaleString("ko-KR")}행 (현재 ${Number(hs?.index_open ?? 0).toLocaleString("ko-KR")}종목, 유니버스 ${Number(hs?.index_universe ?? 0).toLocaleString("ko-KR")}종목)`
      + ` · 분류 구간 ${Number(hs?.class_rows ?? 0).toLocaleString("ko-KR")}행 (GICS 현재 ${Number(hs?.class_gics ?? 0).toLocaleString("ko-KR")}, Nasdaq 현재 ${Number(hs?.class_nasdaq ?? 0).toLocaleString("ko-KR")})`
      + ` · 핵심·확장급 주식수 보유 ${Number(hs?.core_ext_shares ?? 0).toLocaleString("ko-KR")}/${coreExtTotal.toLocaleString("ko-KR")}종목 (${coreExtSharesPct.toFixed(1)}%)`,
    criteriaKo: "4개 도메인 기준선 기록 + 열린 구간이 현재 상태와 일치(지수 구성원·주식수 보유) + 시가총액 최신 관측 7일 이내 + 핵심·확장급 주식수 보유 90% 이상 = pass, 순환 수집·관측 진행 중 또는 구간 불일치 = warn, 기준선 자체가 없음 = fail",
  });

  // Stage 5: empty loops must be classified from their own stored
  // records and published with a reason + activation condition.
  // Emptiness itself is not a failure when the blocker is user input
  // or an unavailable free source; an overdue forecast evaluation
  // is a real open loop, so that alone warns.
  const emptyLoops = await loadEmptyLoopStatus(ctx);
  checks.push({
    key: "stage5-empty-loops",
    labelKo: "5단계 빈 루프 상태",
    status: emptyLoops.loops.length === 5
      && emptyLoops.loops.every((item) =>
        item.evidenceKo && item.reasonKo && item.activationKo)
      ? emptyLoops.summary.dueForecasts > 0 ? "warn" : "pass"
      : "fail",
    evidenceKo: emptyLoops.loops
      .map((item) =>
        `${item.labelKo}: ${item.statusLabelKo} · 기록 ${item.recordCount.toLocaleString("ko-KR")}건`)
      .join(" · "),
    criteriaKo: "포트폴리오·예측 평가·옵션 체인·선물 내재 경로·차트 주석 5개 루프가 실제 기록 수로 분류되고 비활성 사유와 가동 조건이 공개되면 pass, 기한 경과 전망이 평가되지 않았으면 warn, 분류·사유 누락은 fail. 예시 보유·사후 전망·합성 체인으로 빈 루프를 채우지 않습니다",
  });

  return checks;
}


/**
 * Evaluate checks against the real stored rows and append one
 * verification record. Shared by the manual/post-submit action and
 * the restore-drill auto re-verification, so a drill record can
 * never leave a stale verdict behind.
 */
export async function appendVerificationRun(
  ctx: Ctx,
  trigger: "manual" | "post-submit" | "restore-drill",
  widened: boolean,
  startedMs: number = Date.now(),
) {
  // Server-measured sample first, labeled source='server'; client
  // felt latency stays separate and the telemetry sample floor
  // counts client samples only.
  await ctx.db<typeof schema>().insert(schema.actionTelemetry).values({
    action: "runOperationsVerification",
    durationMs: Math.max(0, Date.now() - startedMs),
    ok: true,
    recordedAt: new Date(),
    source: "server",
  }).catch(() => undefined);
  const checks = await computeChecks(ctx);
  const failCount = checks.filter((c) => c.status === "fail").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const insufficientCount = checks
    .filter((c) => c.status === "insufficient").length;
  const status: OverallStatus = failCount > 0
    ? "fail" : warnCount + insufficientCount > 0 ? "warn" : "pass";
  const summary = `운영 검증 ${status === "pass" ? "통과" : status === "warn" ? "주의" : "실패"}`
    + `: 점검 ${checks.length}개 중 pass ${checks.length - failCount - warnCount - insufficientCount}`
    + ` · warn ${warnCount} · 표본 부족 ${insufficientCount} · fail ${failCount}`;
  const db = ctx.db<typeof schema>();
  const ranAt = new Date();
  const inserted = await db.insert(schema.opsVerificationRuns).values({
    trigger,
    status,
    summary,
    checksJson: JSON.stringify(checks),
    widened,
    ranAt,
  }).returning({ id: schema.opsVerificationRuns.id });
  invalidate(ctx, "operations", "dashboard");
  return {
    id: inserted[0]?.id ?? 0,
    trigger,
    status,
    summary,
    widened,
    ranAt: ranAt.toISOString(),
    checks,
  };
}

export function createOpsVerificationActions(deps: {
  readContactEmail: (ctx: Ctx) => Promise<string>;
  defaultContactEmail: string;
}) {
  return {
    getOperationsVerification: defineAction({
      description:
        "Returns the latest operations verification run (per-check pass/warn/fail with evidence and criteria, read from the real stored rows), recent run history, and the audit pass criteria. Reads only local storage.",
      request: z.object({}),
      response: z.object({
        latest: runSchema.nullable(),
        history: z.array(z.object({
          id: z.number(), trigger: z.string(),
          status: z.enum(["pass", "warn", "fail"]),
          summary: z.string(), widened: z.boolean(), ranAt: z.string(),
        })),
        criteriaKo: z.array(z.string()),
        stale: z.boolean(),
        staleReasonKo: z.string().nullable(),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.opsVerificationRuns)
          .orderBy(desc(schema.opsVerificationRuns.id)).limit(10);
        const latest = rows[0];
        const drillRows = await db.select().from(schema.restoreDrills)
          .orderBy(desc(schema.restoreDrills.recordedAt)).limit(1);
        const stale = Boolean(latest && drillRows[0]
          && drillRows[0].recordedAt.getTime() > latest.ranAt.getTime());
        return {
          stale,
          staleReasonKo: stale
            ? "복원 훈련 기록이 마지막 검증보다 새로워 판정이 낡았습니다. 재검증을 실행하세요."
            : null,
          latest: latest
            ? {
                id: latest.id,
                trigger: latest.trigger,
                status: latest.status as OverallStatus,
                summary: latest.summary,
                widened: latest.widened,
                ranAt: latest.ranAt.toISOString(),
                checks: parseChecks(latest.checksJson),
              }
            : null,
          history: rows.map((row) => ({
            id: row.id,
            trigger: row.trigger,
            status: row.status as OverallStatus,
            summary: row.summary,
            widened: row.widened,
            ranAt: row.ranAt.toISOString(),
          })),
          criteriaKo: AUDIT_CRITERIA_KO,
        };
      },
    }),

    runOperationsVerification: defineAction({
      description:
        "Runs the operations verification bundle against the real stored rows: Nasdaq provider freshness, daily-bar freshness, observability table samples, 13F CUSIP coverage, consensus material, job SLA including the weekly success record, freedata gate unification, quality-audit freshness, and security-master/history records. With widen=true it first accumulates more SEC FTD evidence and re-confirms 13F links, syncs consensus snapshots, and deletes the legacy freedata gate settings mirror. Appends one verification record and a server-measured telemetry sample; never deletes data rows.",
      request: z.object({
        trigger: z.enum(["manual", "post-submit"]).default("manual"),
        widen: z.boolean().default(true),
        maxCusipFiles: z.number().int().min(1).max(24).default(12),
        idempotencyKey: idempotencyKeySchema,
      }),
      response: z.object({
        run: runSchema,
        widenNotes: z.array(z.string()),
        duplicate: z.boolean().optional(),
      }),
      async handler(ctx, args) {
        return withIdempotency(ctx, {
          action: "runOperationsVerification",
          key: args.idempotencyKey,
          payload: {
            trigger: args.trigger, widen: args.widen,
            maxCusipFiles: args.maxCusipFiles,
          },
          isSuccess: () => true,
        }, async () => {
          const startedMs = Date.now();
          const widenNotes: string[] = [];
          if (args.widen) {
            try {
              const email = await deps.readContactEmail(ctx);
              const evidence = await collectCusipEvidence(ctx, email, {
                maxFiles: args.maxCusipFiles,
              });
              const confirm = await confirmCusipLinks(ctx);
              widenNotes.push(
                `${evidence.detailKo} · CUSIP 확정 전체 ${confirm.confirmedTotal.toLocaleString("ko-KR")}개`
                + ` (신규 ${confirm.newlyConfirmed.toLocaleString("ko-KR")}개), 13F 행 확정 ${confirm.holdingsStampedTotal.toLocaleString("ko-KR")}행`,
              );
            } catch (error) {
              widenNotes.push(
                `CUSIP 증거 확장 실패 (기존 확정 유지): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            try {
              const sync = await createRoadmapActions(deps)
                .syncConsensusSnapshots.handler(ctx, { earnings: [] });
              widenNotes.push(
                `컨센서스 동기화: 일정 ${sync.scanned.toLocaleString("ko-KR")}건 스캔`
                + ` · 새 개정 ${sync.stored.toLocaleString("ko-KR")}건`
                + ` · 변경 없음 ${sync.unchanged.toLocaleString("ko-KR")}건`,
              );
            } catch (error) {
              widenNotes.push(
                `컨센서스 동기화 실패 (기존 스냅샷 유지): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            try {
              const yahoo = await collectYahooRecentUniverse(ctx, 40);
              widenNotes.push(
                `Yahoo 최근 일봉 보완 ${yahoo.succeeded}/${yahoo.processed}종목, ${yahoo.savedRows.toLocaleString("ko-KR")}행 (오래된 핵심·확장급 순환)`,
              );
            } catch (error) {
              widenNotes.push(
                `Yahoo 최근 일봉 보완 실패 (기존 일봉 유지): ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            try {
              const mirrorBefore = await scalar(ctx,
                "SELECT count(*) AS n FROM settings WHERE key LIKE 'freedata:last:%'");
              if (mirrorBefore > 0) {
                await ctx.db<typeof schema>().run(
                  sql.raw("DELETE FROM settings WHERE key LIKE 'freedata:last:%'"),
                );
              }
              widenNotes.push(
                `무료 데이터 게이트 settings 미러 ${mirrorBefore}건 삭제 (정본은 operation_job_state)`,
              );
            } catch (error) {
              widenNotes.push(
                `게이트 미러 정리 실패: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
          const run = await appendVerificationRun(
            ctx, args.trigger, args.widen, startedMs,
          );
          return { run, widenNotes };
        });
      },
    }),
  };
}
