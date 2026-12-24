// P2-2a measurement (2026-12-24 design, user-approved): read-only
// aggregates that decide how P2-2b..e are built. Four questions from
// the design doc §2/§7:
//   1. ticker reuse / issuer change evidence in the current universe
//   2. 13F CUSIP linkability (the universe stores no CUSIP yet, so this
//      measures name-match consistency per CUSIP, not a direct join)
//   3. filing-date (knowledge time) coverage for financial facts
//   4. grade-change frequency — unmeasurable without history, so this
//      reports the proxies (provisional vs confirmed disagreement,
//      near-boundary names) and says so instead of estimating.
// Plus large-table sizes for the §9 decision (security_id column on
// price_history / company_financials vs join-at-read).
// No writes, no external calls. Heavy counts scan the big tables once;
// the UI runs it on demand, never on page load.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { sql } from "drizzle-orm";
import * as schema from "./schema";
import { GRADE_THRESHOLDS } from "./grades";

interface Metric {
  group: string;
  labelKo: string;
  value: number;
  detailKo: string;
}

async function count(ctx: Ctx, query: string): Promise<number> {
  const rows = await ctx.db<typeof schema>().all<{ n: number }>(sql.raw(query));
  return Number(rows[0]?.n ?? 0);
}

async function text1(ctx: Ctx, query: string): Promise<string> {
  const rows = await ctx.db<typeof schema>().all<{ v: string | null }>(sql.raw(query));
  return rows[0]?.v ?? "없음";
}

export function createP22MeasurementActions() {
  return {
    getP22Measurement: defineAction({
      description:
        "P2-2a read-only measurement: ticker-reuse evidence, 13F CUSIP name-match consistency, filing-date coverage, grade churn proxies, and large-table sizes, to decide the security-master build. No writes.",
      request: z.object({}),
      response: z.object({
        measuredAt: z.string(),
        metrics: z.array(z.object({
          group: z.string(),
          labelKo: z.string(),
          value: z.number(),
          detailKo: z.string(),
        })),
        sharedCikExamples: z.array(z.object({
          cik: z.string(),
          symbols: z.string(),
          names: z.string(),
        })),
        findingsKo: z.array(z.string()),
      }),
      async handler(ctx) {
        const m: Metric[] = [];
        const add = (group: string, labelKo: string, value: number, detailKo: string) =>
          m.push({ group, labelKo, value, detailKo });

        // ---- 1. Ticker identity / reuse evidence ----
        const G1 = "티커 정체성·재사용";
        add(G1, "유니버스 전체 행", await count(ctx, `SELECT COUNT(*) n FROM universe_members`),
          "티커당 1행(symbol PK). 재사용된 티커는 덮어써져 직접 셀 수 없음");
        add(G1, "현재 상장(listed)", await count(ctx, `SELECT COUNT(*) n FROM universe_members WHERE listed = 1`), "");
        add(G1, "목록에서 사라짐(listed=0)", await count(ctx, `SELECT COUNT(*) n FROM universe_members WHERE listed = 0`),
          "상장폐지 후보. 공식 목록 부재만으로 폐지 확정 금지(설계 §9-3)");
        add(G1, "CIK 없음", await count(ctx, `SELECT COUNT(*) n FROM universe_members WHERE cik IS NULL OR cik = ''`),
          "초기 보안 ID를 티커+거래소로 잡아야 하는 건수");
        add(G1, "CIK 없음 (상장 보통주·ADR)", await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE listed = 1 AND security_type IN ('common','adr') AND (cik IS NULL OR cik = '')`), "");
        add(G1, "복수 티커 공유 CIK 그룹", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT cik FROM universe_members WHERE cik IS NOT NULL AND cik <> '' GROUP BY cik HAVING COUNT(*) > 1)`),
          "복수 주식 종류 또는 티커 변경 흔적. 별도 보안 ID + 같은 CIK 공유 대상");
        add(G1, "공유 CIK에 속한 티커", await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE cik IN (SELECT cik FROM universe_members WHERE cik IS NOT NULL AND cik <> '' GROUP BY cik HAVING COUNT(*) > 1)`), "");
        add(G1, "공시 이력에서 복수 CIK를 가진 티커", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT ticker FROM filings GROUP BY ticker HAVING COUNT(DISTINCT cik) > 1)`),
          "티커 재사용·발행사 변경의 직접 증거(filings 기준)");
        add(G1, "공시 이력에서 복수 티커를 가진 CIK", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT cik FROM filings GROUP BY cik HAVING COUNT(DISTINCT ticker) > 1)`),
          "티커 변경 흔적(filings 기준)");
        add(G1, "유니버스에 없는 일봉 티커", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT DISTINCT symbol FROM price_history /* raw-count */ WHERE symbol NOT IN (SELECT symbol FROM universe_members))`),
          "보안 마스터 발급 시 고아로 남는 가격 이력");
        add(G1, "유니버스에 없는 재무 티커", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT DISTINCT ticker FROM company_financials WHERE ticker NOT IN (SELECT symbol FROM universe_members))`), "");

        const sharedCikExamples = await ctx.db<typeof schema>().all<{
          cik: string; symbols: string; names: string;
        }>(sql.raw(
          `SELECT cik, GROUP_CONCAT(symbol, ', ') AS symbols, GROUP_CONCAT(name, ' / ') AS names
           FROM universe_members
           WHERE cik IN (SELECT cik FROM universe_members WHERE cik IS NOT NULL AND cik <> '' GROUP BY cik HAVING COUNT(*) > 1)
           GROUP BY cik ORDER BY COUNT(*) DESC, cik LIMIT 10`,
        ));

        // ---- 2. 13F CUSIP linkability ----
        const G2 = "13F CUSIP 연결";
        const rows13f = await count(ctx, `SELECT COUNT(*) n FROM institutional_holdings`);
        const cusips = await count(ctx, `SELECT COUNT(DISTINCT cusip) n FROM institutional_holdings`);
        const matchedCusips = await count(ctx,
          `SELECT COUNT(DISTINCT cusip) n FROM institutional_holdings WHERE symbol IS NOT NULL`);
        add(G2, "13F 전체 행", rows13f, "");
        add(G2, "고유 CUSIP", cusips, "유니버스에 CUSIP 컬럼이 없어 직접 조인 연결률은 현재 0 — 아래는 이름 매칭 일관성 측정");
        add(G2, "이름 매칭 심볼이 있는 CUSIP", matchedCusips,
          cusips > 0 ? `고유 CUSIP의 ${(100 * matchedCusips / cusips).toFixed(1)}%` : "");
        add(G2, "심볼 없는 행", await count(ctx,
          `SELECT COUNT(*) n FROM institutional_holdings WHERE symbol IS NULL`), "모호·미연결로 비워 둔 행");
        add(G2, "복수 심볼로 매칭된 CUSIP", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT cusip FROM institutional_holdings WHERE symbol IS NOT NULL GROUP BY cusip HAVING COUNT(DISTINCT symbol) > 1)`),
          "모호 연결 후보. 확정 연결로 승격 금지");
        add(G2, "복수 CUSIP를 가진 심볼", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT symbol FROM institutional_holdings WHERE symbol IS NOT NULL GROUP BY symbol HAVING COUNT(DISTINCT cusip) > 1)`),
          "복수 주식 종류·우선주 등 한 티커에 여러 CUSIP가 붙는 경우");
        add(G2, "복수 발행사명을 가진 CUSIP", await count(ctx,
          `SELECT COUNT(*) n FROM (SELECT cusip FROM institutional_holdings GROUP BY cusip HAVING COUNT(DISTINCT issuer_name) > 1)`), "");
        add(G2, "형식 이상 CUSIP(9자 아님)", await count(ctx,
          `SELECT COUNT(DISTINCT cusip) n FROM institutional_holdings WHERE LENGTH(cusip) <> 9`), "");
        add(G2, "유니버스에 없는 매칭 심볼", await count(ctx,
          `SELECT COUNT(DISTINCT symbol) n FROM institutional_holdings WHERE symbol IS NOT NULL AND symbol NOT IN (SELECT symbol FROM universe_members)`), "");
        add(G2, "상장 아님으로 매칭된 심볼", await count(ctx,
          `SELECT COUNT(DISTINCT h.symbol) n FROM institutional_holdings h JOIN universe_members u ON u.symbol = h.symbol WHERE u.listed = 0`), "");

        // ---- 3. Filing-date (knowledge time) coverage ----
        const G3 = "재무 공시일 커버리지";
        add(G3, "filing_dict 행", await count(ctx, `SELECT COUNT(*) n FROM filing_dict`),
          `공시일 범위 ${await text1(ctx, `SELECT MIN(filed) v FROM filing_dict`)} ~ ${await text1(ctx, `SELECT MAX(filed) v FROM filing_dict`)}`);
        add(G3, "공시일 형식 이상", await count(ctx,
          `SELECT COUNT(*) n FROM filing_dict WHERE filed NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`),
          "filed는 NOT NULL. 시점 조회에서 제외해야 하는 공시");
        add(G3, "미래 공시일", await count(ctx,
          `SELECT COUNT(*) n FROM filing_dict WHERE filed > date('now')`), "");
        add(G3, "form 누락", await count(ctx,
          `SELECT COUNT(*) n FROM filing_dict WHERE form IS NULL OR form = ''`), "");
        add(G3, "재무 사실 전체 행", await count(ctx, `SELECT COUNT(*) n FROM company_financials`),
          "전 행이 filing_id를 가지므로 공시일 기준 시점 조회 적용 가능 비율은 형식 이상 공시에 속한 사실을 뺀 나머지");
        add(G3, "형식 이상 공시에 속한 사실", await count(ctx,
          `SELECT COUNT(*) n FROM company_financials cf JOIN filing_dict fd ON fd.id = cf.filing_id
           WHERE fd.filed NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`), "");
        add(G3, "재무 보유·최신 공시일 미기록 종목", await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE financial_fact_count > 0 AND financial_latest_filed IS NULL`), "");
        const consensusAsOf = await text1(ctx, `SELECT MIN(as_of) v FROM consensus_snapshots`);
        const consensusDate = /^\d+$/.test(consensusAsOf)
          ? new Date(Number(consensusAsOf)).toISOString().slice(0, 10)
          : consensusAsOf;
        add(G3, "컨센서스 스냅샷 행", await count(ctx, `SELECT COUNT(*) n FROM consensus_snapshots`),
          `최초 기준시점 ${consensusDate}. 이력은 P0-4 이후만 존재`);

        // ---- 4. Grade churn proxies ----
        const G4 = "등급 변경 빈도(대리 지표)";
        const bothGrades = await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE grade IS NOT NULL AND provisional_grade IS NOT NULL`);
        const disagree = await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE grade IS NOT NULL AND provisional_grade IS NOT NULL AND grade <> provisional_grade`);
        add(G4, "확정·잠정 등급 모두 있음", bothGrades,
          `등급 기준일 ${await text1(ctx, `SELECT MIN(grade_as_of) v FROM universe_members`)} ~ ${await text1(ctx, `SELECT MAX(grade_as_of) v FROM universe_members`)}`);
        add(G4, "확정≠잠정 등급", disagree,
          bothGrades > 0 ? `${(100 * disagree / bothGrades).toFixed(1)}%. 실제 변경 빈도는 이력이 없어 측정 불가 — P2-2c 기록 시작 후에만 셀 수 있음` : "");
        add(G4, "확정 등급 없음(상장 보통주·ADR)", await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE listed = 1 AND security_type IN ('common','adr') AND grade IS NULL`), "");
        const capBounds = GRADE_THRESHOLDS.filter((t) => t.minMarketCap > 0)
          .map((t) => `(market_cap BETWEEN ${t.minMarketCap * 0.8} AND ${t.minMarketCap * 1.25})`).join(" OR ");
        const dvBounds = GRADE_THRESHOLDS.filter((t) => t.minDollarVolume60 > 0)
          .map((t) => `(dollar_volume_60 BETWEEN ${t.minDollarVolume60 * 0.8} AND ${t.minDollarVolume60 * 1.25})`).join(" OR ");
        add(G4, "등급 경계 ±20% 이내 종목", await count(ctx,
          `SELECT COUNT(*) n FROM universe_members WHERE listed = 1 AND security_type IN ('common','adr') AND grade IS NOT NULL AND ((${capBounds}) OR (${dvBounds}))`),
          "시가총액·60일 거래대금 중 하나가 경계 근처인 종목. 등급 이력 행 증가 속도의 상한 후보");

        // ---- 5. Large-table sizes (§9 decision 1) ----
        const G5 = "대용량 테이블 규모";
        add(G5, "price_history 행", await count(ctx, `SELECT COUNT(*) n FROM price_history`),
          `고유 티커 ${await count(ctx, `SELECT COUNT(DISTINCT symbol) n FROM price_history /* raw-count */`)}개`);
        add(G5, "company_financials 행", await count(ctx, `SELECT COUNT(*) n FROM company_financials`),
          `고유 티커 ${await count(ctx, `SELECT COUNT(DISTINCT ticker) n FROM company_financials`)}개`);
        add(G5, "institutional_holdings 행", rows13f, "");
        add(G5, "adjusted_prices 행", await count(ctx, `SELECT COUNT(*) n FROM adjusted_prices`),
          "소급 조정 가격. 조정 계수 이력은 설계 §9-2에서 제외 제안");

        const get = (labelKo: string) => m.find((x) => x.labelKo === labelKo)?.value ?? 0;
        const findingsKo = [
          `유니버스에 CUSIP가 없어 13F 직접 연결률은 현재 0입니다. 이름 매칭으로는 고유 CUSIP ${cusips.toLocaleString()}개 중 ${matchedCusips.toLocaleString()}개(${cusips > 0 ? (100 * matchedCusips / cusips).toFixed(1) : "0"}%)에 심볼이 붙었고, 복수 심볼로 매칭된 CUSIP는 ${get("복수 심볼로 매칭된 CUSIP").toLocaleString()}개라 이름 매칭 자체는 일관되지만 커버리지가 낮습니다. P2-2b에서 CUSIP 확보 경로를 정해야 P2-2e 확정이 가능합니다.`,
          `공시일 형식 이상은 ${get("공시일 형식 이상").toLocaleString()}건이라, 재무 시점 조회(P2-2d)는 공시일 기준으로 거의 전 행에 적용할 수 있습니다.`,
          `등급 실제 변경 빈도는 이력이 없어 측정할 수 없습니다. 확정≠잠정 ${disagree.toLocaleString()}건과 경계 ±20% 이내 ${get("등급 경계 ±20% 이내 종목").toLocaleString()}종목이 대리 지표이며, 변경 빈도는 P2-2c 기록 시작 후 실제 이력으로 셉니다.`,
          `티커 재사용 직접 증거(공시 이력에서 복수 CIK를 가진 티커)는 ${get("공시 이력에서 복수 CIK를 가진 티커").toLocaleString()}건, 공유 CIK 그룹은 ${get("복수 티커 공유 CIK 그룹").toLocaleString()}개입니다. 유니버스는 티커당 1행이라 과거 재사용은 덮어써져 보이지 않으므로, 보안 ID 발급(P2-2b)은 지금부터의 이력으로만 정체성을 보장합니다.`,
        ];

        return {
          measuredAt: new Date().toISOString(),
          metrics: m,
          sharedCikExamples: sharedCikExamples.map((r) => ({
            cik: r.cik, symbols: r.symbols ?? "", names: r.names ?? "",
          })),
          findingsKo,
        };
      },
    }),
  };
}
