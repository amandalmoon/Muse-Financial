// Stage 1 of the completeness/deepening plan (2026-12-24):
// domain x grade completeness matrix, published on the operations
// screen so gaps cannot hide behind a pass verdict.
//
// Population: listed common stocks + ADRs (the graded universe).
// Effective grade = confirmed grade when computed, else the
// provisional screener grade, else unclassified; confirmed vs
// provisional counts are reported separately so a provisional grade
// is never presented as confirmed. Coverage means "stored rows
// exist for this security in this domain" — for corporate actions
// and insider trades, absence can also mean no event occurred in
// the collected scope, so those cells are labeled as record-holding
// rates, not proof of missing data. Freshness counts securities
// whose latest stored date is inside the domain threshold; the
// threshold and the null-ratio definition are stated per domain.
// Read-only aggregates over stored rows; nothing is written.
import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { sql } from "drizzle-orm";
import * as schema from "./schema";

export const GRADE_KEYS = ["core", "extended", "watch", "excluded", "unclassified"] as const;
export const GRADE_LABELS_KO: Record<string, string> = {
  core: "핵심급", extended: "확장급", watch: "관찰급",
  excluded: "제외급", unclassified: "미분류",
};

interface CellRow {
  grade: string;
  population: number;
  covered: number;
  fresh: number;
  rows: number;
  latest: string | null;
  null_num: number;
  null_den: number;
  extra: number;
  extra2?: number;
}

interface DomainDef {
  key: string;
  labelKo: string;
  definitionKo: string;
  freshLabelKo: string;
  nullLabelKo: string;
  query: string;
  detailKo: (cell: CellRow) => string;
}

// Effective-grade population. Inventory columns maintained at
// collection time (price_rows / financial_fact_count / latest
// dates) keep the two multi-million-row domains off full scans.
const POP = `
  WITH pop AS (
    SELECT symbol, security_id,
      COALESCE(grade, provisional_grade, 'unclassified') AS grade,
      price_rows, price_last_date, price_backfilled_at, price_error,
      financial_fact_count, financial_latest_filed, financial_error,
      market_cap, market_cap_source, screener_at,
      shares_outstanding, shares_filed, shares_error
    FROM universe_members
    WHERE listed = 1 AND security_type IN ('common', 'adr')
  )`;

const DOMAINS: DomainDef[] = [
  {
    key: "daily-bars",
    labelKo: "일봉",
    definitionKo: "저장 일봉 행이 있는 종목 비율 (유니버스 인벤토리 기준). 소급 완료는 별도 표기",
    freshLabelKo: "최신 일봉 7일 이내",
    nullLabelKo: "가격 수집 오류 기록 종목 비율",
    query: `${POP}
      SELECT grade, count(*) AS population,
        sum(CASE WHEN price_rows > 0 THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN price_last_date >= date('now', '-7 days') THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(price_rows), 0) AS rows,
        max(price_last_date) AS latest,
        sum(CASE WHEN price_error IS NOT NULL THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        sum(CASE WHEN price_backfilled_at IS NOT NULL THEN 1 ELSE 0 END) AS extra
      FROM pop GROUP BY grade`,
    detailKo: (c) => `소급 완료 ${Number(c.extra).toLocaleString("ko-KR")}종목`,
  },
  {
    key: "adjusted-prices",
    labelKo: "조정주가",
    definitionKo: "제공처 공표 조정종가가 저장된 종목 비율. 가격수익과 총수익 구분의 재료",
    freshLabelKo: "최신 조정주가 30일 이내",
    nullLabelKo: "종가 결측 행 비율",
    query: `${POP},
      agg AS (
        SELECT symbol, count(*) AS rows, max(date) AS latest,
          sum(CASE WHEN close IS NULL THEN 1 ELSE 0 END) AS null_rows
        FROM adjusted_prices GROUP BY symbol
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN a.symbol IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN a.latest >= date('now', '-30 days') THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        max(a.latest) AS latest,
        coalesce(sum(a.null_rows), 0) AS null_num,
        coalesce(sum(a.rows), 0) AS null_den,
        0 AS extra
      FROM pop p LEFT JOIN agg a ON a.symbol = p.symbol
      GROUP BY p.grade`,
    detailKo: () => "",
  },
  {
    key: "corporate-actions",
    labelKo: "기업행동",
    definitionKo: "배당·분할 기록 보유 종목 비율. 무배당 종목은 기록이 없는 것이 정상일 수 있어 결측으로 단정하지 않음",
    freshLabelKo: "최근 행동일 400일 이내",
    nullLabelKo: "금액·비율 모두 결측인 행 비율",
    query: `${POP},
      agg AS (
        SELECT symbol, count(*) AS rows, max(event_date) AS latest,
          sum(CASE WHEN amount IS NULL AND ratio IS NULL THEN 1 ELSE 0 END) AS null_rows
        FROM corporate_actions GROUP BY symbol
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN a.symbol IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN a.latest >= date('now', '-400 days') THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        max(a.latest) AS latest,
        coalesce(sum(a.null_rows), 0) AS null_num,
        coalesce(sum(a.rows), 0) AS null_den,
        0 AS extra
      FROM pop p LEFT JOIN agg a ON a.symbol = p.symbol
      GROUP BY p.grade`,
    detailKo: () => "",
  },
  {
    key: "financials",
    labelKo: "재무 (SEC XBRL)",
    definitionKo: "저장 XBRL 사실이 있는 종목 비율 (유니버스 인벤토리 기준)",
    freshLabelKo: "최신 공시일 200일 이내",
    nullLabelKo: "재무 수집 오류 기록 종목 비율",
    query: `${POP}
      SELECT grade, count(*) AS population,
        sum(CASE WHEN financial_fact_count > 0 THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN financial_latest_filed >= date('now', '-200 days') THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(financial_fact_count), 0) AS rows,
        max(financial_latest_filed) AS latest,
        sum(CASE WHEN financial_error IS NOT NULL THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        0 AS extra
      FROM pop GROUP BY grade`,
    detailKo: () => "",
  },
  {
    key: "consensus",
    labelKo: "컨센서스",
    definitionKo: "실적 컨센서스 스냅샷이 있는 종목 비율 (무료 실적 일정 범위)",
    freshLabelKo: "최신 스냅샷 30일 이내",
    nullLabelKo: "EPS·매출 추정 모두 결측인 행 비율",
    query: `${POP},
      agg AS (
        SELECT symbol, count(*) AS rows, max(as_of) AS latest_ms,
          sum(CASE WHEN eps_estimate IS NULL AND revenue_estimate IS NULL THEN 1 ELSE 0 END) AS null_rows
        FROM consensus_snapshots GROUP BY symbol
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN a.symbol IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN a.latest_ms >= (julianday('now') - 2440587.5) * 86400000 - 30 * 86400000 THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        CASE WHEN max(a.latest_ms) IS NULL THEN NULL
             ELSE date(max(a.latest_ms) / 1000, 'unixepoch') END AS latest,
        coalesce(sum(a.null_rows), 0) AS null_num,
        coalesce(sum(a.rows), 0) AS null_den,
        (SELECT count(*) FROM consensus_collection_state s
          JOIN pop q ON q.symbol = s.symbol WHERE q.grade = p.grade) AS extra,
        (SELECT count(*) FROM consensus_collection_state s
          JOIN pop q ON q.symbol = s.symbol
          WHERE q.grade = p.grade AND s.last_seen_at IS NOT NULL) AS extra2
      FROM pop p LEFT JOIN agg a ON a.symbol = p.symbol
      GROUP BY p.grade`,
    detailKo: (cell) =>
      `순환 요청 ${Number(cell.extra ?? 0).toLocaleString("ko-KR")}종목 · 일정 확인 ${Number(cell.extra2 ?? 0).toLocaleString("ko-KR")}종목 (추정치가 없어도 확인으로 기록)`,
  },
  {
    key: "insider",
    labelKo: "내부자 거래 (Form 4)",
    definitionKo: "Form 4 거래 기록 보유 종목 비율. 핵심·확장급 순환 확인 완료 종목은 별도 표기하며, 거래가 없으면 기록이 비어 있는 것이 정상일 수 있음",
    freshLabelKo: "최근 거래일 180일 이내",
    nullLabelKo: "가격 결측 행 비율",
    query: `${POP},
      agg AS (
        SELECT symbol, count(*) AS rows, max(transaction_date) AS latest,
          sum(CASE WHEN price IS NULL THEN 1 ELSE 0 END) AS null_rows
        FROM insider_transactions GROUP BY symbol
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN a.symbol IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN a.latest >= date('now', '-180 days') THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        max(a.latest) AS latest,
        coalesce(sum(a.null_rows), 0) AS null_num,
        coalesce(sum(a.rows), 0) AS null_den,
        (SELECT count(*) FROM insider_collection_state s
          JOIN pop q ON q.symbol = s.symbol
          WHERE q.grade = p.grade
            AND s.last_checked_at >= (julianday('now') - 2440587.5) * 86400000 - 21 * 86400000) AS extra
      FROM pop p LEFT JOIN agg a ON a.symbol = p.symbol
      GROUP BY p.grade`,
    detailKo: (cell) =>
      `21일 내 확인 완료 ${Number(cell.extra ?? 0).toLocaleString("ko-KR")}종목 (기록 없음과 미확인을 구분)`,
  },
  {
    key: "cusip-13f",
    labelKo: "13F CUSIP 확정 연결",
    definitionKo: "SEC FTD 증거로 CUSIP이 확정된 종목 비율. 이름 매칭 후보는 확정으로 세지 않음",
    freshLabelKo: "확정 연결 자체 (날짜 기준 없음)",
    nullLabelKo: "미확정 종목 비율",
    query: `${POP},
      agg AS (
        SELECT security_id, count(*) AS rows, max(report_period) AS latest
        FROM institutional_holdings
        WHERE security_id IS NOT NULL GROUP BY security_id
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN s.cusip IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN s.cusip IS NOT NULL THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        max(a.latest) AS latest,
        sum(CASE WHEN s.cusip IS NULL THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        0 AS extra
      FROM pop p
      LEFT JOIN securities s ON s.security_id = p.security_id
      LEFT JOIN agg a ON a.security_id = p.security_id
      GROUP BY p.grade`,
    detailKo: () => "행수는 확정 연결된 13F 보유 행",
  },
  {
    key: "news-tags",
    labelKo: "뉴스 티커 태그",
    definitionKo: "뉴스 태그가 붙은 종목 비율. 기사 기준 커버리지와 검토 큐는 뉴스 화면 별도 표기. 단일 문자·일반 단어 티커는 명시 표기 없이는 붙이지 않음",
    freshLabelKo: "최근 태그 90일 이내",
    nullLabelKo: "태그 없는 종목 비율",
    query: `${POP},
      agg AS (
        SELECT ticker AS symbol, count(*) AS rows, max(created_at) AS latest_ms
        FROM news_ticker_tags GROUP BY ticker
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN a.symbol IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN a.latest_ms >= (julianday('now') - 2440587.5) * 86400000 - 90 * 86400000 THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        CASE WHEN max(a.latest_ms) IS NULL THEN NULL
             ELSE date(max(a.latest_ms) / 1000, 'unixepoch') END AS latest,
        sum(CASE WHEN a.symbol IS NULL THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        0 AS extra
      FROM pop p LEFT JOIN agg a ON a.symbol = p.symbol
      GROUP BY p.grade`,
    detailKo: () => "",
  },
  {
    key: "congress-ptr",
    labelKo: "의원 PTR 거래",
    definitionKo: "하원 PTR 파싱 거래 기록이 있는 종목 비율. 거래가 없으면 비어 있는 것이 정상일 수 있어 결측률로 단정하지 않음",
    freshLabelKo: "최근 거래일 180일 이내",
    nullLabelKo: "PTR 거래 기록 없는 종목 비율",
    query: `${POP},
      agg AS (
        SELECT ticker AS symbol, count(*) AS rows,
          max(CASE WHEN transaction_date <= date('now')
            THEN transaction_date END) AS latest
        FROM congress_ptr_transactions
        WHERE ticker IS NOT NULL GROUP BY ticker
      )
      SELECT p.grade, count(*) AS population,
        sum(CASE WHEN a.symbol IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN a.latest >= date('now', '-180 days') THEN 1 ELSE 0 END) AS fresh,
        coalesce(sum(a.rows), 0) AS rows,
        max(a.latest) AS latest,
        sum(CASE WHEN a.symbol IS NULL THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        (SELECT count(*) FROM congress_ptr_parse_state
          WHERE status = 'parsed') AS extra,
        (SELECT count(*) FROM congress_ptr_parse_state
          WHERE status IN ('no_text', 'failed')) AS extra2
      FROM pop p LEFT JOIN agg a ON a.symbol = p.symbol
      GROUP BY p.grade`,
    detailKo: (cell) =>
      `전체 공시 파싱 완료 ${Number(cell.extra ?? 0).toLocaleString("ko-KR")}건 · 텍스트 없음/실패 ${Number(cell.extra2 ?? 0).toLocaleString("ko-KR")}건 (금액은 공시 구간)`,
  },
  {
    key: "market-cap",
    labelKo: "시가총액",
    definitionKo: "유효 시가총액이 있는 종목 비율. Nasdaq 벤더값과 주식수×가격 파생값을 구분하고, 4단계부터 관측일 단위 이력으로 누적",
    freshLabelKo: "스크리너 관측 14일 이내",
    nullLabelKo: "시가총액 결측 종목 비율",
    query: `${POP}
      SELECT grade, count(*) AS population,
        sum(CASE WHEN market_cap IS NOT NULL AND market_cap > 0 THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN market_cap IS NOT NULL AND market_cap > 0 AND screener_at >= (julianday('now') - 2440587.5) * 86400000 - 14 * 86400000 THEN 1 ELSE 0 END) AS fresh,
        sum(CASE WHEN market_cap IS NOT NULL AND market_cap > 0 THEN 1 ELSE 0 END) AS rows,
        CASE WHEN max(screener_at) IS NULL THEN NULL
             ELSE date(max(screener_at) / 1000, 'unixepoch') END AS latest,
        sum(CASE WHEN market_cap IS NULL OR market_cap <= 0 THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        sum(CASE WHEN market_cap_source = 'shares_x_price' THEN 1 ELSE 0 END) AS extra
      FROM pop GROUP BY grade`,
    detailKo: (c) => `파생(주식수×가격) ${Number(c.extra).toLocaleString("ko-KR")}종목`,
  },
  {
    key: "shares-outstanding",
    labelKo: "발행주식수 (SEC 확인분)",
    definitionKo: "SEC 공시로 주식수를 확인한 종목 비율. 시총 결측 종목 보완에 더해 핵심·확장급은 순환 수집으로 채우고 구간 이력으로 누적(4단계)",
    freshLabelKo: "주식수 공시일 400일 이내",
    nullLabelKo: "미확인 사유 기록 종목 비율",
    query: `${POP}
      SELECT grade, count(*) AS population,
        sum(CASE WHEN shares_outstanding IS NOT NULL THEN 1 ELSE 0 END) AS covered,
        sum(CASE WHEN shares_outstanding IS NOT NULL AND shares_filed >= date('now', '-400 days') THEN 1 ELSE 0 END) AS fresh,
        sum(CASE WHEN shares_outstanding IS NOT NULL THEN 1 ELSE 0 END) AS rows,
        max(shares_filed) AS latest,
        sum(CASE WHEN shares_error IS NOT NULL THEN 1 ELSE 0 END) AS null_num,
        count(*) AS null_den,
        0 AS extra
      FROM pop GROUP BY grade`,
    detailKo: () => "",
  },
];

const cellSchema = z.object({
  grade: z.string(),
  gradeLabelKo: z.string(),
  population: z.number(),
  covered: z.number(),
  coveragePct: z.number(),
  fresh: z.number(),
  freshPctOfCovered: z.number().nullable(),
  rows: z.number(),
  latestDate: z.string().nullable(),
  nullPct: z.number().nullable(),
  detailKo: z.string(),
});

function toCell(grade: string, row: CellRow | undefined, detailKo: string) {
  const population = Number(row?.population ?? 0);
  const covered = Number(row?.covered ?? 0);
  const fresh = Number(row?.fresh ?? 0);
  const nullDen = Number(row?.null_den ?? 0);
  return {
    grade,
    gradeLabelKo: GRADE_LABELS_KO[grade] ?? grade,
    population,
    covered,
    coveragePct: population > 0 ? (covered / population) * 100 : 0,
    fresh,
    freshPctOfCovered: covered > 0 ? (fresh / covered) * 100 : null,
    rows: Number(row?.rows ?? 0),
    latestDate: row?.latest ?? null,
    nullPct: nullDen > 0 ? (Number(row?.null_num ?? 0) / nullDen) * 100 : null,
    detailKo,
  };
}

async function scalar(ctx: Ctx, query: string): Promise<number> {
  const rows = await ctx.db<typeof schema>()
    .all<{ n: number | null }>(sql.raw(query));
  return Number(rows[0]?.n ?? 0);
}


// Price-source comparison with cause decomposition (2026-12-24
// follow-up). The raw mean absolute difference mixes two unlike
// things: Yahoo chart closes are split-adjusted for the whole
// history while Nasdaq closes are as-traded, so every pre-split
// date of a split stock differs by the split factor — a known
// adjustment-convention difference, not a data error. Pairs over
// 1% are therefore classified, in priority order:
//   splitFactor  ratio y/n matches (within 0.5%) the cumulative
//                stored split factor after the pair date, or a
//                common split factor. Mere existence of a split
//                record is NOT counted as an explanation: the
//                first decomposition showed most >1% pairs are
//                small persistent per-symbol offsets (ADRs etc.),
//                not split-factor jumps.
//   persistentOffset  the symbol's pairs are >50% over 1% with a
//                consistent sign — a systematic convention
//                difference (adjustment/ADR ratio), labeled as
//                such without asserting which side is right
//   lowPrice     Nasdaq close < $1 (1-cent rounding alone is >1%)
//   recentUnexplained     last 90 days, none of the above
//   historicalUnexplained older, none of the above (kept visible;
//                split records only cover collected symbols)
// cleanMeanAbsPct is the mean over pairs within 1% — the figure
// that actually measures same-convention agreement. Unexplained
// buckets are never relabeled as explained.
const SPLIT_FACTORS = [
  0.05, 0.1, 0.125, 0.2, 0.25, 1 / 3, 0.4, 0.5, 2 / 3,
  1.5, 2, 2.5, 3, 4, 5, 6, 8, 10, 20,
];
const SPLIT_RATIO_SQL = SPLIT_FACTORS
  .map((f) => `abs(ratio - ${f}) / ${f} < 0.005`).join(" OR ");

export interface PriceSourceComparison {
  pairs: number; symbols: number;
  fromDate: string | null; toDate: string | null;
  meanAbsPct: number | null; meanSignedPct: number | null;
  maxAbsPct: number | null; cleanMeanAbsPct: number | null;
  exact: number; within001: number; within01: number;
  within1: number; over1: number;
  over1SplitFactor: number; over1PersistentOffset: number;
  over1LowPrice: number; over1RecentUnexplained: number;
  over1HistoricalUnexplained: number;
  recentPairs: number; recentOver1: number;
  topSymbols: Array<{
    symbol: string; pairs: number; over1: number;
    maxAbsPct: number; latestDate: string;
    hasSplitRecord: boolean;
  }>;
  sourceRows: Array<{ source: string; rows: number; symbols: number; latest: string | null }>;
  noteKo: string;
}

const PAIR_JOIN = `
  FROM price_history n -- raw-count: source comparison
  JOIN adjusted_prices y
    ON y.symbol = n.symbol AND y.date = n.date
    AND y.source = 'yahoo-chart' AND y.close IS NOT NULL
  WHERE n.source = 'nasdaq' AND n.close > 0`;

export async function loadPriceSourceComparison(
  ctx: Ctx,
): Promise<PriceSourceComparison> {
  const db = ctx.db<typeof schema>();
  const rows = await db.all<Record<string, number | string | null>>(sql.raw(`
    WITH symbol_stats AS (
      SELECT n.symbol, count(*) AS pairs,
        sum(CASE WHEN abs((y.close - n.close) / n.close * 100) > 1
          THEN 1 ELSE 0 END) AS over1,
        sum(CASE WHEN abs((y.close - n.close) / n.close * 100) > 1
          THEN CASE WHEN y.close > n.close THEN 1 ELSE -1 END
          ELSE 0 END) AS sign_sum
      ${PAIR_JOIN}
      GROUP BY n.symbol
    )
    SELECT count(*) AS pairs, count(DISTINCT symbol) AS symbols,
      min(date) AS from_date, max(date) AS to_date,
      avg(absdiff) AS mean_abs, avg(signed) AS mean_signed,
      max(absdiff) AS max_abs,
      avg(CASE WHEN absdiff <= 1 THEN absdiff END) AS clean_mean,
      sum(CASE WHEN yclose = nclose THEN 1 ELSE 0 END) AS exact,
      sum(CASE WHEN absdiff <= 0.01 THEN 1 ELSE 0 END) AS within001,
      sum(CASE WHEN absdiff <= 0.1 THEN 1 ELSE 0 END) AS within01,
      sum(CASE WHEN absdiff <= 1 THEN 1 ELSE 0 END) AS within1,
      sum(CASE WHEN absdiff > 1 THEN 1 ELSE 0 END) AS over1,
      sum(CASE WHEN bucket = 'splitFactor' THEN 1 ELSE 0 END) AS b_split_factor,
      sum(CASE WHEN bucket = 'persistentOffset' THEN 1 ELSE 0 END) AS b_persistent_offset,
      sum(CASE WHEN bucket = 'lowPrice' THEN 1 ELSE 0 END) AS b_low_price,
      sum(CASE WHEN bucket = 'recentUnexplained' THEN 1 ELSE 0 END) AS b_recent_unexplained,
      sum(CASE WHEN bucket = 'historicalUnexplained' THEN 1 ELSE 0 END) AS b_historical_unexplained,
      sum(CASE WHEN date >= date('now', '-90 days') THEN 1 ELSE 0 END) AS recent_pairs,
      sum(CASE WHEN date >= date('now', '-90 days') AND absdiff > 1 THEN 1 ELSE 0 END) AS recent_over1
    FROM (
      SELECT n.symbol, n.date, n.close AS nclose, y.close AS yclose,
        (y.close - n.close) / n.close * 100 AS signed,
        abs((y.close - n.close) / n.close * 100) AS absdiff,
        CASE
          WHEN abs((y.close - n.close) / n.close * 100) <= 1 THEN 'within'
          WHEN (
            SELECT CASE WHEN count(*) = 0 THEN 0
              WHEN abs((y.close / n.close) - 1.0 / exp(sum(ln(ca.ratio))))
                     / (1.0 / exp(sum(ln(ca.ratio)))) < 0.005 THEN 1
              WHEN abs((y.close / n.close) - exp(sum(ln(ca.ratio))))
                     / exp(sum(ln(ca.ratio))) < 0.005 THEN 1
              ELSE 0 END
            FROM corporate_actions ca
            WHERE ca.symbol = n.symbol AND ca.action_type = 'split'
              AND ca.event_date > n.date AND ca.ratio > 0
          ) = 1 THEN 'splitFactor'
          WHEN ${SPLIT_RATIO_SQL.replaceAll("ratio", "(y.close / n.close)")}
            THEN 'splitFactor'
          WHEN EXISTS (SELECT 1 FROM symbol_stats ss
            WHERE ss.symbol = n.symbol
              AND ss.over1 * 2 > ss.pairs
              AND abs(ss.sign_sum) = ss.over1) THEN 'persistentOffset'
          WHEN n.close < 1 THEN 'lowPrice'
          WHEN n.date >= date('now', '-90 days') THEN 'recentUnexplained'
          ELSE 'historicalUnexplained'
        END AS bucket
      ${PAIR_JOIN}
    )`));
  const cmp = rows[0];
  const num = (key: string) => Number(cmp?.[key] ?? 0);
  const numOrNull = (key: string) =>
    cmp?.[key] === null || cmp?.[key] === undefined ? null : Number(cmp[key]);
  const topRows = await db.all<{
    symbol: string; pairs: number; over1: number;
    max_abs: number; latest: string; has_split: number;
  }>(sql.raw(`
    SELECT n.symbol, count(*) AS pairs,
      sum(CASE WHEN abs((y.close - n.close) / n.close * 100) > 1 THEN 1 ELSE 0 END) AS over1,
      max(abs((y.close - n.close) / n.close * 100)) AS max_abs,
      max(n.date) AS latest,
      EXISTS (SELECT 1 FROM corporate_actions ca
        WHERE ca.symbol = n.symbol AND ca.action_type = 'split') AS has_split
    ${PAIR_JOIN}
    GROUP BY n.symbol HAVING over1 > 0
    ORDER BY over1 DESC LIMIT 10`));
  const sourceRows = await db.all<{
    source: string; rows: number; symbols: number; latest: string | null;
  }>(sql.raw(`
    SELECT source, count(*) AS rows, count(DISTINCT symbol) AS symbols,
      max(date) AS latest
    FROM price_history GROUP BY source -- raw-count: source comparison
    ORDER BY rows DESC`));
  return {
    pairs: num("pairs"), symbols: num("symbols"),
    fromDate: (cmp?.from_date as string | null) ?? null,
    toDate: (cmp?.to_date as string | null) ?? null,
    meanAbsPct: numOrNull("mean_abs"),
    meanSignedPct: numOrNull("mean_signed"),
    maxAbsPct: numOrNull("max_abs"),
    cleanMeanAbsPct: numOrNull("clean_mean"),
    exact: num("exact"), within001: num("within001"),
    within01: num("within01"), within1: num("within1"),
    over1: num("over1"),
    over1SplitFactor: num("b_split_factor"),
    over1PersistentOffset: num("b_persistent_offset"),
    over1LowPrice: num("b_low_price"),
    over1RecentUnexplained: num("b_recent_unexplained"),
    over1HistoricalUnexplained: num("b_historical_unexplained"),
    recentPairs: num("recent_pairs"), recentOver1: num("recent_over1"),
    topSymbols: topRows.map((r) => ({
      symbol: r.symbol, pairs: Number(r.pairs), over1: Number(r.over1),
      maxAbsPct: Number(r.max_abs), latestDate: r.latest,
      hasSplitRecord: Number(r.has_split) > 0,
    })),
    sourceRows: sourceRows.map((r) => ({
      source: r.source, rows: Number(r.rows),
      symbols: Number(r.symbols), latest: r.latest,
    })),
    noteKo: "Yahoo 보완 일봉은 Nasdaq이 덮지 않은 날짜만 채우므로 일봉끼리 겹치는 쌍은 구조적으로 없습니다. 대신 조정주가 수집 때 함께 저장된 Yahoo chart 종가와 같은 종목·날짜의 Nasdaq 공식 종가를 대조합니다. Yahoo 종가는 전 구간 분할 조정, Nasdaq 종가는 거래 당시 가격이라 분할 이전 날짜는 분할 비율만큼 차이 나는 것이 조정 방식 차이입니다. 1% 초과 쌍은 누적 분할 비율과 실제로 일치하는 것, 종목 단위로 지속되는 체계적 오프셋(조정 방식·ADR 비율 등), 저가 반올림, 설명되지 않는 것(최근 90일/과거)으로 나눠 표시하고, 분할 기록이 있다는 사실만으로 설명된 것으로 세지 않으며, 설명되지 않은 쌍을 설명된 것으로 바꾸지 않습니다. 정본 읽기는 출처 우선순위(Nasdaq > Yahoo > finance)를 따릅니다.",
  };
}

export function createCompletenessActions() {
  return {
    getCompletenessMatrix: defineAction({
      description:
        "Returns the domain-by-grade completeness matrix over the listed common-stock/ADR universe (daily bars, adjusted prices, corporate actions, SEC financials, consensus, insider trades, 13F CUSIP confirmation, news ticker tags, House PTR transactions, market cap, shares outstanding): coverage, freshness, row counts, latest dates and null ratios per grade, plus Nasdaq-vs-Yahoo same-day close comparison statistics and coverage-audit key classification. Read-only aggregates over stored rows.",
      request: z.object({}),
      response: z.object({
        measuredAt: z.string(),
        population: z.number(),
        gradePopulation: z.array(z.object({
          grade: z.string(), gradeLabelKo: z.string(), count: z.number(),
          confirmed: z.number(), provisionalOnly: z.number(),
        })),
        domains: z.array(z.object({
          key: z.string(), labelKo: z.string(), definitionKo: z.string(),
          freshLabelKo: z.string(), nullLabelKo: z.string(),
          cells: z.array(cellSchema),
          total: cellSchema,
        })),
        // Rotation progress with an observed-rate ETA: done/total
        // for the rotating scope, symbols touched in the last
        // 24h/7d from the collection-state timestamps, and an ETA
        // derived only from that observed throughput (null when no
        // throughput has been observed yet — never a design guess).
        rotation: z.array(z.object({
          key: z.string(), labelKo: z.string(), scopeKo: z.string(),
          done: z.number(), total: z.number(), remaining: z.number(),
          pct: z.number(),
          touched24h: z.number(), touched7d: z.number(),
          perDay: z.number().nullable(),
          etaDays: z.number().nullable(),
          etaKo: z.string(), noteKo: z.string(),
        })),
        priceSourceComparison: z.object({
          pairs: z.number(), symbols: z.number(),
          fromDate: z.string().nullable(), toDate: z.string().nullable(),
          meanAbsPct: z.number().nullable(), meanSignedPct: z.number().nullable(),
          maxAbsPct: z.number().nullable(),
          exact: z.number(), within001: z.number(), within01: z.number(),
          within1: z.number(), over1: z.number(),
          cleanMeanAbsPct: z.number().nullable(),
          over1SplitFactor: z.number(), over1PersistentOffset: z.number(),
          over1LowPrice: z.number(), over1RecentUnexplained: z.number(),
          over1HistoricalUnexplained: z.number(),
          recentPairs: z.number(), recentOver1: z.number(),
          topSymbols: z.array(z.object({
            symbol: z.string(), pairs: z.number(), over1: z.number(),
            maxAbsPct: z.number(), latestDate: z.string(),
            hasSplitRecord: z.boolean(),
          })),
          sourceRows: z.array(z.object({ source: z.string(), rows: z.number(), symbols: z.number(), latest: z.string().nullable() })),
          noteKo: z.string(),
        }),
        coverageAudit: z.object({
          total: z.number(), indicatorMatched: z.number(),
          priceRows: z.number(), otherOrphans: z.number(),
          latestAuditedAt: z.string().nullable(), noteKo: z.string(),
        }),
        newsOverall: z.object({
          events: z.number(), taggedEvents: z.number(), tags: z.number(),
        }),
        notesKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const db = ctx.db<typeof schema>();
        const gradeRows = await db.all<{
          grade: string; count: number; confirmed: number; provisional_only: number;
        }>(sql.raw(`
          SELECT COALESCE(grade, provisional_grade, 'unclassified') AS grade,
            count(*) AS count,
            sum(CASE WHEN grade IS NOT NULL THEN 1 ELSE 0 END) AS confirmed,
            sum(CASE WHEN grade IS NULL AND provisional_grade IS NOT NULL THEN 1 ELSE 0 END) AS provisional_only
          FROM universe_members
          WHERE listed = 1 AND security_type IN ('common', 'adr')
          GROUP BY 1`));
        const gradePopulation = GRADE_KEYS.map((grade) => {
          const row = gradeRows.find((r) => r.grade === grade);
          return {
            grade,
            gradeLabelKo: GRADE_LABELS_KO[grade] ?? grade,
            count: Number(row?.count ?? 0),
            confirmed: Number(row?.confirmed ?? 0),
            provisionalOnly: Number(row?.provisional_only ?? 0),
          };
        });

        const domains: {
          key: string; labelKo: string; definitionKo: string;
          freshLabelKo: string; nullLabelKo: string;
          cells: ReturnType<typeof toCell>[];
          total: ReturnType<typeof toCell>;
        }[] = [];
        for (const def of DOMAINS) {
          const rows = await db.all<CellRow>(sql.raw(def.query));
          const cells = GRADE_KEYS.map((grade) => {
            const row = rows.find((r) => r.grade === grade);
            return toCell(grade, row, row ? def.detailKo(row) : "");
          });
          const totalRow: CellRow = {
            grade: "all",
            population: rows.reduce((s, r) => s + Number(r.population), 0),
            covered: rows.reduce((s, r) => s + Number(r.covered), 0),
            fresh: rows.reduce((s, r) => s + Number(r.fresh), 0),
            rows: rows.reduce((s, r) => s + Number(r.rows), 0),
            latest: rows.map((r) => r.latest).filter((v): v is string => v !== null)
              .sort().at(-1) ?? null,
            null_num: rows.reduce((s, r) => s + Number(r.null_num), 0),
            null_den: rows.reduce((s, r) => s + Number(r.null_den), 0),
            // PTR parse-state counts are global (repeated per grade),
            // so the total takes the max instead of summing them.
            extra: def.key === "congress-ptr"
              ? Math.max(0, ...rows.map((r) => Number(r.extra)))
              : rows.reduce((s, r) => s + Number(r.extra), 0),
            extra2: def.key === "congress-ptr"
              ? Math.max(0, ...rows.map((r) => Number(r.extra2 ?? 0)))
              : rows.reduce((s, r) => s + Number(r.extra2 ?? 0), 0),
          };
          domains.push({
            key: def.key, labelKo: def.labelKo,
            definitionKo: def.definitionKo,
            freshLabelKo: def.freshLabelKo, nullLabelKo: def.nullLabelKo,
            cells,
            total: { ...toCell("all", totalRow, def.detailKo(totalRow)), gradeLabelKo: "전체" },
          });
        }

        // --- Rotation progress + observed-rate ETA ---
        const nowMs = Date.now();
        const dayMs = 24 * 3600 * 1000;
        const coreExt = (domainKey: string) => {
          const domain = domains.find((d) => d.key === domainKey);
          const cells = (domain?.cells ?? [])
            .filter((c) => c.grade === "core" || c.grade === "extended");
          return {
            covered: cells.reduce((s, c) => s + c.covered, 0),
            population: cells.reduce((s, c) => s + c.population, 0),
          };
        };
        const touched = async (table: string, column: string, distinct: string) => ({
          h24: await scalar(ctx,
            `SELECT count(DISTINCT ${distinct}) AS n FROM ${table} WHERE ${column} >= ${nowMs - dayMs}`),
          d7: await scalar(ctx,
            `SELECT count(DISTINCT ${distinct}) AS n FROM ${table} WHERE ${column} >= ${nowMs - 7 * dayMs}`),
        });
        const rotationRow = (input: {
          key: string; labelKo: string; scopeKo: string;
          done: number; total: number;
          t: { h24: number; d7: number }; noteKo: string;
        }) => {
          const remaining = Math.max(0, input.total - input.done);
          // Observed throughput: last-24h rate when it exists
          // (rotations that started within the week would be
          // understated 7x by a 7d average), else the 7d average.
          // Zero observed = no ETA, stated as such.
          const perDay = input.t.h24 > 0 ? input.t.h24
            : input.t.d7 > 0 ? input.t.d7 / 7 : null;
          const etaDays = remaining === 0 ? 0
            : perDay !== null && perDay > 0 ? remaining / perDay : null;
          const etaKo = remaining === 0
            ? "순환 범위 완료 (유지·재확인 순환은 계속)"
            : etaDays === null
              ? "완료 예상 산출 불가 — 최근 7일 처리 기록이 아직 없습니다"
              : etaDays < 1
                ? `최근 속도 기준 약 ${Math.max(1, Math.round(etaDays * 24))}시간`
                : `최근 속도 기준 약 ${etaDays < 10 ? etaDays.toFixed(1) : Math.round(etaDays)}일`;
          return {
            key: input.key, labelKo: input.labelKo, scopeKo: input.scopeKo,
            done: input.done, total: input.total, remaining,
            pct: input.total > 0 ? (input.done / input.total) * 100 : 0,
            touched24h: input.t.h24, touched7d: input.t.d7,
            perDay, etaDays, etaKo, noteKo: input.noteKo,
          };
        };
        const adjScope = coreExt("adjusted-prices");
        const sharesScope = coreExt("shares-outstanding");
        const consensusRequested = await scalar(ctx,
          "SELECT count(*) AS n FROM consensus_collection_state");
        const consensusSeen = await scalar(ctx,
          "SELECT count(*) AS n FROM consensus_collection_state WHERE last_seen_at IS NOT NULL");
        const insiderChecked = await scalar(ctx,
          `SELECT count(*) AS n FROM insider_collection_state
           WHERE last_checked_at >= ${nowMs - 21 * dayMs}`);
        const ptrTotal = await scalar(ctx,
          "SELECT count(*) AS n FROM congress_ptr_filings");
        const ptrAttempted = await scalar(ctx,
          "SELECT count(*) AS n FROM congress_ptr_parse_state");
        const newsEventsTotal = await scalar(ctx,
          "SELECT count(*) AS n FROM news_events");
        const newsTagged = await scalar(ctx,
          "SELECT count(DISTINCT event_id) AS n FROM news_ticker_tags");
        const rotation = [
          rotationRow({
            key: "adjusted-prices", labelKo: "조정주가 순환",
            scopeKo: "핵심·확장급 보유 종목",
            done: adjScope.covered, total: adjScope.population,
            t: await touched("adjusted_prices", "fetched_at", "symbol"),
            noteKo: "30분 전체 수집이 미완결 종목부터 60종목 청크로 채웁니다. 보유 후에도 깊이·신선도 유지 순환이 이어져 처리량이 0이 되지 않습니다.",
          }),
          rotationRow({
            key: "consensus", labelKo: "컨센서스 순환",
            scopeKo: "핵심·확장급 순환 요청 종목",
            done: consensusRequested, total: adjScope.population,
            t: await touched("consensus_collection_state", "last_requested_at", "symbol"),
            noteKo: consensusRequested === 0
              ? "아직 첫 순환 요청이 기록되지 않았습니다. 장 마감 수집(Finnhub)에서 시작되며, 첫 실행 뒤 요청 종목 수와 처리 속도가 여기에 나타납니다."
              : `요청 ${consensusRequested.toLocaleString("ko-KR")}종목 중 실적 일정 확인 ${consensusSeen.toLocaleString("ko-KR")}종목 (추정치가 없어도 확인으로 기록). 무료 한도 안에서 순환합니다.`,
          }),
          rotationRow({
            key: "insider", labelKo: "내부자 확인 순환",
            scopeKo: "핵심·확장급 21일 내 확인 완료",
            done: insiderChecked, total: adjScope.population,
            t: await touched("insider_collection_state", "last_checked_at", "symbol"),
            noteKo: "거래 기록이 없는 종목도 확인 완료로 기록해 미확인과 구분합니다. 21일 재확인 주기라 완료 후에도 순환이 지속됩니다.",
          }),
          rotationRow({
            key: "shares-outstanding", labelKo: "발행주식수 순환",
            scopeKo: "핵심·확장급 SEC 확인 보유",
            done: sharesScope.covered, total: sharesScope.population,
            t: await touched("shares_history", "valid_from", "ticker"),
            noteKo: "SEC 공시로 확인된 값만 구간 이력으로 누적합니다. 확인 불가 종목은 비워 두므로 100%에 닿지 않을 수 있습니다.",
          }),
          rotationRow({
            key: "congress-ptr", labelKo: "의원 PTR 파싱",
            scopeKo: "전체 공시 중 파싱 시도",
            done: ptrAttempted, total: ptrTotal,
            t: await touched("congress_ptr_parse_state", "attempted_at", "doc_id"),
            noteKo: "최신 공시부터 청크로 파싱합니다. 종이 스캔은 텍스트 없음으로 기록되며 거래 행이 생기지 않습니다.",
          }),
          rotationRow({
            key: "news-tags", labelKo: "뉴스 티커 태그",
            scopeKo: "전체 기사 중 태그 보유",
            done: newsTagged, total: newsEventsTotal,
            t: await touched("news_ticker_tags", "created_at", "event_id"),
            noteKo: "새 기사가 계속 들어오므로 분모도 함께 늘어납니다. 태그가 없는 기사가 모두 결측은 아닙니다(종목과 무관한 기사 포함).",
          }),
        ];

        const priceSourceComparison = await loadPriceSourceComparison(ctx);

        const auditTotal = await scalar(ctx, "SELECT count(*) AS n FROM coverage_audit");
        const auditMatched = await scalar(ctx,
          `SELECT count(*) AS n FROM coverage_audit ca
           WHERE EXISTS (SELECT 1 FROM indicator_series s WHERE s.id = ca.series_pk)`);
        const auditPrice = await scalar(ctx,
          "SELECT count(*) AS n FROM coverage_audit WHERE series_pk LIKE 'price:%'");
        const auditLatestMs = await scalar(ctx,
          "SELECT max(audited_at) AS n FROM coverage_audit");

        return {
          measuredAt: new Date().toISOString(),
          population: gradePopulation.reduce((s, g) => s + g.count, 0),
          gradePopulation,
          domains,
          rotation,
          priceSourceComparison,
          coverageAudit: {
            total: auditTotal,
            indicatorMatched: auditMatched,
            priceRows: auditPrice,
            otherOrphans: Math.max(0, auditTotal - auditMatched - auditPrice),
            latestAuditedAt: auditLatestMs
              ? new Date(auditLatestMs).toISOString() : null,
            noteKo: "coverage_audit의 키 공간은 지표 시리즈만이 아닙니다. price:<종목> 행은 일봉 커버리지 감사로 의도된 행이라 지표 시리즈 고아가 아닙니다. 그 외 분류되지 않는 행만 진짜 고아로 셉니다.",
          },
          newsOverall: {
            events: await scalar(ctx, "SELECT count(*) AS n FROM news_events"),
            taggedEvents: await scalar(ctx,
              "SELECT count(DISTINCT event_id) AS n FROM news_ticker_tags"),
            tags: await scalar(ctx, "SELECT count(*) AS n FROM news_ticker_tags"),
          },
          notesKo: [
            "등급은 확정 등급이 있으면 확정, 없으면 임시(스크리너 당일 거래대금) 등급입니다. 임시만 있는 종목 수는 등급 인구 표에 분리했습니다.",
            "커버리지는 저장 행 보유 비율입니다. 기업행동·내부자 거래는 사건이 없으면 비어 있는 것이 정상일 수 있어 보유율을 결측률로 읽지 않습니다.",
            "발행주식수는 현재 스크리너 시총이 없는 종목의 파생 시총용으로만 확인하므로 전체 종목 기준으로는 낮게 나오는 것이 설계상 정상입니다.",
            "옵션 체인·선물 내재 정책경로·forward P/E는 무료 공식 출처가 확인되지 않아 이 매트릭스에 넣지 않고 한계 표기를 유지합니다.",
          ],
        };
      },
    }),
  };
}
