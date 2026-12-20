// Market-cap + liquidity classification (v1, finalized 2026-12-17),
// shared by the S&P 500 subset, the full listed universe, alerts and
// analysis tools. Kept dependency-free so providers.ts (collection) and
// universe.ts (queries/actions) can both use it without a cycle.
//
// The same thresholds now grade EVERY listed common-equity/ADR security,
// not only S&P 500 constituents (user direction 2026-12-17: classify from
// the whole listed universe). Confirmed grade needs the 60-trading-day
// median dollar volume from stored bars; until bars exist a provisional
// grade from the screener snapshot's single-day dollar volume is used for
// collection priority and is always labeled provisional in the UI. When
// the screener publishes no market cap, the cap input is the derived
// shares-outstanding x price figure (source always labeled); a security
// whose share count cannot be confirmed stays unclassified.

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  const lo = sorted[mid - 1] ?? hi;
  return sorted.length % 2 === 1 ? hi : (lo + hi) / 2;
}

// --- 확정 분류 기준 v1 (2026-12-17) -------------------------------------
// 등급은 소속(S&P 500 구성 여부)과 분리해 시가총액과 유동성만으로 판정한다.
// 유동성은 최근 60거래일 일별 거래대금(종가×거래량)의 중앙값이다. 평균이
// 아니라 중앙값을 써서 실적·지수 리밸런싱 같은 하루 급증이 등급을 끌어올리지
// 못하게 한다. 기준선은 현재 503종목 실측 분포에서 정했다(2026-12-11
// 일봉 기준): 시가총액 중앙값 약 449억 달러·하위 5% 약 116억 달러·최소
// 약 66억 달러, 60일 거래대금 중앙값 약 3.65억 달러·하위 5% 약 1.26억
// 달러·최소 약 3,182만 달러다. 핵심급 하한을 시가총액 100억 달러(하위
// 5% 아래)와 거래대금 2,500만 달러(실측 최소의 약 80%)로 두면 구성종목
// 489개(97%)가 핵심급에 남고, 시가총액 100억 달러 미만 13개는 확장급으로
// 구분된다. 확장급(20억 달러·500만 달러)과 관찰급(3억 달러·100만 달러)은
// 핵심급 하한의 20%·그 20% 수준으로 단계적으로 낮춘 것이다. 전체 상장종목
// 분류(2026-12-17 지시)에서는 같은 자를 전체 보통주·ADR에 적용하고, 수집은
// 핵심급→확장급→관찰급→제외급 순으로 우선순위를 두되 전 등급을 대상으로
// 한다(제외급도 목록·시총·당일 거래대금은 항상 확보, 일봉·재무는 후순위
// 일괄 수집). 재분류는 분기 1회, 승격은 기준의
// 110% 이상, 강등은 80% 미만이 2분기 연속일 때만 적용하는 완충 규칙을
// 편입·제외 결정의 운영 기준으로 확정한다. 표시 등급 자체는 조회 시점
// 즉시 판정이며 완충을 적용하지 않는다(경계 ±20% 종목은 따로 표시).
export const CLASSIFICATION_VERSION = "v1 · 2026-12-17 확정";
export const LIQUIDITY_WINDOW = 60;
export const GRADE_THRESHOLDS = [
  {
    grade: "core",
    labelKo: "핵심급",
    minMarketCap: 10_000_000_000,
    minDollarVolume60: 25_000_000,
    managementKo: "최우선 수집·분석. 10년 일봉·SEC 재무 정기 수집, 시장 폭·섹터 분석 포함",
  },
  {
    grade: "extended",
    labelKo: "확장급",
    minMarketCap: 2_000_000_000,
    minDollarVolume60: 5_000_000,
    managementKo: "핵심 다음 우선순위. 10년 일봉·SEC 재무 일괄 수집, 동일가중·중앙값 중심 분석",
  },
  {
    grade: "watch",
    labelKo: "관찰급",
    minMarketCap: 300_000_000,
    minDollarVolume60: 1_000_000,
    managementKo: "소형 관찰. 일봉 일괄 수집 후순위, 재무는 등급 순 일괄·열람 시 온디맨드, 집계는 분리 표시",
  },
  {
    grade: "excluded",
    labelKo: "제외급",
    minMarketCap: 0,
    minDollarVolume60: 0,
    managementKo: "관찰급 하한 미달. 목록·시총·당일 거래대금은 확보, 일봉·재무는 최후순위 일괄 수집, 등급 집계 제외",
  },
] as const;

export type Grade = (typeof GRADE_THRESHOLDS)[number]["grade"] | "unclassified";

// --- 등급별 분석 방식 (분류 적용 v1, 2026-12-17) -------------------------
// 같은 지표를 모든 등급에 같은 방식으로 쓰면 안 된다. 핵심급은 표본이
// 크고 유동성이 높아 시총가중·동일가중·중앙값을 병행해 대형주 쏠림을
// 분리할 수 있다. 확장급은 표본이 작아 시총가중이 소수 종목에 왜곡되므로
// 동일가중·중앙값 중심, 관찰급은 종목 수·중앙값만 쓰고 가중 평균을
// 만들지 않는다. 제외급·미분류는 등급 집계에서 빼고 종목별 값만 본다.
// 가격 급변 알림 기준도 등급별 변동성·유동성 차이를 반영해 배율을
// 적용하고(기본 기준은 사용자가 설정), 실적 알림은 핵심급과 관심
// 종목만 포함한다. 재무 비율 등급 집계는 보유율 80% 이상·표본 10개
// 이상인 핵심급·확장급만 허용한다(기존 확정 규칙의 적용).
export interface GradeAnalysisPolicy {
  weightingKo: string;
  alertMultiplier: number | null; // null = 관심 종목이 아니면 가격 알림 제외
  earningsAlertKo: string;
  ratioAggregateKo: string;
  portfolioKo: string;
}

export const GRADE_ANALYSIS_POLICY: Record<Grade, GradeAnalysisPolicy> = {
  core: {
    weightingKo: "시총가중·동일가중·중앙값 병행 (대형주 쏠림 분리)",
    alertMultiplier: 1,
    earningsAlertKo: "실적 발표 예고 알림 포함",
    ratioAggregateKo: "재무 보유율 80% 이상이면 등급 중앙값 집계",
    portfolioKo: "유동성 제약이 낮아 비중·상관 중심으로 해석",
  },
  extended: {
    weightingKo: "동일가중·중앙값 중심 (시총가중은 소수 종목 왜곡으로 제외)",
    alertMultiplier: 1.5,
    earningsAlertKo: "실적 알림은 관심 종목일 때만",
    ratioAggregateKo: "재무 보유율 80% 이상·표본 10개 이상일 때만 등급 중앙값 집계",
    portfolioKo: "60일 거래대금 대비 비중을 함께 점검",
  },
  watch: {
    weightingKo: "종목 수·중앙값만 (가중 평균을 만들지 않음)",
    alertMultiplier: 2,
    earningsAlertKo: "실적 알림은 관심 종목일 때만",
    ratioAggregateKo: "재무 비율은 종목별 표시만, 등급 집계 안 함",
    portfolioKo: "저유동성 주의 — 가격 신호와 상관을 과신하지 않음",
  },
  excluded: {
    weightingKo: "등급 집계 제외, 종목별 값만 표시",
    alertMultiplier: null,
    earningsAlertKo: "실적 알림은 관심 종목일 때만",
    ratioAggregateKo: "재무 비율 등급 집계 안 함",
    portfolioKo: "유동성 하한 미달 — 보유 시 청산 가능성을 먼저 확인",
  },
  unclassified: {
    weightingKo: "등급 집계 제외 (등급을 추정하지 않음), 종목별 값만 표시",
    alertMultiplier: null,
    earningsAlertKo: "실적 알림은 관심 종목일 때만",
    ratioAggregateKo: "재무 비율 등급 집계 안 함",
    portfolioKo: "시가총액·거래량을 확인할 수 없어 유동성 판단 보류",
  },
};

export function gradePolicy(grade: Grade): GradeAnalysisPolicy {
  return GRADE_ANALYSIS_POLICY[grade];
}

/** 최근 60거래일 거래대금(종가×거래량) 중앙값. 거래량 있는 날이
 * 40일 미만이면 null — 유동성을 추정하지 않는다. */
export function medianDollarVolume60(
  bars: { close: number; volume: number | null }[],
): number | null {
  const values = bars
    .slice(-LIQUIDITY_WINDOW)
    .filter((p) => p.volume !== null && p.volume > 0 && p.close > 0)
    .map((p) => p.close * (p.volume ?? 0));
  return values.length >= 40 ? median(values) : null;
}

// --- 시가총액 보완: 발행주식수 × 가격 (2026-12-17 지시) -----------------
// Nasdaq 스크리너가 시가총액을 0/미제공으로 찍는 보통주·ADR 약 335종목
// (SPAC Class A, 폐쇄형펀드, 복수 주식종류 등)은 시총 기준을 확인할 수
// 없어 미분류로 남았다. SEC 공시의 발행주식수(유통주식 수)에 최신
// 가격을 곱해 시가총액을 보완하되, 제공처 값과 구분해 출처를 항상
// 표시한다. 주식수를 확인할 수 없는 종목은 여전히 추정하지 않는다.
export type MarketCapSource = "nasdaq" | "shares_x_price";

export const MARKET_CAP_SOURCE_LABEL_KO: Record<MarketCapSource, string> = {
  nasdaq: "Nasdaq 스크리너 제공값",
  shares_x_price: "발행주식수×가격 보완값",
};

export function marketCapSourceLabelKo(source: string | null): string | null {
  return source === "nasdaq" || source === "shares_x_price"
    ? MARKET_CAP_SOURCE_LABEL_KO[source]
    : null;
}

/** 발행주식수 × 가격. 둘 중 하나라도 없거나 0 이하면 null (추정 금지). */
export function derivedMarketCap(
  sharesOutstanding: number | null,
  price: number | null,
): number | null {
  if (sharesOutstanding === null || price === null) return null;
  if (!(sharesOutstanding > 0) || !(price > 0)) return null;
  const cap = sharesOutstanding * price;
  return Number.isFinite(cap) && cap > 0 ? cap : null;
}

export function classifyGrade(
  marketCap: number | null,
  dollarVolume60: number | null,
  marketCapSource?: string | null,
): { grade: Grade; labelKo: string; reasonKo: string } {
  if (marketCap === null || dollarVolume60 === null) {
    const missing = [
      marketCap === null ? "시가총액 없음" : null,
      dollarVolume60 === null ? "거래량 없음" : null,
    ].filter(Boolean).join(" · ");
    return { grade: "unclassified", labelKo: "미분류", reasonKo: `${missing} — 두 기준을 모두 확인할 수 없어 등급을 추정하지 않음` };
  }
  const capText = (marketCap >= 1e12
    ? `$${(marketCap / 1e12).toFixed(2)}T`
    : `$${(marketCap / 1e9).toFixed(1)}B`)
    + (marketCapSource === "shares_x_price" ? " (발행주식수×가격 보완)" : "");
  const dvText = dollarVolume60 >= 1e9
    ? `$${(dollarVolume60 / 1e9).toFixed(2)}B`
    : `$${(dollarVolume60 / 1e6).toFixed(1)}M`;
  for (const tier of GRADE_THRESHOLDS) {
    if (tier.grade === "excluded") break;
    if (marketCap >= tier.minMarketCap && dollarVolume60 >= tier.minDollarVolume60) {
      return {
        grade: tier.grade,
        labelKo: tier.labelKo,
        reasonKo: `시가총액 ${capText} · 60일 거래대금 중앙값 ${dvText}`,
      };
    }
  }
  return {
    grade: "excluded",
    labelKo: "제외급",
    reasonKo: `관찰급 하한(시가총액 $0.3B · 거래대금 $1M) 미달 — 시가총액 $${(marketCap / 1e9).toFixed(2)}B · 거래대금 $${(dollarVolume60 / 1e6).toFixed(2)}M`,
  };
}

/** 확정 판정(60일 거래대금)이 불가능하지만 시가총액은 확인할 수 있고
 * 당일 거래대금이 있으면 임시 등급으로 판정한다. 거래량이 없는 종가
 * 이력만 있는 종목(BF.B: Nasdaq 일봉 미제공, finance 종가 보완)이
 * 시가총액을 보완하고도 확정 미분류로 남는 것을 막기 위함이며,
 * 임시 판정임은 라벨·이유에 항상 표시한다. */
export function classifyGradeWithFallback(
  marketCap: number | null,
  dollarVolume60: number | null,
  dayDollarVolume: number | null,
  marketCapSource?: string | null,
): { grade: Grade; labelKo: string; reasonKo: string; provisional: boolean } {
  if (dollarVolume60 !== null || marketCap === null || dayDollarVolume === null) {
    return { ...classifyGrade(marketCap, dollarVolume60, marketCapSource), provisional: false };
  }
  const classified = classifyGrade(marketCap, dayDollarVolume, marketCapSource);
  return {
    grade: classified.grade,
    labelKo: `${classified.labelKo} (임시)`,
    reasonKo: `${classified.reasonKo.replace("60일 거래대금 중앙값", "당일 거래대금")} — 60일 거래량을 확인할 수 없어 임시 판정`,
    provisional: true,
  };
}


// --- Security type (full listed universe) --------------------------------
// The Nasdaq screener lists every security, not only common stock:
// preferred shares, warrants, units, rights, notes and closed-end funds
// carry the issuer's market cap repeated per security, so grading them
// would double-count companies. They are inventoried and counted, but
// classification and bulk price/financial collection cover common
// equity + ADR only. Type is inferred from the security name/symbol as
// published by Nasdaq; it is a labeling heuristic, stated as such.
export type SecurityType =
  | "common" | "adr" | "preferred" | "warrant" | "unit" | "right" | "note" | "fund";

export const SECURITY_TYPE_LABEL_KO: Record<SecurityType, string> = {
  common: "보통주",
  adr: "ADR·예탁증권",
  preferred: "우선주",
  warrant: "워런트",
  unit: "유닛",
  right: "권리증서",
  note: "채권성 증권",
  fund: "펀드·ETN",
};

export function classifySecurityType(symbol: string, name: string): SecurityType {
  const n = name.toLowerCase();
  const s = symbol.toUpperCase();
  if (n.includes("warrant") || s.endsWith(".WS") || s.endsWith("/WS")) return "warrant";
  if (
    n.includes("preferred") || n.includes("preference") || /\bpfd\b/.test(n) || s.includes("^")
  ) return "preferred";
  if (/\brights?\b/.test(n) || s.endsWith(".R")) return "right";
  if (/\bunits?\b/.test(n) || s.endsWith(".U")) return "unit";
  if (/\bnotes?\b/.test(n) || n.includes("debenture")) return "note";
  if (/\betf\b/.test(n) || /\betn\b/.test(n) || /\bfund\b/.test(n)) return "fund";
  if (
    n.includes("depositary") || n.includes("depository")
    || /\bads\b/.test(n) || /\badr\b/.test(n) || n.includes("registry shares")
  ) return "adr";
  return "common";
}

export function isEquityType(type: string | null): boolean {
  return type === "common" || type === "adr" || type === null;
}

/** Collection priority: confirmed grade first, then provisional. */
export const GRADE_PRIORITY: Record<Grade, number> = {
  core: 0, extended: 1, watch: 2, excluded: 3, unclassified: 4,
};

export function gradePriority(grade: string | null, provisional: string | null): number {
  const key = (grade ?? provisional ?? "unclassified") as Grade;
  return GRADE_PRIORITY[key] ?? 4;
}

export const GRADE_LABEL_KO: Record<Grade, string> = {
  core: "핵심급", extended: "확장급", watch: "관찰급",
  excluded: "제외급", unclassified: "미분류",
};
