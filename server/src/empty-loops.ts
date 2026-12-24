// Stage 5 of the completeness/deepening plan (2026-12-24): empty
// loops are classified from stored records instead of being left to
// look finished. A loop is active only when its own records prove
// the cycle has run; otherwise the reason it is waiting or
// unavailable and the exact activation condition are published.
// This module never seeds holdings, forecasts, annotations, option
// chains or futures prices, and it does not expand the frozen
// research layer: forecast/failure rows are only counted here.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { sql } from "drizzle-orm";
import * as schema from "./schema";

export type EmptyLoopStatus =
  | "active"
  | "waiting_input"
  | "waiting_evaluation"
  | "available_unused"
  | "unavailable_source";

export interface EmptyLoop {
  key: string;
  labelKo: string;
  status: EmptyLoopStatus;
  statusLabelKo: string;
  recordCount: number;
  evidenceKo: string;
  reasonKo: string;
  activationKo: string;
  surfaceKo: string;
}

const STATUS_LABELS: Record<EmptyLoopStatus, string> = {
  active: "가동 중",
  waiting_input: "미가동 · 입력 대기",
  waiting_evaluation: "기록됨 · 평가 대기",
  available_unused: "사용 가능 · 아직 미사용",
  unavailable_source: "비활성 · 출처 없음",
};

function loop(
  input: Omit<EmptyLoop, "statusLabelKo">,
): EmptyLoop {
  return { ...input, statusLabelKo: STATUS_LABELS[input.status] };
}

async function one<T extends Record<string, unknown>>(
  ctx: Ctx,
  query: string,
): Promise<T> {
  const rows = await ctx.db<typeof schema>().all<T>(sql.raw(query));
  return rows[0] ?? ({} as T);
}

const n = (value: unknown): number => Number(value ?? 0);
const ko = (value: number): string => value.toLocaleString("ko-KR");
const dateKo = (value: unknown): string =>
  typeof value === "string" && value ? value : "없음";
const instantKo = (value: unknown): string => {
  const ms = Number(value ?? 0);
  return ms > 0 ? new Date(ms).toISOString() : "없음";
};

export async function loadEmptyLoopStatus(ctx: Ctx) {
  const portfolio = await one<{
    transactions: number;
    symbols: number;
    holdings: number;
    latest_trade_date: string | null;
  }>(ctx, `
    SELECT count(*) AS transactions,
      count(DISTINCT symbol) AS symbols,
      (SELECT count(*) FROM (
        SELECT symbol FROM portfolio_transactions
        WHERE symbol IS NOT NULL AND quantity IS NOT NULL
        GROUP BY symbol
        HAVING sum(CASE kind
          WHEN 'buy' THEN quantity
          WHEN 'sell' THEN -quantity
          ELSE 0 END) > 0.000000001
      )) AS holdings,
      max(trade_date) AS latest_trade_date
    FROM portfolio_transactions`);

  const forecast = await one<{
    forecasts: number;
    evaluated: number;
    pending: number;
    due_pending: number;
    latest_created_at: number | null;
    latest_evaluated_at: number | null;
    hypotheses: number;
    testing_hypotheses: number;
    concluded_hypotheses: number;
    failure_causes: number;
    experience: number;
    failure_experience: number;
  }>(ctx, `
    SELECT
      (SELECT count(*) FROM research_forecasts) AS forecasts,
      (SELECT count(*) FROM research_forecasts
        WHERE actual_value IS NOT NULL) AS evaluated,
      (SELECT count(*) FROM research_forecasts
        WHERE actual_value IS NULL) AS pending,
      (SELECT count(*) FROM research_forecasts
        WHERE actual_value IS NULL AND horizon_date < date('now'))
        AS due_pending,
      (SELECT max(created_at) FROM research_forecasts)
        AS latest_created_at,
      (SELECT max(evaluated_at) FROM research_forecasts)
        AS latest_evaluated_at,
      (SELECT count(*) FROM research_hypotheses) AS hypotheses,
      (SELECT count(*) FROM research_hypotheses
        WHERE status = 'testing') AS testing_hypotheses,
      (SELECT count(*) FROM research_hypotheses
        WHERE status != 'testing') AS concluded_hypotheses,
      (SELECT count(*) FROM research_hypotheses
        WHERE failure_cause IS NOT NULL AND trim(failure_cause) != '')
        AS failure_causes,
      (SELECT count(*) FROM research_experience) AS experience,
      (SELECT count(*) FROM research_experience
        WHERE kind IN ('failed_model', 'refuted_hypothesis', 'calc_error'))
        AS failure_experience`);

  const options = await one<{
    snapshots: number;
    symbols: number;
    latest_fetched_at: number | null;
  }>(ctx, `
    SELECT count(*) AS snapshots,
      count(DISTINCT symbol) AS symbols,
      max(fetched_at) AS latest_fetched_at
    FROM option_chain_snapshots`);

  const annotations = await one<{
    annotations: number;
    symbols: number;
    latest_date: string | null;
    latest_updated_at: number | null;
  }>(ctx, `
    SELECT count(*) AS annotations,
      count(DISTINCT symbol) AS symbols,
      max(date) AS latest_date,
      max(updated_at) AS latest_updated_at
    FROM chart_annotations`);

  const portfolioTransactions = n(portfolio.transactions);
  const forecastCount = n(forecast.forecasts);
  const evaluatedForecasts = n(forecast.evaluated);
  const pendingForecasts = n(forecast.pending);
  const dueForecasts = n(forecast.due_pending);
  const optionSnapshots = n(options.snapshots);
  const annotationCount = n(annotations.annotations);

  const loops: EmptyLoop[] = [
    loop({
      key: "portfolio-ledger",
      labelKo: "포트폴리오 원장·평가",
      status: portfolioTransactions > 0 ? "active" : "waiting_input",
      recordCount: portfolioTransactions,
      evidenceKo:
        `거래 기록 ${ko(portfolioTransactions)}건 · 종목 ${ko(n(portfolio.symbols))}개`
        + ` · 순보유 종목 ${ko(n(portfolio.holdings))}개`
        + ` · 최신 거래일 ${dateKo(portfolio.latest_trade_date)}`,
      reasonKo: portfolioTransactions > 0
        ? "실제 거래 기록이 있어 보유·현금·손익을 원장에서 파생합니다."
        : "실보유가 입력되지 않았습니다. 계좌 연동이 없어 보유·현금·손익을 만들 근거가 없습니다.",
      activationKo: portfolioTransactions > 0
        ? "거래를 계속 기록하면 평가가 같은 원장에서 갱신됩니다."
        : "사용자가 입금·매수 등 실제 거래를 1건 이상 기록하면 즉시 가동됩니다. 예시 보유는 만들지 않습니다.",
      surfaceKo: "워크스페이스 · 포트폴리오 원장",
    }),
    loop({
      key: "forecast-failure-loop",
      labelKo: "연구 예측·평가·실패 기억",
      status: evaluatedForecasts > 0
        ? "active"
        : forecastCount > 0
          ? "waiting_evaluation"
          : "waiting_input",
      recordCount: forecastCount,
      evidenceKo:
        `전망 ${ko(forecastCount)}건 (평가 완료 ${ko(evaluatedForecasts)}건`
        + ` · 평가 대기 ${ko(pendingForecasts)}건 · 기한 경과 ${ko(dueForecasts)}건)`
        + ` · 가설 ${ko(n(forecast.hypotheses))}건`
        + ` (검증 중 ${ko(n(forecast.testing_hypotheses))}건`
        + ` · 결론 기록 ${ko(n(forecast.concluded_hypotheses))}건`
        + ` · 실패 원인 ${ko(n(forecast.failure_causes))}건)`
        + ` · 경험 기록 ${ko(n(forecast.experience))}건`
        + ` (실패 계열 ${ko(n(forecast.failure_experience))}건)`
        + ` · 최신 전망 ${instantKo(forecast.latest_created_at)}`
        + ` · 최신 평가 ${instantKo(forecast.latest_evaluated_at)}`,
      reasonKo: evaluatedForecasts > 0
        ? "실제값 평가가 기록돼 예측 오차를 계산할 수 있습니다. 자동 전망 생성이나 정기 평가는 연결하지 않았고, 기록은 수동입니다."
        : forecastCount > 0
          ? "전망은 고정됐지만 실제값 평가가 아직 없어 오차와 실패 원인을 확정할 수 없습니다."
          : "동결 연구층의 전망 원장에 기록된 예측이 없습니다. 가설·경험 기록만으로 예측 평가 루프가 돈 것으로 세지 않습니다.",
      activationKo: evaluatedForecasts > 0
        ? "새 전망을 사전에 고정하고 기한 뒤 실제값과 실패 원인을 기록할 때만 루프가 이어집니다."
        : forecastCount > 0
          ? "기한이 지난 전망부터 실제값을 한 번 기록하고, 빗나간 경우 대안 설명과 실패 원인을 남기면 평가 루프가 닫힙니다."
          : "검증 가능한 전망을 대상·기한·예측값·근거·데이터 빈티지와 함께 사전 기록해야 시작됩니다. 사후 전망은 만들지 않습니다.",
      surfaceKo: "연구 아카이브 · 가설/전망 원장",
    }),
    loop({
      key: "option-chain",
      labelKo: "옵션 체인 수집",
      status: "unavailable_source",
      recordCount: optionSnapshots,
      evidenceKo:
        `저장 스냅샷 ${ko(optionSnapshots)}건 · 종목 ${ko(n(options.symbols))}개`
        + ` · 최신 수집 ${instantKo(options.latest_fetched_at)}`,
      reasonKo:
        "검증된 무료 공식 옵션체인 출처가 없습니다. Nasdaq 공식 체인은 유료 계정이 필요하고 공개 경로는 이 환경에서 시간 초과되며, CBOE 지연 호가는 차단됐습니다.",
      activationKo:
        "무료 공식 출처가 실측으로 확인되거나 유료 출처 사용이 승인될 때만 수집을 켭니다. 그전까지 입력 기반 블랙–숄즈·IV 계산기만 사용합니다.",
      surfaceKo: "파생·채권 계산기 · 컨센서스/옵션 상태",
    }),
    loop({
      key: "futures-implied-policy",
      labelKo: "선물 내재 정책경로",
      status: "unavailable_source",
      recordCount: 0,
      evidenceKo:
        "저장된 연방기금 선물 시세와 내재 확률 0건 · 수집 경로 없음",
      reasonKo:
        "이 실행 환경에서 CME 선물 시세에 닿지 못해 회의별 내재 확률을 만들 수 없습니다. 국채-정책금리 스프레드는 대리 지표일 뿐 선물 내재 경로가 아닙니다.",
      activationKo:
        "무료 공식 선물 시세 경로가 실측으로 확인될 때만 착수합니다. 그전까지 스프레드를 확률로 환산하지 않습니다.",
      surfaceKo: "워크스페이스 · 정책·유동성",
    }),
    loop({
      key: "chart-annotations",
      labelKo: "차트 주석",
      status: annotationCount > 0 ? "active" : "available_unused",
      recordCount: annotationCount,
      evidenceKo:
        `주석 ${ko(annotationCount)}건 · 종목 ${ko(n(annotations.symbols))}개`
        + ` · 최신 주석일 ${dateKo(annotations.latest_date)}`
        + ` · 최신 저장 ${instantKo(annotations.latest_updated_at)}`,
      reasonKo: annotationCount > 0
        ? "사용자 주석이 저장돼 종목 차트 기준점으로 다시 볼 수 있습니다."
        : "입력·저장·삭제 기능은 유지하지만 아직 사용 기록이 없습니다. 자동 주석은 만들지 않습니다.",
      activationKo: annotationCount > 0
        ? "필요한 기준점만 날짜·라벨·메모로 계속 추가합니다."
        : "실적 발표일이나 매수 시점처럼 다시 볼 기준점이 생길 때 종목 화면에서 추가합니다.",
      surfaceKo: "종목 차트 · 차트 주석",
    }),
  ];

  return {
    measuredAt: new Date().toISOString(),
    loops,
    summary: {
      total: loops.length,
      active: loops.filter((item) => item.status === "active").length,
      waiting: loops.filter((item) =>
        item.status === "waiting_input"
        || item.status === "waiting_evaluation").length,
      unavailable: loops.filter((item) =>
        item.status === "unavailable_source").length,
      availableUnused: loops.filter((item) =>
        item.status === "available_unused").length,
      dueForecasts,
    },
    noteKo:
      "빈 루프를 완성으로 세지 않습니다. 실제 기록이 생기면 상태가 자동으로 바뀌고, 출처나 사용자 입력이 없는 항목은 사유와 가동 조건을 그대로 공개합니다.",
  };
}

const emptyLoopSchema = z.object({
  key: z.string(),
  labelKo: z.string(),
  status: z.enum([
    "active",
    "waiting_input",
    "waiting_evaluation",
    "available_unused",
    "unavailable_source",
  ]),
  statusLabelKo: z.string(),
  recordCount: z.number(),
  evidenceKo: z.string(),
  reasonKo: z.string(),
  activationKo: z.string(),
  surfaceKo: z.string(),
});

export function createEmptyLoopActions() {
  return {
    getEmptyLoopStatus: defineAction({
      description:
        "Classifies the stage-5 empty loops from stored records: portfolio ledger, forecast/evaluation/failure memory, option-chain collection, futures-implied policy path, and chart annotations. Each loop reports active, waiting, available-unused, or unavailable-source status with record counts, the reason, and the activation condition. Read-only; it seeds no holdings, forecasts, annotations, chains, or futures prices and does not expand the frozen research layer.",
      request: z.object({}),
      response: z.object({
        measuredAt: z.string(),
        loops: z.array(emptyLoopSchema),
        summary: z.object({
          total: z.number(),
          active: z.number(),
          waiting: z.number(),
          unavailable: z.number(),
          availableUnused: z.number(),
          dueForecasts: z.number(),
        }),
        noteKo: z.string(),
      }),
      async handler(ctx) {
        return loadEmptyLoopStatus(ctx);
      },
    }),
  };
}
