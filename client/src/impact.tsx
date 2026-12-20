// Market-impact interpretation layer.
//
// Every analysis/calculation surface pairs its numbers with a
// conditional reading of what the result would mean for the market:
// the observed fact, the transmission channel (discount rate,
// earnings expectations, risk premium, liquidity/positioning, credit,
// policy expectations), and the counter-scenario that would overturn
// the reading. These are deterministic readings of the stored values
// shown next to them — never forecasts. A number that is missing
// produces no interpretation sentence, matching the "never fill with
// invented values" rule elsewhere in the app.
import { fmtNumber, fmtSigned } from "./lib";

export type ImpactItem = { label: string; text: string };

export function MarketImpact({
  title = "시장 영향 해석",
  items,
  caution,
}: {
  title?: string;
  items: (ImpactItem | null | false | undefined)[];
  caution?: string;
}) {
  const rows = items.filter((i): i is ImpactItem => Boolean(i && i.text));
  if (rows.length === 0) return null;
  return (
    <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <span className="text-sm font-black">{title}</span>
        <span className="border border-[var(--border-strong)] px-1.5 py-px text-[11px] font-bold text-[var(--dim)]">
          조건부 해석 · 예측 아님
        </span>
      </p>
      <ul className="mt-2 space-y-1.5">
        {rows.map((row, i) => (
          <li key={`${i}-${row.label}`} className="text-[13px] leading-relaxed">
            <strong className="font-black">{row.label}</strong>{" "}
            <span className="text-[var(--dim)]">{row.text}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
        {caution
          ?? "위 문장은 표시된 수치가 어떤 경로로 시장에 전달될 수 있는지를 설명합니다. 실제 반응은 이미 가격에 반영된 기대, 동시 발표되는 다른 지표, 포지셔닝에 따라 달라질 수 있습니다."}
      </p>
    </div>
  );
}

// ------------------------------------------------------------ primitives

export const has = (v: number | null | undefined): v is number =>
  v !== null && v !== undefined && Number.isFinite(v);

export const sPct = (v: number | null | undefined, digits = 1): string =>
  has(v) ? fmtSigned(v, digits, "%") : "—";

export const sPp = (v: number | null | undefined, digits = 2): string =>
  has(v) ? fmtSigned(v, digits, "%p") : "—";

/** "표본 상위 12%" / "표본 하위 8%" / "표본 중간 수준" for a percentile. */
export function percentilePhrase(p: number | null | undefined): string {
  if (!has(p)) return "백분위 계산 불가";
  if (p >= 90) return `표본 상위 ${fmtNumber(100 - p, 0)}% 수준`;
  if (p >= 75) return `표본 상위 4분의 1 수준 (백분위 ${fmtNumber(p, 0)})`;
  if (p <= 10) return `표본 하위 ${fmtNumber(p, 0)}% 수준`;
  if (p <= 25) return `표본 하위 4분의 1 수준 (백분위 ${fmtNumber(p, 0)})`;
  return `표본 중간 수준 (백분위 ${fmtNumber(p, 0)})`;
}

export const isExtremePercentile = (p: number | null | undefined): boolean =>
  has(p) && (p >= 90 || p <= 10);

/** Strength wording for a correlation coefficient. */
export function correlationPhrase(v: number): string {
  const a = Math.abs(v);
  const strength = a >= 0.7 ? "강하게" : a >= 0.4 ? "뚜렷하게" : a >= 0.2 ? "약하게" : "거의 무관하게";
  const direction = v > 0 ? "같은 방향으로" : v < 0 ? "반대 방향으로" : "방향성 없이";
  return `${strength} ${direction}`;
}

export function correlationImpact(
  a: string, b: string, v: number | null | undefined, sample?: number,
): ImpactItem | null {
  if (!has(v)) return null;
  const hedge = v <= -0.4
    ? `${a}가 하락하는 구간에서 ${b}가 완충 역할을 할 가능성이 상대적으로 큽니다. 다만 위기 국면에서는 상관이 급변할 수 있어 헤지가 항상 작동한다고 보기는 어렵습니다.`
    : v >= 0.7
      ? `두 자산이 사실상 같은 위험 요인에 노출돼 있어, 함께 보유해도 분산 효과는 제한적입니다. 충격이 오면 동반 하락 가능성이 큽니다.`
      : v >= 0.4
        ? `공통 요인이 상당해 분산 효과는 부분적입니다. 한쪽의 급변이 다른 쪽으로 번지는지 함께 확인해야 합니다.`
        : `연동성이 낮아 분산 효과가 상대적으로 큽니다. 한쪽의 움직임만으로 다른 쪽을 추론하기는 어렵습니다.`;
  return {
    label: `${a} × ${b} 상관 ${fmtNumber(v, 2)}`,
    text: `표본 구간에서 ${correlationPhrase(v)} 움직였습니다${sample ? ` (표본 ${sample}일)` : ""}. ${hedge} 상관은 인과가 아니므로, 공통 원인이 금리·달러·위험선호 중 무엇인지가 실제 전달 경로를 결정합니다.`,
  };
}

/** Beta reading: mechanical sensitivity, not a loss bound. */
export function betaImpact(
  symbol: string, benchmark: string, beta: number | null | undefined, r2?: number | null,
): ImpactItem | null {
  if (!has(beta)) return null;
  const size = beta >= 1.3
    ? "시장보다 크게 증폭돼 움직이는 고베타 종목입니다"
    : beta >= 0.8
      ? "시장과 비슷한 크기로 움직입니다"
      : beta > 0
        ? "시장보다 둔하게 움직이는 저베타 종목입니다"
        : "시장과 반대 방향으로 움직인 구간이 우세했습니다";
  const fit = has(r2)
    ? r2 >= 0.5
      ? ` 시장 요인이 변동 분산의 ${fmtNumber(r2 * 100, 0)}%를 설명해 지수 방향이 이 종목의 단기 흐름을 상당 부분 좌우합니다.`
      : r2 >= 0.25
        ? ` 시장 요인의 설명력은 ${fmtNumber(r2 * 100, 0)}%로, 종목 고유 뉴스(실적·가이던스·규제)의 비중이 더 큽니다.`
        : ` 시장 요인의 설명력이 ${fmtNumber(r2 * 100, 0)}%에 그쳐 지수만으로 이 종목을 설명하기 어렵습니다.`
    : "";
  return {
    label: `베타 ${fmtNumber(beta, 2)}`,
    text: `${benchmark}가 1% 움직일 때 ${symbol}는 기계적으로 약 ${fmtNumber(beta, 2)}% 같은 방향으로 움직여 온 종목으로, ${size}.${fit} 급락장에서는 상관이 높아져 실제 낙폭이 베타 환산보다 커질 수 있습니다.`,
  };
}

export function volatilityImpact(
  label: string, volPct: number | null | undefined, referencePct?: number | null,
): ImpactItem | null {
  if (!has(volPct)) return null;
  const band = volPct >= 40
    ? "매우 높은 변동성 구간으로, 같은 비중이라도 포트폴리오 위험 기여가 큽니다. 손절 거리와 비중을 함께 줄이지 않으면 한 번의 급변으로 계좌 낙폭이 커질 수 있습니다"
    : volPct >= 25
      ? "높은 변동성 구간으로, 실적·정책 이벤트 전후 가격 점프에 취약합니다"
      : volPct >= 15
        ? "시장 평균과 비슷한 변동성 구간입니다"
        : "낮은 변동성 구간으로, 방어적 성격이 강하지만 강세장에서는 지수 대비 뒤처질 수 있습니다";
  const ref = has(referencePct) && referencePct > 0
    ? ` 기준 변동성 ${fmtNumber(referencePct, 1)}%와 비교하면 위험 단위당 비중은 약 ${fmtNumber(referencePct / volPct, 2)}배 수준이 같은 위험을 만듭니다.`
    : "";
  return {
    label,
    text: `연율 변동성 ${fmtNumber(volPct, 1)}%는 ${band}.${ref} 변동성은 군집하는 성질이 있어, 최근 조용했다는 사실이 다음 구간의 안전을 보장하지 않습니다.`,
  };
}

export function drawdownImpact(
  label: string, mddPct: number | null | undefined,
): ImpactItem | null {
  if (!has(mddPct)) return null;
  const recovery = mddPct < 0 ? (1 / (1 + mddPct / 100) - 1) * 100 : 0;
  const depth = mddPct <= -40
    ? "깊은 낙폭을 겪은 이력이 있어, 하락 국면에서 강제 매도·마진콜 같은 비선형 충격이 겹치면 회복이 더뎌질 수 있습니다"
    : mddPct <= -20
      ? "약세장 수준의 낙폭 이력이 있습니다"
      : mddPct <= -10
        ? "조정 수준의 낙폭 이력이 있습니다"
        : "표본 구간 낙폭이 얕아 방어력이 확인되지만, 표본이 강세장에 치우쳤을 가능성을 배제할 수 없습니다";
  return {
    label,
    text: `최대 낙폭 ${sPct(mddPct)}는 ${depth}. 저점에서 원금 회복에는 ${fmtNumber(recovery, 1)}% 상승이 필요하므로, 낙폭이 깊을수록 같은 수익률이라도 회복 부담이 비대칭적으로 커집니다.`,
  };
}

// ------------------------------------------------- practitioner: factors

const FACTOR_CHANNEL: Record<string, string> = {
  momentum:
    "모멘텀은 이익 전망 상향과 자금 유입이 이어지는 국면에서 강하고, 추세가 꺾이는 전환점(금리 급등·경기 변곡)에서는 상위 종목이 한꺼번에 무너지는 '모멘텀 크래시'에 취약합니다. 롱숏이 양(+)이면 시장이 추세 지속에 보상해 왔다는 뜻이고, 음(−)으로 돌아서면 추세 추종 포지션의 청산 압력이 커졌다는 신호로 읽을 수 있습니다",
  reversal:
    "단기 반전은 과잉 반응한 종목에 유동성을 공급하는 대가로 얻는 수익이라, 평상시에는 꾸준히 쌓이지만 유동성이 마르는 스트레스 국면에서는 낙폭이 급격히 커집니다. 롱숏이 양(+)이면 최근 급락 종목의 되돌림이 작동했다는 뜻입니다",
  lowvol:
    "저변동성은 하락장에서 덜 떨어지는 대신 강세장에서는 뒤처지는 경향이 있고, 금리 민감도가 높은 방어주(유틸리티·필수소비재)가 많아 실질금리 상승 국면에서 오히려 약해질 수 있습니다. 롱숏이 양(+)이면 시장이 위험 회피에 보상했다는 뜻입니다",
  lowbeta:
    "저베타는 시장 방향에 대한 노출 자체를 줄이는 전략이라, 지수 하락 시 완충이 되지만 지수 상승 시에는 기회비용이 발생합니다. 롱숏이 양(+)이면 고베타 종목이 감수한 위험만큼 보상받지 못했다는 뜻입니다",
  liquidity:
    "유동성 팩터는 거래대금이 큰 종목과 작은 종목의 차이를 봅니다. 거래대금이 작은 종목은 평상시 프리미엄을 주기도 하지만, 자금 경색 국면에서는 매도 자체가 가격을 무너뜨려 낙폭이 증폭됩니다. 롱숏 방향은 시장이 유동성에 얼마의 값을 매기고 있는지를 보여줍니다",
};

export function factorImpact(f: {
  key: string; labelKo: string;
  longShortAnnReturnPct: number | null; longShortSharpe: number | null;
  longShortMaxDrawdownPct: number | null; longShortHitRatePct: number | null;
  avgTurnoverPct: number | null; months: number;
}): ImpactItem[] {
  const channel = FACTOR_CHANNEL[f.key]
    ?? "이 팩터의 롱숏 수익은 해당 특성에 시장이 보상해 왔는지를 보여줍니다";
  const items: ImpactItem[] = [{
    label: `${f.labelKo} 롱숏 연율 ${sPct(f.longShortAnnReturnPct)}`,
    text: `${channel}. 샤프 ${has(f.longShortSharpe) ? fmtNumber(f.longShortSharpe, 2) : "—"}, 양(+)인 달 비율 ${has(f.longShortHitRatePct) ? `${fmtNumber(f.longShortHitRatePct, 0)}%` : "—"}, 최대 낙폭 ${sPct(f.longShortMaxDrawdownPct)} (최근 ${f.months}개월, 비용 미반영)입니다.`,
  }];
  if (has(f.avgTurnoverPct) && f.avgTurnoverPct >= 50) {
    items.push({
      label: "회전율 주의",
      text: `월 회전율이 ${fmtNumber(f.avgTurnoverPct, 0)}%로 높아, 실제 구현 시 거래비용과 시장 충격이 표시 수익의 상당 부분을 갉아먹을 수 있습니다. 특히 거래대금이 작은 종목이 섞이면 체결 가격이 백테스트와 달라집니다.`,
    });
  }
  if (has(f.longShortMaxDrawdownPct) && f.longShortMaxDrawdownPct <= -20) {
    items.push({
      label: "팩터 낙폭",
      text: `롱숏 최대 낙폭 ${sPct(f.longShortMaxDrawdownPct)}는 이 전략이 시장 중립처럼 보여도 특정 국면에서 큰 손실을 낼 수 있음을 보여줍니다. 같은 팩터에 몰린 포지션이 청산될 때 손실이 자기강화될 수 있습니다.`,
    });
  }
  return items;
}

// ------------------------------------------- practitioner: fundamentals

// Keys where a high sector percentile means "more expensive / weaker".
const HIGHER_IS_WORSE = new Set([
  "psTtm", "peTtm", "pb", "ptbv", "evSales", "evEbitda", "evOperatingIncome",
  "capexIntensityPct", "sbcRevenuePct", "equityMultiplier",
  "netDebtEbitda", "debtAssetsPct", "liabilitiesAssetsPct",
  "dsoDays", "dioDays", "cccDays", "accrualRatioPct",
]);
const VALUATION_MULTIPLES = new Set([
  "psTtm", "peTtm", "pb", "ptbv", "evSales", "evEbitda", "evOperatingIncome",
]);
const YIELDS = new Set([
  "earningsYieldPct", "fcfYieldPct", "dividendYieldPct", "buybackYieldPct",
  "shareholderYieldPct",
]);

export function fundamentalImpact(f: {
  key: string; labelKo: string; value: number | null;
  peerPercentile: number | null; peerSample: number;
  gate?: { status: "ok" | "caution" | "quarantined"; reasons: string[] };
}): string {
  // A quarantined value gets no market narrative: explaining the
  // "consequences" of a denominator collapse would dress a data
  // error up as insight. Verify the input first.
  if (f.gate?.status === "quarantined") {
    return `격리된 값이라 시장 영향 해석을 만들지 않습니다. ${f.gate.reasons.join(" · ")}`;
  }
  if (!has(f.value) || !has(f.peerPercentile) || f.peerSample < 5) {
    return "섹터 표본이 부족하거나 값이 없어 상대 해석을 만들지 않습니다.";
  }
  if (f.gate?.status === "caution") {
    return `주의 값입니다(${f.gate.reasons.join(" · ")}). 아래 해석은 원자료 확인 전까지 잠정적입니다. `
      + fundamentalImpactBody(f);
  }
  return fundamentalImpactBody(f);
}

function fundamentalImpactBody(f: {
  key: string; labelKo: string; value: number | null;
  peerPercentile: number | null; peerSample: number;
}): string {
  if (!has(f.peerPercentile)) {
    return "섹터 표본이 부족하거나 값이 없어 상대 해석을 만들지 않습니다.";
  }
  const p = f.peerPercentile;
  const pos = percentilePhrase(p);
  if (VALUATION_MULTIPLES.has(f.key)) {
    return p >= 75
      ? `섹터 ${pos}로 비싼 편입니다. 시장이 높은 성장·마진 지속을 이미 가격에 반영했다는 뜻이라, 실적이 기대에 못 미치거나 할인율(실질금리)이 오르면 배수 축소로 낙폭이 커질 수 있습니다.`
      : p <= 25
        ? `섹터 ${pos}로 싼 편입니다. 기대가 낮게 깔려 있어 실적이 예상보다 나쁘지 않기만 해도 재평가 여지가 있지만, 싼 데는 성장 둔화·구조적 문제 같은 이유가 있을 수 있어 원인 확인이 먼저입니다.`
        : `섹터 ${pos}로, 배수 자체보다 이익 전망의 방향이 주가를 좌우할 구간입니다.`;
  }
  if (YIELDS.has(f.key)) {
    return p >= 75
      ? `섹터 ${pos}로 현금 수익률이 높습니다. 가격 상승이 없어도 배당·자사주·FCF가 수익의 일부를 만들지만, 수익률이 높은 이유가 주가 급락(분모 효과)인지 현금흐름 개선인지 구분해야 합니다.`
      : p <= 25
        ? `섹터 ${pos}로 현금 수익률이 낮아, 수익의 대부분을 미래 성장과 배수 유지에 의존해야 합니다. 금리 상승 국면에서 상대적으로 취약합니다.`
        : `섹터 ${pos}입니다.`;
  }
  if (HIGHER_IS_WORSE.has(f.key)) {
    return p >= 75
      ? `섹터 ${pos}로 부담이 큰 편입니다. 자금 조달 여건이 나빠지거나 매출이 꺾이면 이 항목이 먼저 압박으로 나타날 수 있어, 신용 스프레드 확대 국면에서 상대 약세 요인이 됩니다.`
      : p <= 25
        ? `섹터 ${pos}로 부담이 가벼운 편입니다. 충격 국면에서 버틸 여력이 상대적으로 크고, 자사주·투자 같은 자본 배분 선택지도 넓습니다.`
        : `섹터 ${pos}입니다.`;
  }
  return p >= 75
    ? `섹터 ${pos}로 강한 편입니다. 이런 우위는 가격 결정력·규모의 경제에서 오는 경우가 많아 이익 전망이 흔들릴 때도 방어력이 있지만, 높은 수준이 이미 주가에 반영됐는지는 밸류에이션과 함께 봐야 합니다.`
    : p <= 25
      ? `섹터 ${pos}로 약한 편입니다. 개선이 확인되면 재평가 폭이 클 수 있지만, 구조적 열위라면 낮은 배수가 정당화될 수 있습니다.`
      : `섹터 ${pos}입니다.`;
}

export function characteristicImpact(c: {
  labelKo: string; peerPercentile: number | null;
  gate?: { status: "ok" | "caution" | "quarantined"; reasons: string[] };
}): string {
  if (c.gate?.status === "quarantined") {
    return `격리된 값이라 상대 위치를 해석하지 않습니다. ${c.gate.reasons.join(" · ")}`;
  }
  if (!has(c.peerPercentile)) return "섹터 표본이 부족해 상대 위치를 해석하지 않습니다.";
  const p = c.peerPercentile;
  const strong = p >= 75;
  const weak = p <= 25;
  if (!strong && !weak) return `섹터 백분위 ${fmtNumber(p, 0)}로 중간 수준이라, 이 특성만으로 방향을 읽기 어렵습니다.`;
  const label = c.labelKo;
  if (label.includes("규모")) {
    return strong
      ? "섹터 내 대형주로, 지수 비중과 기관 자금 흐름의 영향을 크게 받습니다. 시장 전체 자금 유입·유출이 이 종목 가격에 직접 전달됩니다."
      : "섹터 내 소형주로, 지수 자금보다 종목 고유 뉴스와 유동성 여건에 더 민감합니다. 호재·악재 모두 가격 반응이 증폭될 수 있습니다.";
  }
  if (label.includes("모멘텀")) {
    return strong
      ? "섹터 내 추세가 강한 종목입니다. 이익 전망 상향이 동반되면 추세가 이어질 수 있지만, 포지션이 몰린 상태라 기대가 꺾이면 되돌림도 빠릅니다."
      : "섹터 내 추세가 약한 종목입니다. 악재가 상당 부분 반영됐을 수 있으나, 추세 반전은 이익 전망의 방향 전환이 확인될 때 나타나는 경우가 많습니다.";
  }
  if (label.includes("저변동성") || label.includes("저레버리지")) {
    return strong
      ? "방어적 특성이 강한 종목입니다. 시장 하락·신용 경색 국면에서 상대적으로 덜 흔들릴 가능성이 크지만, 강세장에서는 뒤처질 수 있습니다."
      : "방어적 특성이 약한 종목입니다. 시장 충격이 오면 낙폭과 자금 조달 부담이 함께 커질 수 있어 비중 관리가 중요합니다.";
  }
  if (label.includes("퀄리티")) {
    return strong
      ? "수익성 우위가 뚜렷합니다. 경기 둔화 국면에서 이익 방어력이 상대적으로 크고, 시장이 질(quality)에 프리미엄을 주는 국면에서 자금이 몰릴 수 있습니다."
      : "수익성이 섹터 평균에 못 미칩니다. 마진 개선이 확인되지 않으면 밸류에이션 할인 요인이 됩니다.";
  }
  if (label.includes("밸류")) {
    return strong
      ? "이익·현금흐름 대비 가격이 낮은 편입니다. 기대가 낮아 서프라이즈의 비대칭성이 유리할 수 있지만, 싼 이유(성장 둔화·일회성 이익)를 먼저 확인해야 합니다."
      : "이익·현금흐름 대비 가격이 높은 편입니다. 성장 기대가 가격에 많이 반영돼 있어, 전망 하향이나 금리 상승 시 배수 축소 폭이 커질 수 있습니다.";
  }
  return `섹터 백분위 ${fmtNumber(p, 0)}입니다.`;
}

// --------------------------------- market tables (rates/credit/macro)

export type MarketRowLike = {
  labelKo: string; value: number | null; unit: string;
  change1m: number | null; change1y: number | null; percentile: number | null;
};

const changeWord = (v: number | null, up: string, down: string): string =>
  !has(v) || v === 0 ? "뚜렷한 변화가 없어" : v > 0 ? up : down;

/**
 * Per-row market reading for the practitioner market tables and the
 * yield/credit screen. Keyword-matched on the Korean label; the
 * sentence always states the channel and the counter-scenario.
 */
export function marketRowImpact(row: MarketRowLike): string {
  const { labelKo: label, value, change1m, percentile } = row;
  if (!has(value)) return "값이 없어 해석을 만들지 않습니다.";
  const pos = percentilePhrase(percentile);
  const extreme = isExtremePercentile(percentile);

  if (label.includes("물가 모멘텀")) {
    // value = YoY, change1m = 3m annualized, change1y = 6m annualized.
    const m3 = change1m;
    const accel = has(m3) ? m3 - value : null;
    const momentum = !has(accel)
      ? "최근 모멘텀을 계산할 수 없어 전년동월비만으로는 정책 경로를 읽기 어렵습니다"
      : accel > 0.3
        ? `최근 3개월 연율 ${fmtNumber(m3, 2)}%가 전년동월비보다 높아 물가 압력이 다시 가속하는 모습입니다. 이 흐름이 이어지면 연준의 완화 기대가 후퇴하고 실질금리·달러가 올라 성장주 배수에 부담이 될 수 있습니다`
        : accel < -0.3
          ? `최근 3개월 연율 ${fmtNumber(m3, 2)}%가 전년동월비보다 낮아 물가 압력이 둔화하는 모습입니다. 둔화가 이어지면 완화 기대가 살아나 할인율 하락을 통해 주가에 우호적이지만, 둔화의 원인이 수요 위축이면 이익 전망 하향이 이를 상쇄할 수 있습니다`
          : `최근 3개월 연율 ${fmtNumber(m3, 2)}%가 전년동월비와 비슷해 물가 흐름이 횡보하고 있습니다. 시장은 다음 발표의 서프라이즈 방향에 민감해집니다`;
    return `전년동월비 ${fmtNumber(value, 2)}%. ${momentum}.`;
  }
  if (label.includes("샴")) {
    return value >= 0.5
      ? `샴 지표 ${fmtNumber(value, 2)}%p로 역사적 침체 신호 구간(0.50%p 이상)에 들어왔습니다. 시장은 완화 기대를 키우겠지만, 침체가 현실화되면 이익 전망 하향과 신용 스프레드 확대가 금리 하락의 효과를 압도할 수 있습니다.`
      : `샴 지표 ${fmtNumber(value, 2)}%p로 침체 신호 구간(0.50%p) 아래입니다. 노동시장이 급격히 식지는 않았다는 뜻이라, 연준이 서둘러 완화할 명분은 약하고 금리 경로는 물가 쪽에 더 민감해집니다.`;
  }
  if (label.includes("선도금리")) {
    return `${changeWord(change1m, "최근 한 달 상승해", "최근 한 달 하락해")} 시장은 이 구간의 정책금리를 ${fmtNumber(value, 2)}%로 가격에 반영하고 있습니다 (${pos}). 선도금리가 오르면 할인율 상승으로 고배수 성장주가 먼저 압박받고, 내리면 완화 기대가 배수를 지지하지만 그 배경이 경기 둔화 우려이면 이익 하향이 상쇄 요인이 됩니다.${extreme ? " 표본 극단에 있어 작은 뉴스에도 되돌림 폭이 커질 수 있습니다." : ""}`;
  }
  if (label.includes("실질금리")) {
    return `실질금리 ${fmtNumber(value, 2)}% (${pos}). 실질금리는 주식 밸류에이션의 할인율을 직접 움직입니다. ${changeWord(change1m, "상승 흐름이 이어지면", "하락 흐름이 이어지면")} ${has(change1m) && change1m > 0 ? "미래 이익의 현재가치가 줄어 고배수 종목과 금·신흥국 자산에 부담이 커집니다" : "할인율 부담이 줄며 배수 확장과 위험자산 선호를 지지할 수 있습니다"}. 다만 실질금리 하락이 성장 공포 때문이면 이익 전망 하향이 동반될 수 있습니다.`;
  }
  if (label.includes("손익분기") || label.includes("기대인플레이션")) {
    return `시장 내재 인플레이션 ${fmtNumber(value, 2)}% (${pos}). ${value > 2.5 ? "연준 목표 2%를 뚜렷이 웃돌아, 시장은 물가 재가속 또는 인플레이션 프리미엄을 가격에 넣고 있습니다. 이 수준이 고착되면 명목금리 하단이 높아져 배수 확장이 제한됩니다" : value < 1.8 ? "연준 목표를 밑돌아 시장은 디스인플레이션을 반영하고 있습니다. 물가 부담이 줄어 완화 여지가 생기지만, 수요 위축 신호일 가능성도 함께 봐야 합니다" : "연준 목표 부근에서 앵커링된 모습이라, 물가 자체보다 실질금리·이익 전망이 시장 방향을 좌우하기 쉽습니다"}. 유동성 프리미엄이 섞여 있어 순수한 기대값은 아닙니다.`;
  }
  if (label.includes("곡률")) {
    return `곡률 ${fmtSigned(value, 0, "bp")} (${pos}). ${value > 0 ? "중간 만기가 상대적으로 비싼(수익률 낮은) 상태로, 시장이 중기 구간 완화 가능성을 반영할 때 나타납니다" : "중간 만기가 상대적으로 싼 상태로, 중기 구간의 긴축 지속 또는 발행 부담이 반영됐을 수 있습니다"}. 곡률 자체보다 단기·장기 금리 중 어느 쪽이 움직여 만들었는지가 주식시장 전달 경로를 결정합니다.`;
  }
  if (label.includes("기울기") || label.includes("금리차")) {
    return value < 0
      ? `금리차가 ${fmtSigned(value, label.includes("bp") || row.unit === "bp" ? 0 : 2, row.unit === "bp" ? "bp" : "%p")}로 역전 상태입니다. 역전은 긴축이 성장에 부담을 주는 국면에서 나타나 왔고 은행의 예대마진에도 불리합니다. 역전이 해소되는 방식이 중요합니다. 단기금리 하락(완화 기대)으로 풀리면 위험자산에 우호적일 수 있지만, 장기금리 급등으로 풀리면 할인율 부담이 커집니다.`
      : `금리차가 ${fmtSigned(value, row.unit === "bp" ? 0 : 2, row.unit === "bp" ? "bp" : "%p")}로 정상 기울기입니다 (${pos}). ${changeWord(change1m, "최근 가팔라져", "최근 평탄해져")} ${has(change1m) && change1m > 0 ? "성장 기대나 기간 프리미엄 상승이 반영되는지, 장기금리 상승이 할인율을 밀어올리는지 구분해야 합니다" : "완화 기대 후퇴나 성장 우려 중 어느 쪽이 주도하는지가 주식 반응을 가릅니다"}.`;
  }
  if (label.includes("OAS") || label.includes("격차") || label.includes("비율") || label.includes("Baa")) {
    if (label.includes("비율")) {
      return `하이일드/투자등급 비율 ${fmtNumber(value, 2)}배 (${pos}). 비율이 오르면 신용 위험이 낮은 등급에 집중되고 있다는 뜻으로, 경기 민감·차입 의존 기업이 먼저 압박받는 국면입니다. 비율이 내리면 위험 선호가 하위 등급까지 번지는 모습입니다.`;
    }
    const widening = has(change1m) && change1m > 0;
    return `${pos}입니다. ${widening ? "최근 한 달 스프레드가 벌어져 신용시장이 위험을 다시 가격 매기고 있습니다. 확대가 이어지면 차입 비용 상승이 이익과 자사주 여력을 줄이고, 하이일드·소형주·경기민감주가 먼저 약해지기 쉽습니다" : "최근 한 달 스프레드가 좁아지거나 안정돼 신용 여건이 위험자산을 지지하고 있습니다"}. ${has(percentile) && percentile <= 25 ? "표본 하위 수준이라 신용 위험에 대한 보상이 얇습니다. 충격이 오면 스프레드가 벌어질 공간이 커 주식 낙폭을 증폭할 수 있습니다." : has(percentile) && percentile >= 75 ? "표본 상위 수준이라 이미 상당한 위험이 가격에 반영됐습니다. 추가 악재가 없으면 스프레드 축소가 주식 반등을 이끌 수 있습니다." : ""}`;
  }
  if (label.includes("주식 베타")) {
    return `SPY가 1% 오를 때 이 스프레드는 평균 ${fmtSigned(value, 1, "bp")} 움직여 왔습니다. ${value < 0 ? `즉 SPY가 1% 하락하면 스프레드가 약 ${fmtNumber(Math.abs(value), 1)}bp 벌어지는 관계로, 주식과 신용이 같은 충격에 함께 흔들린다는 뜻입니다. 신용을 보유한 포트폴리오는 주식 하락장에서 분산 효과를 기대하기 어렵습니다` : "주식과 스프레드의 연동이 약하거나 반대라, 신용이 주식과 다른 요인(발행 수급 등)에 움직이고 있습니다"}. 회귀 관계일 뿐 인과는 아닙니다.`;
  }
  if (label.includes("NFCI") || label.includes("금융여건") || label.includes("금융스트레스")) {
    return `${value > 0 ? "양수라 평균보다 긴축적인 금융여건입니다. 차입·발행 비용이 높아 기업 투자와 자사주에 부담이 되고, 여건이 더 조여지면 이익 전망 하향으로 이어질 수 있습니다" : "음수라 평균보다 완화적인 금융여건입니다. 자금 조달이 쉬워 배수와 신용 스프레드를 지지하지만, 완화적 여건이 오래가면 레버리지와 자산 가격 과열이 쌓일 수 있습니다"} (${pos}). 이 지수는 주가·스프레드를 포함하므로 시장 움직임과 기계적으로 연동됩니다.`;
  }
  if (label.includes("VIX")) {
    return `VIX ${fmtNumber(value, 1)} (${pos}). ${value >= 25 ? "옵션시장이 큰 변동을 가격에 넣고 있어, 헤지 수요와 포지션 축소가 겹치면 하락이 증폭될 수 있습니다. 반대로 악재가 이미 반영돼 작은 호재에도 숏커버 반등이 나올 수 있는 구간입니다" : value <= 15 ? "변동성 프리미엄이 낮아 시장이 안정을 가격에 반영하고 있습니다. 헤지 비용이 싸지만, 예상 밖 충격이 오면 변동성 급등과 함께 포지션 청산이 몰릴 수 있습니다" : "변동성 프리미엄이 중간 수준이라, 이벤트 전후로 방향성이 갈리기 쉽습니다"}. VIX는 지수 수준이 아니라 내재변동성입니다.`;
  }
  if (label.includes("달러")) {
    return `달러지수 ${fmtNumber(value, 1)} (${pos}). ${changeWord(change1m, "달러 강세가 이어지면", "달러 약세가 이어지면")} ${has(change1m) && change1m > 0 ? "미국 기업의 해외 매출 환산 이익이 줄고, 원자재·신흥국 자산과 달러 부채 기업의 부담이 커집니다" : "미국 기업의 해외 이익 환산이 유리해지고 원자재·신흥국 자산에 자금이 돌아올 수 있습니다"}. 달러 움직임의 원인이 금리차인지 안전자산 수요인지에 따라 주식 반응이 달라집니다.`;
  }
  if (label.includes("실업률") && !label.includes("청구")) {
    return `실업률 ${fmtNumber(value, 1)}% (${pos}). ${changeWord(change1m, "상승 흐름이면", "하락·안정 흐름이면")} ${has(change1m) && change1m > 0 ? "노동시장 냉각이 완화 기대를 키우지만, 상승 속도가 빠르면 소비와 이익 전망 하향이 금리 하락 효과를 압도할 수 있습니다" : "고용이 버티는 동안 소비와 이익이 지지되지만, 연준이 긴축을 오래 유지할 명분도 남습니다"}. 수준보다 변화 속도가 시장 반응을 좌우합니다.`;
  }
  if (label.includes("고용") && label.includes("증가")) {
    return `최근 3개월 평균 월 ${fmtNumber(value, 0)}천 명 증가입니다. ${value >= 200 ? "고용 창출이 강해 소비·이익에는 우호적이지만, 임금 압력이 남으면 완화 기대가 후퇴할 수 있습니다" : value >= 80 ? "노동 수요가 식어 가는 속도로, 급격한 위축 없이 완화 여지가 생기는 조합에 가깝습니다" : value > 0 ? "고용 증가가 약해져 수요 둔화 신호가 강해지고 있습니다. 완화 기대와 이익 하향 우려가 충돌하는 구간입니다" : "고용이 줄고 있어 침체 우려가 커지는 구간입니다. 금리 하락보다 이익·신용 충격이 시장을 지배하기 쉽습니다"}.`;
  }
  if (label.includes("실업수당")) {
    return `신규 청구 4주 평균 ${fmtNumber(value, 0)}건 (${pos}). 청구는 노동시장의 가장 빠른 신호 중 하나라, ${has(percentile) && percentile >= 75 ? "높은 수준이 이어지면 해고 확산으로 읽혀 완화 기대와 이익 우려가 동시에 커집니다" : "낮은 수준이 유지되면 해고가 제한적이라는 뜻이라 소비 하방이 지지됩니다"}. 주간 변동이 커 4주 평균의 방향으로 읽어야 합니다.`;
  }
  if (label.includes("참가율")) {
    return `경제활동참가율 ${fmtNumber(value, 1)}% (${pos}). 참가율이 오르면 노동 공급이 늘어 임금 압력을 낮추면서 성장을 지지하는 조합이 되고, 내리면 같은 실업률이라도 노동시장이 더 타이트하다는 뜻이라 임금·물가 압력이 남을 수 있습니다.`;
  }
  return `${pos}입니다. ${changeWord(change1m, "최근 한 달 상승해", "최근 한 달 하락해")} 이 지표가 움직이는 방향이 금리·이익·위험선호 중 어느 경로로 전달되는지를 함께 봐야 시장 반응을 읽을 수 있습니다.`;
}

// ------------------------------------------------------- macro indicators

const INDICATOR_CHANNELS: [RegExp, string, string][] = [
  [/실질금리|TIPS/i,
    "실질금리가 오르면 주식 할인율이 높아져 고배수 종목과 금에 부담이 커집니다",
    "실질금리가 내리면 할인율 부담이 줄며 배수 확장을 지지하지만, 하락 배경이 성장 공포이면 이익 하향이 상쇄할 수 있습니다"],
  [/국채|수익률|금리|연방기금|정책금리/i,
    "금리가 오르면 할인율과 차입 비용이 함께 높아져 고배수·차입 의존 종목에 부담이 커집니다",
    "금리가 내리면 할인율과 차입 비용이 낮아져 배수와 신용을 지지하지만, 하락 배경이 경기 위축이면 이익 하향이 상쇄할 수 있습니다"],
  [/스프레드|OAS|신용/i,
    "스프레드가 벌어지면 신용시장이 위험을 다시 가격 매기는 것으로, 차입 비용 상승이 이익과 자사주 여력을 줄이고 하이일드·소형주가 먼저 약해지기 쉽습니다",
    "스프레드가 좁아지면 신용 여건이 위험자산을 지지합니다. 다만 표본 하위 수준에서는 위험 보상이 얇아 충격 시 벌어질 공간이 큽니다"],
  [/실업|고용|일자리|구인|임금/i,
    "노동시장 지표의 상승은 지표 종류에 따라 해석이 갈립니다. 실업·청구 상승은 수요 냉각과 완화 기대를, 고용·임금 상승은 소비 지지와 긴축 장기화 압력을 함께 만듭니다",
    "노동시장 지표의 하락은 실업 하락이면 소비·이익 지지와 긴축 명분을, 고용 증가 둔화이면 완화 기대와 이익 우려를 함께 만듭니다"],
  [/물가|CPI|PCE|인플레이션/i,
    "물가가 오르면 연준 완화 기대가 후퇴하고 실질금리·달러가 올라 배수에 부담이 될 수 있습니다",
    "물가가 내리면 완화 기대가 살아나 할인율 하락을 통해 주가에 우호적이지만, 둔화 원인이 수요 위축이면 이익 하향이 상쇄할 수 있습니다"],
  [/GDP|성장|생산|제조|산업/i,
    "성장이 강하면 매출·이익 전망에 우호적이지만, 물가 압력이 남으면 금리 부담이 함께 커질 수 있습니다",
    "성장이 약해지면 이익 전망 하향이 금리 하락의 효과를 압도할 수 있습니다"],
  [/소비|소매|개인소득|저축/i,
    "소비·소득이 강하면 기업 매출 전망이 지지되지만, 물가 압력이 남으면 긴축 장기화 요인이 됩니다",
    "소비·소득이 약해지면 매출 전망 하향으로 이어지기 쉽고, 금리 하락 기대만으로 상쇄하기 어렵습니다"],
  [/주택|모기지|착공|허가/i,
    "주택 지표가 강하면 건설·자재·금융 섹터와 가계 자산 효과에 우호적이지만, 금리 민감도가 커 정책 변화에 빠르게 반응합니다",
    "주택 지표가 약해지면 금리 부담이 실물로 전달되고 있다는 신호로, 관련 섹터와 신용 여건에 부담이 됩니다"],
  [/달러|환율|원\/달러/i,
    "달러가 강해지면 미국 기업의 해외 이익 환산이 줄고 원자재·신흥국 자산 부담이 커집니다",
    "달러가 약해지면 해외 이익 환산이 유리해지고 원자재·신흥국 자산에 자금이 돌아올 수 있습니다"],
  [/유가|WTI|원유|에너지 가격/i,
    "유가가 오르면 에너지 섹터 이익에는 우호적이지만, 물가와 소비자 실질소득에는 부담이 돼 금리 경로를 통해 시장 전체에 전달됩니다",
    "유가가 내리면 물가 부담이 줄고 소비자 여력이 늘지만, 하락 배경이 수요 위축이면 경기 신호로 읽힙니다"],
  [/VIX|변동성/i,
    "변동성이 오르면 헤지 수요와 포지션 축소가 겹쳐 하락이 증폭될 수 있습니다. 반대로 악재가 이미 반영돼 숏커버 반등이 나올 수 있는 구간이기도 합니다",
    "변동성이 낮으면 시장이 안정을 반영한 상태입니다. 헤지 비용은 싸지만 예상 밖 충격 시 포지션 청산이 몰릴 수 있습니다"],
  [/M2|통화|유동성|지준|대차대조표/i,
    "유동성이 늘면 자금 조달 여건이 완화돼 배수와 신용 스프레드를 지지하지만, 물가 압력으로 이어지면 정책 반전 요인이 됩니다",
    "유동성이 줄면 자금 조달 비용이 오르고 위험자산 선호가 위축되기 쉽습니다"],
  [/무역|수출|수입|경상/i,
    "무역 지표의 변화는 GDP 기여도와 달러, 그리고 수출 기업의 이익 전망을 통해 전달됩니다. 기여도 항목은 다음 분기에 되돌려지기 쉬워 시장은 지속성을 할인해 읽습니다",
    "무역 지표의 변화는 GDP 기여도와 달러, 그리고 수출 기업의 이익 전망을 통해 전달됩니다. 기여도 항목은 다음 분기에 되돌려지기 쉬워 시장은 지속성을 할인해 읽습니다"],
];

/**
 * Reading for a selected macro indicator: where the latest value sits
 * in the selected window, which way it moved, and the channel through
 * which that kind of indicator reaches markets.
 */
export function indicatorImpact(args: {
  titleKo: string; latest: number | null; mean: number | null;
  percentile: number | null; change: number | null; rangeLabel: string;
}): string {
  const { titleKo, latest, mean, percentile, change, rangeLabel } = args;
  if (!has(latest)) return "최신 관측이 없어 해석을 만들지 않습니다.";
  const channel = INDICATOR_CHANNELS.find(([re]) => re.test(titleKo));
  const span = rangeLabel.endsWith("대비") ? `${rangeLabel}` : `${rangeLabel} 동안`;
  const direction = !has(change) || change === 0
    ? `${span} 뚜렷한 변화가 없어, 수준 자체보다 다음 발표의 서프라이즈 방향이 시장 반응을 정하기 쉽습니다.`
    : change > 0
      ? `${span} 상승했습니다. ${channel ? channel[1] : "이 지표의 상승이 금리·이익·위험선호 중 어느 경로로 전달되는지를 특정해야 시장 반응을 읽을 수 있습니다"}.`
      : `${span} 하락했습니다. ${channel ? channel[2] : "이 지표의 하락이 금리·이익·위험선호 중 어느 경로로 전달되는지를 특정해야 시장 반응을 읽을 수 있습니다"}.`;
  const position = has(percentile)
    ? ` 선택 기간 기준 ${percentilePhrase(percentile)}${has(mean) ? `, 기간 평균 ${fmtNumber(mean, Math.abs(mean) >= 1000 ? 0 : 2)}와 비교하면 ${latest > mean ? "평균 위" : latest < mean ? "평균 아래" : "평균 수준"}입니다` : ""}.${isExtremePercentile(percentile) ? " 표본 극단에 있어 작은 뉴스에도 되돌림 폭이 커질 수 있고, 극단 자체가 이미 가격에 반영됐을 가능성을 함께 봐야 합니다." : ""}`
    : "";
  return `${direction}${position} 관측 기간과 발표 시점이 다르므로, 시장 반응은 발표 시점의 예상 대비 서프라이즈로 나타납니다.`;
}
