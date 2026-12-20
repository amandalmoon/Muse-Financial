// Stage 4 system optimization diagnosis.
//
// This action is deliberately cheap: it aggregates the per-symbol
// progress metadata already stored on universe_members plus operation
// run/job records. It never scans price_history or company_financials
// to count them (the metadata sums are the stored progress counters),
// so opening the optimization panel cannot become a new bottleneck.
// The structural blueprint itself lives in the client; this action
// supplies the live evidence (scale, grade coverage, backlog, job
// health) that the blueprint is judged against.

import { defineAction, z } from "@hatch/space-sdk";
import { gte, sql } from "drizzle-orm";
import * as schema from "./schema";

const GRADE_ORDER = ["core", "extended", "watch", "excluded", "unclassified"] as const;
type GradeKey = (typeof GRADE_ORDER)[number];

const GRADE_LABEL_KO: Record<GradeKey, string> = {
  core: "핵심급",
  extended: "확장급",
  watch: "관찰급",
  excluded: "제외급",
  unclassified: "미분류",
};

function pct(part: number, whole: number): number | null {
  return whole > 0 ? (part / whole) * 100 : null;
}

const optimizationResponse = z.object({
  generatedAt: z.string(),
  methodKo: z.string(),
  scale: z.object({
    listedSecurities: z.number(),
    equity: z.number(),
    nonEquity: z.number(),
    sp500: z.number(),
    priceRows: z.number(),
    financialFacts: z.number(),
    indicatorSeries: z.number(),
    newsEvents: z.number(),
    bills: z.number(),
    calendarEvents: z.number(),
  }),
  grades: z.array(z.object({
    grade: z.string(),
    labelKo: z.string(),
    count: z.number(),
    capSharePct: z.number().nullable(),
    confirmedPct: z.number().nullable(),
    priceCoveragePct: z.number().nullable(),
    financialCoveragePct: z.number().nullable(),
    priceMissing: z.number(),
    financialMissing: z.number(),
  })),
  backlog: z.object({
    priceMissing: z.number(),
    financialMissing: z.number(),
    priceErrors: z.number(),
    financialErrors: z.number(),
    sharesErrors: z.number(),
    unclassified: z.number(),
    missingMarketCap: z.number(),
    noCik: z.number(),
    etaHoursAt120PerHour: z.number().nullable(),
    etaNoteKo: z.string(),
  }),
  operations: z.object({
    jobs: z.number(),
    enabled: z.number(),
    autoPaused: z.number(),
    backoff: z.number(),
    disabled: z.number(),
    runs7d: z.number(),
    successRate7d: z.number().nullable(),
    failed7d: z.number(),
    staleRunning: z.number(),
    agentTasks7d: z.number(),
    apiCalls7d: z.number(),
    backfillRunning: z.number(),
    backfillPartialOrFailed: z.number(),
  }),
  bottlenecks: z.array(z.object({
    rank: z.number(),
    layerKo: z.string(),
    severityKo: z.string(),
    titleKo: z.string(),
    evidenceKo: z.string(),
    actionKo: z.string(),
  })),
});

export function createOptimizationActions() {
  return {
    getSystemOptimization: defineAction({
      description:
        "Stage-4 system optimization diagnosis from stored progress metadata only (no price/financial table scans): listed-universe scale, per-grade market-cap share and price/financial coverage, collection backlog with a labeled throughput assumption, scheduled-job health and 7-day run/agent/API volume, and a ranked bottleneck list across collection, storage, compute, read path and LLM use.",
      request: z.object({}),
      response: optimizationResponse,
      async handler(ctx): Promise<z.infer<typeof optimizationResponse>> {
        const db = ctx.db<typeof schema>();
        const now = new Date();
        const cutoff7d = new Date(now.getTime() - 7 * 24 * 3600_000);
        const staleCutoff = now.getTime() - 6 * 3600_000;

        const [members, jobStates, runs, backfills, seriesCount, newsCount, billCount, calendarCount] =
          await Promise.all([
            db.select({
              listed: schema.universeMembers.listed,
              inSp500: schema.universeMembers.inSp500,
              securityType: schema.universeMembers.securityType,
              grade: schema.universeMembers.grade,
              provisionalGrade: schema.universeMembers.provisionalGrade,
              marketCap: schema.universeMembers.marketCap,
              cik: schema.universeMembers.cik,
              priceRows: schema.universeMembers.priceRows,
              priceBackfilledAt: schema.universeMembers.priceBackfilledAt,
              priceError: schema.universeMembers.priceError,
              financialFactCount: schema.universeMembers.financialFactCount,
              financialError: schema.universeMembers.financialError,
              sharesError: schema.universeMembers.sharesError,
            }).from(schema.universeMembers),
            db.select().from(schema.operationJobState),
            db.select({
              status: schema.operationRuns.status,
              startedAt: schema.operationRuns.startedAt,
              finishedAt: schema.operationRuns.finishedAt,
              apiCalls: schema.operationRuns.apiCalls,
              agentTasks: schema.operationRuns.agentTasks,
            }).from(schema.operationRuns)
              .where(gte(schema.operationRuns.startedAt, cutoff7d)),
            db.select({ status: schema.backfillJobs.status }).from(schema.backfillJobs),
            db.select({ count: sql<number>`count(*)` }).from(schema.indicatorSeries),
            db.select({ count: sql<number>`count(*)` }).from(schema.newsEvents),
            db.select({ count: sql<number>`count(*)` }).from(schema.bills),
            db.select({ count: sql<number>`count(*)` }).from(schema.calendarEvents),
          ]);

        const listed = members.filter((m) => m.listed);
        const equity = listed.filter(
          (m) => m.securityType === "common" || m.securityType === "adr",
        );
        const totalCap = equity.reduce((sum, m) => sum + (m.marketCap ?? 0), 0);

        const grades = GRADE_ORDER.map((grade) => {
          const rows = equity.filter(
            (m) => ((m.grade ?? m.provisionalGrade ?? "unclassified") as GradeKey) === grade,
          );
          const cap = rows.reduce((sum, m) => sum + (m.marketCap ?? 0), 0);
          const priceDone = rows.filter((m) => m.priceBackfilledAt !== null).length;
          const finDone = rows.filter((m) => m.financialFactCount > 0).length;
          return {
            grade,
            labelKo: GRADE_LABEL_KO[grade],
            count: rows.length,
            capSharePct: pct(cap, totalCap),
            confirmedPct: pct(rows.filter((m) => m.grade !== null).length, rows.length),
            priceCoveragePct: pct(priceDone, rows.length),
            financialCoveragePct: pct(finDone, rows.length),
            priceMissing: rows.length - priceDone,
            financialMissing: rows.length - finDone,
          };
        });

        const priceMissing = equity.filter((m) => m.priceBackfilledAt === null).length;
        const financialMissing = equity.filter((m) => m.financialFactCount === 0).length;
        const backlog = {
          priceMissing,
          financialMissing,
          priceErrors: equity.filter((m) => m.priceError !== null).length,
          financialErrors: equity.filter((m) => m.financialError !== null).length,
          sharesErrors: equity.filter((m) => m.sharesError !== null).length,
          unclassified: grades.find((g) => g.grade === "unclassified")?.count ?? 0,
          missingMarketCap: equity.filter((m) => m.marketCap === null).length,
          noCik: equity.filter((m) => m.cik === null).length,
          etaHoursAt120PerHour:
            equity.length === 0 ? null : Math.max(priceMissing, financialMissing) / 240,
          etaNoteKo:
            "30분 간격 자동 수집이 회당 최소 120종목 청크를 처리한다고 본 시간당 240종목 가정의 보수적 하한입니다. 실제 처리량은 실행 기록으로 측정해 교체해야 하며, 실패·재시도 종목은 이보다 오래 걸립니다.",
        };

        const succeeded = runs.filter((r) => r.status === "succeeded").length;
        const failed = runs.filter((r) => r.status === "failed").length;
        const operations = {
          jobs: jobStates.length,
          enabled: jobStates.filter((j) => j.enabled && !j.autoPaused).length,
          autoPaused: jobStates.filter((j) => j.autoPaused).length,
          backoff: jobStates.filter(
            (j) => j.pausedUntil !== null && j.pausedUntil.getTime() > now.getTime(),
          ).length,
          disabled: jobStates.filter((j) => !j.enabled).length,
          runs7d: runs.length,
          successRate7d: pct(succeeded, succeeded + failed),
          failed7d: failed,
          staleRunning: runs.filter(
            (r) => r.status === "running" && r.startedAt.getTime() < staleCutoff,
          ).length,
          agentTasks7d: runs.reduce((sum, r) => sum + r.agentTasks, 0),
          apiCalls7d: runs.reduce((sum, r) => sum + (r.apiCalls ?? 0), 0),
          backfillRunning: backfills.filter((b) => b.status === "running").length,
          backfillPartialOrFailed: backfills.filter(
            (b) => b.status === "partial" || b.status === "failed",
          ).length,
        };

        const scale = {
          listedSecurities: listed.length,
          equity: equity.length,
          nonEquity: listed.length - equity.length,
          sp500: listed.filter((m) => m.inSp500).length,
          priceRows: members.reduce((sum, m) => sum + m.priceRows, 0),
          financialFacts: members.reduce((sum, m) => sum + m.financialFactCount, 0),
          indicatorSeries: seriesCount[0]?.count ?? 0,
          newsEvents: newsCount[0]?.count ?? 0,
          bills: billCount[0]?.count ?? 0,
          calendarEvents: calendarCount[0]?.count ?? 0,
        };

        const fmt = (n: number) => n.toLocaleString("ko-KR");
        const priceCoverage = pct(equity.length - priceMissing, equity.length);
        const finCoverage = pct(equity.length - financialMissing, equity.length);

        type Bottleneck = Omit<z.infer<typeof optimizationResponse>["bottlenecks"][number], "rank">;
        const candidates: (Bottleneck & { weight: number })[] = [];

        if (equity.length > 0 && (priceMissing > 0 || financialMissing > 0)) {
          candidates.push({
            weight: 100,
            layerKo: "수집",
            severityKo: priceCoverage !== null && priceCoverage < 50 ? "높음" : "중간",
            titleKo: "전 종목 초기 소급이 아직 수집 처리량의 지배 요인",
            evidenceKo: `보통주·ADR ${fmt(equity.length)}종목 중 일봉 미완료 ${fmt(priceMissing)}종목, 재무 미보유 ${fmt(financialMissing)}종목. 등급 순 청크 수집이 끝나기 전에는 유지보수 최적화보다 백로그 소진이 먼저입니다.`,
            actionKo: "백로그를 등급·시가총액·오류 사유별 큐로 분리하고, 실행마다 실제 처리량(종목/시간·행/시간)을 기록해 ETA 가정을 실측으로 교체합니다.",
          });
        }
        candidates.push({
          weight: 90,
          layerKo: "계산",
          severityKo: "높음",
          titleKo: "조회 시점 재계산이 화면 지연의 구조적 원인",
          evidenceKo: `저장 일봉 약 ${fmt(scale.priceRows)}행·재무 사실 약 ${fmt(scale.financialFacts)}건 규모에서, 스크리너·시장 폭·팩터·등급 분석이 열릴 때마다 대상 종목의 수년치 원자료를 다시 읽어 집계하는 경로가 남아 있습니다. 수집 범위가 넓어질수록 같은 화면이 느려집니다.`,
          actionKo: "마감·수집 직후 종목별 일별 통계, 등급·섹터 집계, TTM 재무 스냅샷을 사전계산해 화면은 스냅샷만 읽고, 원자료는 재계산·감사용으로 분리합니다.",
        });
        candidates.push({
          weight: 80,
          layerKo: "수집",
          severityKo: "중간",
          titleKo: "등급과 무관한 균일 갱신은 비용 대비 정보가 낮음",
          evidenceKo: `핵심급은 시가총액 대부분을 차지하지만 종목 수로는 소수이고, 관찰·제외급이 종목 수의 대부분입니다. 전 종목 확보와 전 종목 동일 주기 갱신은 다른 결정입니다.`,
          actionKo: "초기 소급은 전 종목으로 완료하되, 유지보수는 핵심 매일·확장 매일 마감·관찰 주간·제외 목록 중심+온디맨드로 차등하고 공시·실적 이벤트가 있으면 즉시 승격합니다.",
        });
        if (operations.autoPaused > 0 || operations.backoff > 0 || operations.staleRunning > 0) {
          candidates.push({
            weight: 95,
            layerKo: "운영",
            severityKo: "높음",
            titleKo: "작업 중단·백오프가 신선도를 직접 결정",
            evidenceKo: `자동 일시중지 ${operations.autoPaused}개, 백오프 ${operations.backoff}개, 6시간 이상 실행 중으로 남은 기록 ${operations.staleRunning}건. 수집 주기를 줄이는 것보다 중단 감지와 자동 복구가 먼저입니다.`,
            actionKo: "제공처별 서킷 브레이커와 데드레터 큐(사유·다음 재시도 시각)를 두고, 크레딧·인증 실패와 제공처 실패를 분리해 복구 경로를 다르게 적용합니다.",
          });
        } else if (operations.failed7d > 0) {
          candidates.push({
            weight: 60,
            layerKo: "운영",
            severityKo: "중간",
            titleKo: "최근 실패가 신선도 위험으로 누적될 수 있음",
            evidenceKo: `최근 7일 실행 ${fmt(operations.runs7d)}회 중 실패 ${fmt(operations.failed7d)}회, 성공률 ${operations.successRate7d?.toFixed(1) ?? "—"}%.`,
            actionKo: "실패를 제공처·형식·인증·크레딧으로 분류해 재시도 정책을 나누고, 같은 사유의 반복 실패는 수집 범위를 넓히기 전에 먼저 닫습니다.",
          });
        }
        if (backlog.unclassified > 0 || backlog.priceErrors > 0 || backlog.financialErrors > 0) {
          candidates.push({
            weight: 70,
            layerKo: "데이터 품질",
            severityKo: "중간",
            titleKo: "오류·미분류 큐가 본 수집과 섞이면 처리량이 낭비됨",
            evidenceKo: `미분류 ${fmt(backlog.unclassified)}종목, 일봉 오류 표시 ${fmt(backlog.priceErrors)}종목, 재무 오류 표시 ${fmt(backlog.financialErrors)}종목, 주식수 확인 실패 ${fmt(backlog.sharesErrors)}종목.`,
            actionKo: "영구 불가(공시 없음·XBRL 없음)와 일시 실패를 분리해 영구 불가 종목은 재시도 주기를 길게 잡고, 본 큐의 처리량을 오류 종목이 잠식하지 않게 합니다.",
          });
        }
        candidates.push({
          weight: 65,
          layerKo: "저장",
          severityKo: "중간",
          titleKo: "원자료 행마다 반복되는 문자열이 저장 공간을 키움",
          evidenceKo: `재무 사실 약 ${fmt(scale.financialFacts)}건에는 개념 라벨·한국어 라벨·출처 URL이 행마다 반복되고, 일봉 행마다 수집 시각이 붙습니다. 행 수보다 반복 메타데이터가 먼저 비대해집니다.`,
          actionKo: "개념·접수번호·수집 배치를 사전 테이블로 정규화하고, 로그 보존 기간과 인덱스를 실제 조회 패턴 기준으로 정리합니다. 데이터 삭제·다운샘플은 별도 승인 후에만 합니다.",
        });
        candidates.push({
          weight: 55,
          layerKo: "지능 · 비용",
          severityKo: operations.agentTasks7d > 100 ? "중간" : "낮음",
          titleKo: "LLM은 검증·편집에만 쓰고 수집·계산은 결정적 코드로",
          evidenceKo: `최근 7일 에이전트 작업 시작 ${fmt(operations.agentTasks7d)}회, 기록된 API 호출 약 ${fmt(operations.apiCalls7d)}회. 커넥터 수집까지 에이전트 작업을 거치면 크레딧 소진이 곧 수집 중단이 됩니다.`,
          actionKo: "API로 되는 수집은 코드 경로로 옮기고, LLM 작업은 신규 사실당 비용으로 측정합니다. 뉴스 중복 제거·요약은 사건 해시로 캐시해 같은 사건을 다시 읽지 않습니다.",
        });
        if (finCoverage !== null && finCoverage < 80 && equity.length > 0) {
          candidates.push({
            weight: 85,
            layerKo: "분석",
            severityKo: "중간",
            titleKo: "재무 보유율이 낮으면 등급별 재무 집계가 왜곡됨",
            evidenceKo: `재무 보유율 ${finCoverage.toFixed(1)}%로, 보유 기업만으로 낸 중앙값·백분위는 표본 편향이 큽니다.`,
            actionKo: "등급별 재무 집계는 보유율 80%·표본 10개 이상일 때만 표시하는 현 규칙을 유지하고, 수집 우선순위는 핵심·확장급 재무 완성을 먼저 닫는 쪽으로 둡니다.",
          });
        }

        const bottlenecks = candidates
          .sort((a, b) => b.weight - a.weight)
          .map(({ weight: _weight, ...rest }, index) => ({ rank: index + 1, ...rest }));

        return {
          generatedAt: now.toISOString(),
          methodKo:
            "종목별 진행 메타데이터와 실행 기록만 집계했습니다. 가격·재무 원자료 테이블을 다시 스캔하지 않으므로 진단 자체가 병목이 되지 않습니다. 시가총액 비중은 복수 주식종류 중복을 포함하는 근사입니다.",
          scale,
          grades,
          backlog,
          operations,
          bottlenecks,
        };
      },
    }),
  };
}
