// Plausibility gate (P0-1, 2026-12-19): every ratio/return value the
// terminal computes carries a 정상(ok) / 주의(caution) / 격리
// (quarantined) state with Korean reasons. Raw inputs and raw computed
// values are never deleted or adjusted; a quarantined value stays
// visible with its reason but is excluded from sector percentiles,
// comps regressions, grade/sector/screener aggregates and rankings.
// A caution value stays visible and in percentiles/aggregates, but is
// excluded from comps regressions (a flagged driver must not shape
// the fitted relationship). This is the direct fix for the audit
// sample where ESS's collapsed TTM revenue ($9.476M) produced a
// 7,693% operating margin that ranked at sector percentile 100 and
// entered the comps regression as "top quality".
//
// Threshold rationale (documented, sector-aware where it matters):
// - Margins: operating/net margin above 100% means profit exceeds
//   revenue — possible only via large non-operating gains (asset
//   sales, fair-value marks, REIT/financial revenue concepts that do
//   not capture total income), so >100% is caution, not deletion.
//   Above 300% the denominator itself is almost certainly a concept
//   mismatch (ESS 7,693%, UDR 4,873%, EXR 1,091% in the audit), so
//   >300% quarantines. Negative margins are legitimately deep for
//   growth companies, so the negative side is far more permissive
//   (<-200% caution, <-1,000% quarantine).
// - ROE: buyback-shrunk equity legitimately produces ROE well above
//   100% (and negative equity flips the sign), so |ROE| >100% is
//   caution and >300% quarantines (audit: MCD -2,497%, IT -2,103%,
//   CLX -1,541%, MTD +1,119%). Negative or near-zero equity
//   quarantines/cautions regardless of the resulting value, because
//   the ratio's sign and scale stop meaning anything.
// - Valuation multiples: P/S and EV/Sales above 50x occur for real
//   high-growth names (caution); above 200x the sales denominator is
//   presumed broken until verified (ESS P/S 1,840x, EV/Sales
//   2,530x). P/E >200x caution / >1,000x quarantine (near-zero EPS),
//   EV/EBITDA >100x / >500x likewise. Negative multiples from
//   negative denominators (equity, EBITDA already nulled upstream)
//   quarantine.
// - Revenue continuity: TTM revenue collapsing below 20% of the
//   latest annual revenue (or exploding above 5x) cannot happen for
//   a listed operating company without a concept change, divestiture
//   or unit error — caution; below 5% / above 20x quarantines every
//   revenue-denominator ratio. The same check runs latest-annual vs
//   prior-annual for the screener's annual ratios. A genuine
//   divestiture will show as caution/quarantine with the reason
//   stated, not silently vanish.
// - Financial-period staleness: ratios whose latest input period end
//   is >450 days before the price as-of date are caution (an
//   annual-only filer can legitimately be ~15 months behind), and
//   >730 days quarantines (audit: NEE/DUK period end 2012). Mixing
//   inputs whose period ends spread >400 days cautions, >730
//   quarantines (old income over current equity, etc.).
// - Zero-substitution: a liabilities/assets ratio of exactly 0 for a
//   listed company means the liabilities concept is missing, not that
//   the company has no liabilities — quarantine. Debt of exactly 0
//   is legitimate (debt-free) unless interest expense says otherwise.
// - Day change: an extreme move (|change| >= 50%) with no price
//   basis timestamp, or a basis older than 5 days, quarantines
//   (audit: +100%-class moves with no price date); >= 20% on a
//   stale/missing basis cautions. Fresh extreme moves only caution
//   above 200% (unadjusted splits), because real small-cap moves
//   above 50% do happen.
import { z } from "@hatch/space-sdk";

export type GateStatus = "ok" | "caution" | "quarantined";

export interface GateResult {
  status: GateStatus;
  labelKo: string;
  reasons: string[];
}

export const GATE_LABEL_KO: Record<GateStatus, string> = {
  ok: "정상",
  caution: "주의",
  quarantined: "격리",
};

export const gateSchema = z.object({
  status: z.enum(["ok", "caution", "quarantined"]),
  labelKo: z.string(),
  reasons: z.array(z.string()),
});

export interface GateCheck {
  level: "caution" | "quarantined";
  reason: string;
}

const RANK: Record<GateStatus, number> = { ok: 0, caution: 1, quarantined: 2 };

export function gateFrom(checks: (GateCheck | null | undefined)[]): GateResult {
  const real = checks.filter((c): c is GateCheck => c !== null && c !== undefined);
  const status: GateStatus = real.some((c) => c.level === "quarantined")
    ? "quarantined"
    : real.length > 0 ? "caution" : "ok";
  return {
    status,
    labelKo: GATE_LABEL_KO[status],
    reasons: [...new Set(real.map((c) => c.reason))],
  };
}

export function combineGates(gates: (GateResult | null | undefined)[]): GateResult {
  const real = gates.filter((g): g is GateResult => g !== null && g !== undefined);
  const worst = real.reduce<GateStatus>(
    (acc, g) => (RANK[g.status] > RANK[acc] ? g.status : acc),
    "ok",
  );
  return {
    status: worst,
    labelKo: GATE_LABEL_KO[worst],
    reasons: [...new Set(real.flatMap((g) => g.reasons))],
  };
}

export const isQuarantined = (g: GateResult | null | undefined): boolean =>
  g?.status === "quarantined";
export const isFlagged = (g: GateResult | null | undefined): boolean =>
  g !== null && g !== undefined && g.status !== "ok";

export function gateCounts(gates: Iterable<GateResult>): {
  ok: number; caution: number; quarantined: number;
} {
  const counts = { ok: 0, caution: 0, quarantined: 0 };
  for (const g of gates) counts[g.status]++;
  return counts;
}

const fmt = (v: number, digits = 1): string =>
  v.toLocaleString("ko-KR", { maximumFractionDigits: digits, minimumFractionDigits: 0 });

export function daysBetweenDates(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** Staleness of the latest financial period end used by a ratio,
 * measured against the price as-of date. */
export function stalenessCheck(
  periodEnd: string | null,
  asOf: string,
  labelKo = "재무 기간말",
): GateCheck | null {
  if (!periodEnd) return null;
  const age = daysBetweenDates(periodEnd, asOf);
  if (age > 730) {
    return {
      level: "quarantined",
      reason: `${labelKo} ${periodEnd}이(가) 가격 기준일 ${asOf}보다 ${fmt(age, 0)}일 오래돼 현재 재무로 볼 수 없습니다`,
    };
  }
  if (age > 450) {
    return {
      level: "caution",
      reason: `${labelKo} ${periodEnd}이(가) 가격 기준일보다 ${fmt(age, 0)}일 오래됐습니다`,
    };
  }
  return null;
}

/** Inputs from very different period ends mixed into one ratio. */
export function periodSpreadCheck(
  periodEnds: (string | null)[],
  labelKo = "입력 재무 기간말",
): GateCheck | null {
  const dates = periodEnds.filter((d): d is string => d !== null).sort();
  if (dates.length < 2) return null;
  const spread = daysBetweenDates(dates[0] as string, dates[dates.length - 1] as string);
  if (spread > 730) {
    return {
      level: "quarantined",
      reason: `${labelKo}이 ${dates[0]}부터 ${dates[dates.length - 1]}까지 ${fmt(spread, 0)}일 벌어져 서로 다른 시기의 재무가 섞였습니다`,
    };
  }
  if (spread > 400) {
    return {
      level: "caution",
      reason: `${labelKo}이 ${dates[0]}부터 ${dates[dates.length - 1]}까지 ${fmt(spread, 0)}일 벌어졌습니다`,
    };
  }
  return null;
}

/** Revenue-denominator continuity: current revenue (TTM or latest
 * annual) vs the annual revenue history. A collapse/explosion of the
 * denominator is the ESS failure mode. */
export function revenueContinuityChecks(
  currentRevenue: number | null,
  annualRevenues: { value: number; periodEnd: string }[],
  currentLabelKo = "TTM 매출",
): GateCheck[] {
  const checks: GateCheck[] = [];
  if (currentRevenue === null) return checks;
  if (currentRevenue <= 0) {
    checks.push({
      level: "quarantined",
      reason: `${currentLabelKo}이 ${fmt(currentRevenue, 0)}달러로 0 이하라 매출 분모 비율을 해석할 수 없습니다`,
    });
    return checks;
  }
  const annuals = annualRevenues.filter((a) => a.value > 0);
  const latestAnnual = annuals[annuals.length - 1] ?? null;
  if (latestAnnual && Math.abs(currentRevenue - latestAnnual.value) > 0) {
    const ratio = currentRevenue / latestAnnual.value;
    if (ratio < 0.05 || ratio > 20) {
      checks.push({
        level: "quarantined",
        reason: `${currentLabelKo} ${fmt(currentRevenue / 1e6, 1)}백만 달러가 최신 연간 매출(${latestAnnual.periodEnd}) ${fmt(latestAnnual.value / 1e6, 1)}백만 달러의 ${fmt(ratio * 100, 1)}% 수준으로 붕괴/폭증해 매출 개념 연속성이 의심됩니다`,
      });
    } else if (ratio < 0.2 || ratio > 5) {
      checks.push({
        level: "caution",
        reason: `${currentLabelKo}이 최신 연간 매출(${latestAnnual.periodEnd})의 ${fmt(ratio * 100, 0)}% 수준으로 크게 달라 매출 개념·사업 범위 변화를 확인해야 합니다`,
      });
    }
  }
  const priorAnnual = annuals[annuals.length - 2] ?? null;
  if (latestAnnual && priorAnnual) {
    const ratio = latestAnnual.value / priorAnnual.value;
    if (ratio < 0.05 || ratio > 20) {
      checks.push({
        level: "quarantined",
        reason: `연간 매출이 ${priorAnnual.periodEnd} ${fmt(priorAnnual.value / 1e6, 1)}백만 달러에서 ${latestAnnual.periodEnd} ${fmt(latestAnnual.value / 1e6, 1)}백만 달러로 ${fmt(ratio * 100, 1)}% 수준이 돼 매출 개념 연속성이 의심됩니다`,
      });
    } else if (ratio < 0.2 || ratio > 5) {
      checks.push({
        level: "caution",
        reason: `연간 매출이 전년 대비 ${fmt(ratio * 100, 0)}% 수준으로 크게 변해 매출 개념·사업 범위 변화를 확인해야 합니다`,
      });
    }
  }
  return checks;
}

export interface Band {
  cautionAbove?: number;
  quarantineAbove?: number;
  cautionBelow?: number;
  quarantineBelow?: number;
  unitKo: string;
  aboveReasonKo: string;
  belowReasonKo?: string;
}

/** Two-sided band check with documented thresholds per metric. */
export function bandCheck(
  value: number | null,
  labelKo: string,
  band: Band,
): GateCheck | null {
  if (value === null) return null;
  if (!Number.isFinite(value)) {
    return { level: "quarantined", reason: `${labelKo} 계산값이 유한수가 아닙니다` };
  }
  if (band.quarantineAbove !== undefined && value > band.quarantineAbove) {
    return {
      level: "quarantined",
      reason: `${labelKo} ${fmt(value)}${band.unitKo}가 격리 기준 ${fmt(band.quarantineAbove)}${band.unitKo}를 넘어 ${band.aboveReasonKo}`,
    };
  }
  if (band.quarantineBelow !== undefined && value < band.quarantineBelow) {
    return {
      level: "quarantined",
      reason: `${labelKo} ${fmt(value)}${band.unitKo}가 격리 기준 ${fmt(band.quarantineBelow)}${band.unitKo} 아래로 ${band.belowReasonKo ?? band.aboveReasonKo}`,
    };
  }
  if (band.cautionAbove !== undefined && value > band.cautionAbove) {
    return {
      level: "caution",
      reason: `${labelKo} ${fmt(value)}${band.unitKo}가 주의 기준 ${fmt(band.cautionAbove)}${band.unitKo}를 넘어 ${band.aboveReasonKo}`,
    };
  }
  if (band.cautionBelow !== undefined && value < band.cautionBelow) {
    return {
      level: "caution",
      reason: `${labelKo} ${fmt(value)}${band.unitKo}가 주의 기준 ${fmt(band.cautionBelow)}${band.unitKo} 아래로 ${band.belowReasonKo ?? band.aboveReasonKo}`,
    };
  }
  return null;
}

const MARGIN_BAND: Band = {
  cautionAbove: 100, quarantineAbove: 300,
  cautionBelow: -200, quarantineBelow: -1000,
  unitKo: "%",
  aboveReasonKo: "이익이 매출을 크게 초과해 일회성 이익이거나 매출 분모 개념이 맞지 않을 수 있습니다",
  belowReasonKo: "손실이 매출의 몇 배에 달해 매출 분모 붕괴를 의심해야 합니다",
};
const ROE_BAND: Band = {
  cautionAbove: 100, quarantineAbove: 300,
  cautionBelow: -100, quarantineBelow: -300,
  unitKo: "%",
  aboveReasonKo: "자본이 극소이거나 일회성 이익이 섞였을 수 있어 자본 규모와 함께 봐야 합니다",
  belowReasonKo: "자본이 극소·음수이거나 대규모 손실이 섞였을 수 있어 자본 규모와 함께 봐야 합니다",
};
const SALES_MULTIPLE_BAND: Band = {
  cautionAbove: 50, quarantineAbove: 200, quarantineBelow: 0,
  unitKo: "배",
  aboveReasonKo: "매출 분모가 붕괴했거나 극단적 성장 기대가 반영됐을 수 있습니다",
  belowReasonKo: "매출·기업가치 분모가 음수라 배수를 해석할 수 없습니다",
};

/** Documented bands for the practitioner fundamental keys; the
 * screener reuses the margin/ROE/leverage bands under its own keys. */
export const FUNDAMENTAL_BANDS: Record<string, Band> = {
  psTtm: SALES_MULTIPLE_BAND,
  evSales: SALES_MULTIPLE_BAND,
  peTtm: {
    cautionAbove: 200, quarantineAbove: 1000, unitKo: "배",
    aboveReasonKo: "EPS가 0에 가까워 배수가 불안정합니다",
  },
  earningsYieldPct: {
    cautionAbove: 50, quarantineAbove: 200,
    cautionBelow: -50, quarantineBelow: -200, unitKo: "%",
    aboveReasonKo: "EPS 대비 가격이 극단적으로 낮거나 EPS 일회성 요인이 있을 수 있습니다",
    belowReasonKo: "적자 규모가 시가총액 대비 극단적입니다",
  },
  pb: {
    cautionAbove: 50, quarantineAbove: 200, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "자본이 극소이거나 음수에 가까워 장부가 배수가 불안정합니다",
    belowReasonKo: "자본이 음수라 P/B를 해석할 수 없습니다",
  },
  ptbv: {
    cautionAbove: 100, quarantineAbove: 500, unitKo: "배",
    aboveReasonKo: "유형자본이 극소라 배수가 불안정합니다",
  },
  evEbitda: {
    cautionAbove: 100, quarantineAbove: 500, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "EBITDA가 0에 가까워 배수가 불안정합니다",
    belowReasonKo: "기업가치가 음수라 배수를 해석할 수 없습니다",
  },
  evOperatingIncome: {
    cautionAbove: 100, quarantineAbove: 500, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "영업이익이 0에 가까워 배수가 불안정합니다",
    belowReasonKo: "기업가치가 음수라 배수를 해석할 수 없습니다",
  },
  fcfYieldPct: {
    cautionAbove: 50, quarantineAbove: 200,
    cautionBelow: -50, quarantineBelow: -200, unitKo: "%",
    aboveReasonKo: "FCF가 시가총액 대비 극단적이라 일회성 현금흐름을 의심해야 합니다",
    belowReasonKo: "현금 소진이 시가총액 대비 극단적입니다",
  },
  dividendYieldPct: {
    cautionAbove: 20, quarantineAbove: 50, cautionBelow: 0, unitKo: "%",
    aboveReasonKo: "특별배당이거나 시가총액 기준일이 어긋났을 수 있습니다",
    belowReasonKo: "배당 지급액이 음수로 잡혀 개념을 확인해야 합니다",
  },
  buybackYieldPct: {
    cautionAbove: 30, quarantineAbove: 100, cautionBelow: 0, unitKo: "%",
    aboveReasonKo: "자사주 매입이 시가총액 대비 극단적입니다",
    belowReasonKo: "자사주 매입액이 음수로 잡혀 개념을 확인해야 합니다",
  },
  shareholderYieldPct: {
    cautionAbove: 40, quarantineAbove: 150, cautionBelow: -20, unitKo: "%",
    aboveReasonKo: "주주환원이 시가총액 대비 극단적입니다",
    belowReasonKo: "주주환원 합계가 음수로 잡혀 개념을 확인해야 합니다",
  },
  grossMarginPct: {
    cautionAbove: 100, quarantineAbove: 200,
    cautionBelow: -100, quarantineBelow: -500, unitKo: "%",
    aboveReasonKo: "매출총이익이 매출을 초과해 원가 개념이 맞지 않을 수 있습니다",
    belowReasonKo: "매출원가가 매출의 몇 배라 매출 분모 붕괴를 의심해야 합니다",
  },
  operatingMarginPct: MARGIN_BAND,
  ebitdaMarginPct: MARGIN_BAND,
  netMarginPct: MARGIN_BAND,
  fcfMarginPct: MARGIN_BAND,
  ocfMarginPct: MARGIN_BAND,
  capexIntensityPct: {
    cautionAbove: 100, quarantineAbove: 300, cautionBelow: 0, unitKo: "%",
    aboveReasonKo: "자본적 지출이 매출을 초과해 투자 국면이거나 매출 분모가 작습니다",
    belowReasonKo: "자본적 지출이 음수로 잡혀 개념을 확인해야 합니다",
  },
  sbcRevenuePct: {
    cautionAbove: 100, quarantineAbove: 300, unitKo: "%",
    aboveReasonKo: "주식보상이 매출을 초과해 매출 분모가 작거나 보상 규모가 극단적입니다",
  },
  rdRevenuePct: {
    cautionAbove: 100, quarantineAbove: 300, unitKo: "%",
    aboveReasonKo: "연구개발비가 매출을 초과해 매출 분모가 작거나 개발 국면입니다",
  },
  roePct: ROE_BAND,
  roaPct: {
    cautionAbove: 50, quarantineAbove: 150,
    cautionBelow: -50, quarantineBelow: -150, unitKo: "%",
    aboveReasonKo: "자산 대비 이익이 극단적이라 일회성 이익을 의심해야 합니다",
    belowReasonKo: "자산 대비 손실이 극단적이라 대규모 손상을 의심해야 합니다",
  },
  roicPct: ROE_BAND,
  assetTurnover: {
    cautionAbove: 10, quarantineAbove: 50, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "매출 대비 자산이 극소라 자산 개념 누락을 의심해야 합니다",
    belowReasonKo: "매출이나 자산이 음수라 회전율을 해석할 수 없습니다",
  },
  equityMultiplier: {
    cautionAbove: 50, quarantineAbove: 200, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "자본이 자산 대비 극소라 레버리지 지표가 불안정합니다",
    belowReasonKo: "자본이 음수라 자본승수를 해석할 수 없습니다",
  },
  interestCoverage: {
    cautionAbove: 200, quarantineAbove: 1000, unitKo: "배",
    aboveReasonKo: "이자비용이 0에 가까워 배율이 불안정합니다",
  },
  ebitdaInterestCoverage: {
    cautionAbove: 200, quarantineAbove: 1000, unitKo: "배",
    aboveReasonKo: "이자비용이 0에 가까워 배율이 불안정합니다",
  },
  netDebtEbitda: {
    cautionAbove: 20, quarantineAbove: 100, cautionBelow: -10, unitKo: "배",
    aboveReasonKo: "EBITDA가 0에 가깝거나 차입금이 극단적입니다",
    belowReasonKo: "순현금이 EBITDA의 10배를 넘어 EBITDA 분모를 확인해야 합니다",
  },
  debtAssetsPct: {
    cautionAbove: 100, quarantineAbove: 200, cautionBelow: 0, unitKo: "%",
    aboveReasonKo: "차입금이 총자산을 초과해 자본이 음수이거나 차입금 개념이 겹쳤을 수 있습니다",
    belowReasonKo: "차입금이 음수로 잡혀 개념을 확인해야 합니다",
  },
  liabilitiesAssetsPct: {
    cautionAbove: 100, quarantineAbove: 200, unitKo: "%",
    aboveReasonKo: "총부채가 총자산을 초과해 자본이 음수인 상태입니다",
  },
  currentRatio: {
    cautionAbove: 20, quarantineAbove: 100, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "유동부채가 극소라 비율이 불안정합니다",
    belowReasonKo: "유동자산·유동부채 개념을 확인해야 합니다",
  },
  quickRatio: {
    cautionAbove: 20, quarantineAbove: 100, quarantineBelow: 0, unitKo: "배",
    aboveReasonKo: "유동부채가 극소라 비율이 불안정합니다",
    belowReasonKo: "유동자산·유동부채 개념을 확인해야 합니다",
  },
  cashAssetsPct: {
    cautionAbove: 100, quarantineAbove: 200, cautionBelow: 0, unitKo: "%",
    aboveReasonKo: "현금성자산이 총자산을 초과해 자산 개념 누락을 의심해야 합니다",
    belowReasonKo: "현금성자산이 음수로 잡혀 개념을 확인해야 합니다",
  },
  dsoDays: {
    cautionAbove: 730, quarantineAbove: 3650, cautionBelow: 0, unitKo: "일",
    aboveReasonKo: "매출채권이 연매출의 몇 배라 매출 분모를 확인해야 합니다",
    belowReasonKo: "매출채권이 음수로 잡혀 개념을 확인해야 합니다",
  },
  dioDays: {
    cautionAbove: 730, quarantineAbove: 3650, cautionBelow: 0, unitKo: "일",
    aboveReasonKo: "재고가 연매출원가의 몇 배라 원가 분모를 확인해야 합니다",
    belowReasonKo: "재고자산이 음수로 잡혀 개념을 확인해야 합니다",
  },
  dpoDays: {
    cautionAbove: 730, quarantineAbove: 3650, cautionBelow: 0, unitKo: "일",
    aboveReasonKo: "매입채무가 연매출원가의 몇 배라 원가 분모를 확인해야 합니다",
    belowReasonKo: "매입채무가 음수로 잡혀 개념을 확인해야 합니다",
  },
  cccDays: {
    cautionAbove: 730, quarantineAbove: 3650,
    cautionBelow: -730, quarantineBelow: -3650, unitKo: "일",
    aboveReasonKo: "운전자본 일수가 극단적이라 구성 개념을 확인해야 합니다",
    belowReasonKo: "운전자본 일수가 극단적이라 구성 개념을 확인해야 합니다",
  },
  cashConversionPct: {
    cautionAbove: 500, quarantineAbove: 2000,
    cautionBelow: -500, quarantineBelow: -2000, unitKo: "%",
    aboveReasonKo: "순이익이 0에 가까워 전환율이 불안정합니다",
    belowReasonKo: "순이익이 0에 가까워 전환율이 불안정합니다",
  },
  accrualRatioPct: {
    cautionAbove: 50, quarantineAbove: 200,
    cautionBelow: -50, quarantineBelow: -200, unitKo: "%",
    aboveReasonKo: "발생액이 자산 대비 극단적이라 이익의 질을 의심해야 합니다",
    belowReasonKo: "발생액이 자산 대비 극단적이라 이익의 질을 의심해야 합니다",
  },
  revenueGrowth1yPct: {
    cautionAbove: 200, quarantineAbove: 1000, cautionBelow: -80, unitKo: "%",
    aboveReasonKo: "매출이 한 해에 몇 배가 돼 인수·개념 변화를 확인해야 합니다",
    belowReasonKo: "매출이 한 해에 대부분 사라져 사업 매각·개념 변화를 확인해야 합니다",
  },
  revenueCagr3yPct: {
    cautionAbove: 200, quarantineAbove: 1000, cautionBelow: -80, unitKo: "%",
    aboveReasonKo: "매출 성장률이 극단적이라 인수·개념 변화를 확인해야 합니다",
    belowReasonKo: "매출이 대부분 사라져 사업 매각·개념 변화를 확인해야 합니다",
  },
  revenueCagr5yPct: {
    cautionAbove: 200, quarantineAbove: 1000, cautionBelow: -80, unitKo: "%",
    aboveReasonKo: "매출 성장률이 극단적이라 인수·개념 변화를 확인해야 합니다",
    belowReasonKo: "매출이 대부분 사라져 사업 매각·개념 변화를 확인해야 합니다",
  },
  epsGrowth1yPct: {
    cautionAbove: 500, quarantineAbove: 2000, cautionBelow: -90, unitKo: "%",
    aboveReasonKo: "EPS가 0에 가까운 해와 비교돼 성장률이 불안정합니다",
    belowReasonKo: "EPS가 대부분 사라져 일회성 요인을 확인해야 합니다",
  },
  effectiveTaxRatePct: {
    cautionAbove: 100, quarantineAbove: 500,
    cautionBelow: -100, quarantineBelow: -500, unitKo: "%",
    aboveReasonKo: "세전이익이 0에 가까워 실효세율이 불안정합니다",
    belowReasonKo: "세전이익이 0에 가까워 실효세율이 불안정합니다",
  },
};

/** Screener ratio bands (annual-filing based keys). */
export const SCREENER_BANDS: Record<string, Band> = {
  opMargin: MARGIN_BAND,
  netMargin: MARGIN_BAND,
  roe: ROE_BAND,
  debtRatio: FUNDAMENTAL_BANDS.liabilitiesAssetsPct as Band,
};

/** Denominator sanity: <= 0 quarantines, tiny-relative cautions. */
export function denominatorChecks(
  denominator: number | null,
  denominatorLabelKo: string,
  scale: number | null,
  scaleLabelKo: string,
): GateCheck[] {
  const checks: GateCheck[] = [];
  if (denominator === null) return checks;
  if (denominator <= 0) {
    checks.push({
      level: "quarantined",
      reason: `분모인 ${denominatorLabelKo}이(가) ${fmt(denominator / 1e6, 1)}백만 달러로 0 이하라 비율의 부호·크기를 해석할 수 없습니다`,
    });
    return checks;
  }
  if (scale !== null && scale > 0) {
    const share = denominator / scale;
    if (share < 0.001) {
      checks.push({
        level: "quarantined",
        reason: `분모인 ${denominatorLabelKo}이(가) ${scaleLabelKo}의 ${fmt(share * 100, 2)}%에 불과해 비율이 분모 붕괴로 결정됩니다`,
      });
    } else if (share < 0.01) {
      checks.push({
        level: "caution",
        reason: `분모인 ${denominatorLabelKo}이(가) ${scaleLabelKo}의 ${fmt(share * 100, 1)}%로 극소라 비율이 불안정합니다`,
      });
    }
  }
  return checks;
}

/** Day-change gate: extreme moves need a fresh price basis. */
export function dayChangeGate(
  changePct: number | null,
  basisAt: Date | string | null,
  now: Date,
): GateResult {
  if (changePct === null) return gateFrom([]);
  const basisMs = basisAt === null
    ? null
    : basisAt instanceof Date ? basisAt.getTime() : Date.parse(basisAt);
  const ageDays = basisMs === null || Number.isNaN(basisMs)
    ? null
    : (now.getTime() - basisMs) / 86400000;
  const abs = Math.abs(changePct);
  const stale = ageDays === null || ageDays > 5;
  const basisKo = ageDays === null
    ? "가격 기준 시각이 없어"
    : `가격 기준이 ${fmt(ageDays, 0)}일 전이라`;
  if (stale && abs >= 50) {
    return gateFrom([{
      level: "quarantined",
      reason: `당일 등락률 ${fmt(changePct)}%인데 ${basisKo} 어느 거래일의 움직임인지 확인할 수 없습니다`,
    }]);
  }
  if (stale && abs >= 20) {
    return gateFrom([{
      level: "caution",
      reason: `당일 등락률 ${fmt(changePct)}%인데 ${basisKo} 최신 움직임인지 확인해야 합니다`,
    }]);
  }
  if (!stale && abs > 200) {
    return gateFrom([{
      level: "caution",
      reason: `당일 등락률 ${fmt(changePct)}%로 주식분할 미조정 등 가격 기준을 확인해야 합니다`,
    }]);
  }
  return gateFrom([]);
}

export interface ScreenerGateInput {
  opMargin: number | null;
  netMargin: number | null;
  roe: number | null;
  debtRatio: number | null;
  revenue: { value: number; periodEnd: string } | null;
  revenueHistory: { value: number; periodEnd: string }[];
  net: { value: number; periodEnd: string } | null;
  assets: { value: number; periodEnd: string } | null;
  liabilities: { value: number; periodEnd: string } | null;
  equity: { value: number; periodEnd: string } | null;
  marketCap: number | null;
  asOf: string;
}

export interface ScreenerGates {
  opMargin: GateResult;
  netMargin: GateResult;
  roe: GateResult;
  debtRatio: GateResult;
}

/** The screener's four ratio gates, shared by the screener screen and
 * the quarantine review queue so both judge identically. */
export function screenerGates(input: ScreenerGateInput): ScreenerGates {
  const revChecks = revenueContinuityChecks(
    input.revenue?.value ?? null, input.revenueHistory, "최신 연간 매출",
  );
  const marginGate = (value: number | null, key: string, labelKo: string): GateResult =>
    value === null ? gateFrom([]) : gateFrom([
      bandCheck(value, labelKo, SCREENER_BANDS[key] as Band),
      stalenessCheck(input.revenue?.periodEnd ?? null, input.asOf),
      ...revChecks,
    ]);
  return {
    opMargin: marginGate(input.opMargin, "opMargin", "영업이익률"),
    netMargin: marginGate(input.netMargin, "netMargin", "순이익률"),
    roe: input.roe === null ? gateFrom([]) : gateFrom([
      bandCheck(input.roe, "ROE", SCREENER_BANDS.roe as Band),
      ...denominatorChecks(input.equity?.value ?? null, "자본", input.assets?.value ?? null, "총자산"),
      stalenessCheck(input.net?.periodEnd ?? null, input.asOf, "순이익 기간말"),
      periodSpreadCheck(
        [input.net?.periodEnd ?? null, input.equity?.periodEnd ?? null],
        "순이익·자본 기간말",
      ),
    ] as (GateCheck | null)[]),
    debtRatio: input.debtRatio === null ? gateFrom([]) : gateFrom([
      bandCheck(input.debtRatio, "부채비율", SCREENER_BANDS.debtRatio as Band),
      ...denominatorChecks(input.assets?.value ?? null, "총자산", input.marketCap, "시가총액"),
      stalenessCheck(input.assets?.periodEnd ?? null, input.asOf, "자산 기간말"),
      input.liabilities !== null && input.liabilities.value === 0
        ? {
            level: "quarantined" as const,
            reason: "총부채가 정확히 0으로 잡혀 부채비율 0%는 부채 개념 결측이 0으로 표시된 것으로 보입니다",
          }
        : null,
    ] as (GateCheck | null)[]),
  };
}
