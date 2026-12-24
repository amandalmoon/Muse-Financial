// Practitioner analysis screens: single-stock risk/technicals/TTM
// fundamentals with sector peers, comps and characteristics, plus
// DCF / position-sizing / Black-Scholes calculators; and market
// breadth, characteristic factors, cross-asset correlations, rates,
// credit and macro momentum. Everything is computed server-side from
// stored rows (practitioner.ts) except the calculators, whose inputs
// are the server figures plus explicit user assumptions shown next to
// the result. Missing values render as —, never zero.
import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtNumber, fmtSigned } from "./lib";
import { Chip, EmptyState, GateBadge, MultiSeriesChart, SectionTitle } from "./components";
import { FORMULAS, Formula } from "./formula";
import { bsGreeks, dcfPerShare } from "@space/server/finance-math";
import {
MarketImpact, betaImpact, characteristicImpact, correlationImpact,
drawdownImpact, factorImpact, fundamentalImpact, has, marketRowImpact,
sPct, volatilityImpact, type ImpactItem,
} from "./impact";

const FIELDS = actionFields<typeof Actions>();

type Stock = ApiResponse<typeof api, "getPractitionerStock">;
type Market = ApiResponse<typeof api, "getPractitionerMarket">;
type TableRow = Market["rates"][number];

const inputCls =
  "w-full border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 text-sm";
const labelCls = "mb-1 block text-[12px] font-bold text-[var(--dim)]";
const thCls = "px-2 py-1.5 text-right font-bold";
const tdCls = "tnum px-2 py-1.5 text-right font-mono";

function Notes({ notes }: { notes: string[] }) {
  return (
    <ul className="mt-3 space-y-1 text-[12px] leading-relaxed text-[var(--dim)]">
      {notes.map((n) => <li key={n}>· {n}</li>)}
    </ul>
  );
}

function Signed({ value, digits = 1, suffix = "%" }: {
  value: number | null; digits?: number; suffix?: string;
}) {
  if (value === null || !Number.isFinite(value)) return <span className="text-[var(--dim)]">—</span>;
  const color = value > 0 ? "text-[var(--up)]" : value < 0 ? "text-[var(--down)]" : "";
  const arrow = value > 0 ? "▲ " : value < 0 ? "▼ " : "";
  return <span className={`tnum font-semibold ${color}`}>{arrow}{fmtSigned(value, digits, suffix)}</span>;
}

const num = (v: number | null, digits = 2, suffix = ""): string =>
  v === null || !Number.isFinite(v) ? "—" : `${fmtNumber(v, digits)}${suffix}`;

const money = (v: number | null): string => {
  if (v === null || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "−" : "";
  const a = Math.abs(v);
  if (a >= 1e12) return `${sign}$${fmtNumber(a / 1e12, 2)}조`;
  if (a >= 1e9) return `${sign}$${fmtNumber(a / 1e9, 1)}B`;
  if (a >= 1e6) return `${sign}$${fmtNumber(a / 1e6, 1)}M`;
  return `${sign}$${fmtNumber(a, 0)}`;
};

function StatGrid({ items }: { items: [string, ReactNode][] }) {
  return (
    <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-3 lg:grid-cols-4">
      {items.map(([label, value]) => (
        <div key={label} className="bg-[var(--surface)] px-3 py-2.5">
          <p className="text-[12px] font-bold text-[var(--dim)]">{label}</p>
          <p className="mt-0.5 text-[15px] font-black leading-snug">{value}</p>
        </div>
      ))}
    </div>
  );
}

function NumInput({ label, value, onChange, step }: {
  label: string; value: string; onChange: (v: string) => void; step?: string;
}) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <input
        type="number" inputMode="decimal" step={step ?? "any"} value={value}
        aria-label={label} className={inputCls}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
const parseNum = (s: string): number | null => {
  const n = Number(s);
  return s.trim() === "" || !Number.isFinite(n) ? null : n;
};

// ---------------------------------------------------------------- stock

function RiskTables({ d }: { d: Stock }) {
  return (
    <>
      <SectionTitle right={
        <span className="text-xs text-[var(--dim)]">
          벤치마크 {d.benchmark} · 무위험수익률 DGS3MO {num(d.riskFreePct, 2, "%")} ({d.riskFreeDate ?? "—"})
        </span>
      }>
        위험·수익 (배당 제외 가격수익률)
      </SectionTitle>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-collapse text-[13px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">기간</th>
              <th className={thCls}>연율 수익률 (기하)</th><th className={thCls}>변동성</th>
              <th className={thCls}>샤프</th><th className={thCls}>소르티노</th>
              <th className={thCls}>칼마 (3년만)</th><th className={thCls}>최대 낙폭</th>
              <th className={thCls}>상승일 비율</th><th className={thCls}>표본</th>
            </tr>
          </thead>
          <tbody>
            {d.riskWindows.map((w) => (
              <tr key={w.labelKo} className="border-b border-[var(--border)]">
                <td className="px-2 py-1.5 font-bold">
                  {w.labelKo}
                  <span className="block text-[11px] font-medium text-[var(--dim)]">{w.from ?? "—"} ~ {w.to ?? "—"}</span>
                </td>
                <td className={tdCls}><Signed value={w.annReturnPct} /></td>
                <td className={tdCls}>{num(w.annVolPct, 1, "%")}</td>
                <td className={tdCls}>{num(w.sharpe)}</td>
                <td className={tdCls}>{num(w.sortino)}</td>
                <td className={tdCls}>{num(w.calmar)}</td>
                <td className={tdCls}><Signed value={w.maxDrawdownPct} /></td>
                <td className={tdCls}>{num(w.hitRatePct, 1, "%")}</td>
                <td className={tdCls}>{w.sample}일</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[860px] border-collapse text-[13px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">시장 민감도·꼬리위험</th>
              <th className={thCls}>베타</th><th className={thCls}>알파 (연율)</th>
              <th className={thCls}>R²</th><th className={thCls}>상관</th>
              <th className={thCls}>추적오차</th><th className={thCls}>정보비율</th>
              <th className={thCls}>상승 포착</th><th className={thCls}>하락 포착</th>
              <th className={thCls}>VaR 95</th><th className={thCls}>CVaR 95</th>
              <th className={thCls}>VaR 99</th><th className={thCls}>왜도</th>
              <th className={thCls}>초과 첨도</th>
            </tr>
          </thead>
          <tbody>
            {d.riskWindows.map((w) => (
              <tr key={w.labelKo} className="border-b border-[var(--border)]">
                <td className="px-2 py-1.5 font-bold">{w.labelKo}</td>
                <td className={tdCls}>{num(w.beta)}</td>
                <td className={tdCls}><Signed value={w.alphaAnnPct} /></td>
                <td className={tdCls}>{num(w.r2)}</td>
                <td className={tdCls}>{num(w.correlation)}</td>
                <td className={tdCls}>{num(w.trackingErrorPct, 1, "%")}</td>
                <td className={tdCls}>{num(w.informationRatio)}</td>
                <td className={tdCls}>{num(w.upCapturePct, 0, "%")}</td>
                <td className={tdCls}>{num(w.downCapturePct, 0, "%")}</td>
                <td className={tdCls}>{num(w.var95Pct, 2, "%")}</td>
                <td className={tdCls}>{num(w.cvar95Pct, 2, "%")}</td>
                <td className={tdCls}>{num(w.var99Pct, 2, "%")}</td>
                <td className={tdCls}>{num(w.skewness)}</td>
                <td className={tdCls}>{num(w.excessKurtosis)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
        VaR/CVaR은 역사적 시뮬레이션(일별 손실 분포의 백분위·꼬리 평균)입니다. 연율 수익률은 기하(복리) 연율,
        알파는 무위험수익률 차감 후 시장모형 절편의 산술 연율 환산(일별 절편×252), 포착률은 벤치마크 상승일·하락일
        기하 연율 수익률의 비율입니다. 칼마는 3년 창(756거래일)에서만 계산합니다.
      </p>
      {(() => {
        const w = d.riskWindows[2] ?? d.riskWindows[d.riskWindows.length - 1];
        if (!w) return null;
        const items: (ImpactItem | null)[] = [
          betaImpact(d.symbol, d.benchmark, w.beta, w.r2),
          volatilityImpact("1년 변동성", w.annVolPct),
          has(w.sharpe) ? {
            label: `샤프 ${fmtNumber(w.sharpe, 2)} · 소르티노 ${has(w.sortino) ? fmtNumber(w.sortino, 2) : "—"}`,
            text: w.sharpe >= 1
              ? "위험 단위당 수익이 높았던 구간입니다. 이런 구간 뒤에는 자금 유입으로 배수가 높아져, 같은 실적에도 기대수익률이 낮아지는 경우가 많습니다. 과거 샤프가 미래 수익을 보장하지는 않습니다."
              : w.sharpe >= 0
                ? "위험을 감수한 만큼의 보상이 보통 수준이었던 구간입니다. 무위험수익률이 높은 환경에서는 현금·단기채와 비교한 상대 매력이 주가 방향의 기준이 됩니다."
                : "위험을 감수하고도 무위험수익률에 못 미친 구간입니다. 시장이 이 종목의 위험에 보상하지 않았다는 뜻이라, 실적 전망의 전환이 확인되기 전에는 반등이 기술적 되돌림에 그칠 수 있습니다.",
          } : null,
          has(w.alphaAnnPct) ? {
            label: `알파 연율 ${sPct(w.alphaAnnPct)}`,
            text: w.alphaAnnPct > 0
              ? `시장 움직임으로 설명되지 않는 초과 수익이 있었습니다. 다만 알파는 표본 구간과 벤치마크 선택에 민감하고, 팩터(모멘텀·퀄리티) 노출이 섞여 있을 수 있어 종목 고유 우위로 단정하기 어렵습니다.`
              : `시장 움직임으로 설명되는 것보다 성과가 나빴습니다. 지수가 오르는 국면에서도 이 종목이 뒤처졌다면, 시장이 이익 전망이나 밸류에이션을 할인하고 있다는 신호로 읽을 수 있습니다.`,
          } : null,
          has(w.upCapturePct) && has(w.downCapturePct) ? {
            label: `상승 포착 ${fmtNumber(w.upCapturePct, 0)}% · 하락 포착 ${fmtNumber(w.downCapturePct, 0)}%`,
            text: w.downCapturePct < w.upCapturePct
              ? "오를 때 더 오르고 내릴 때 덜 내린 비대칭 구조였습니다. 이런 구조가 유지되면 하락장 자금이 이 종목으로 몰릴 수 있지만, 포착률은 국면이 바뀌면 빠르게 뒤집힙니다."
              : "내릴 때 더 내리고 오를 때 덜 오른 비대칭 구조였습니다. 시장이 반등해도 회복이 더딜 수 있어, 비중을 늘리기 전에 비대칭의 원인(레버리지·이익 민감도)을 확인해야 합니다.",
          } : null,
          has(w.cvar95Pct) ? {
            label: `CVaR 95 ${fmtNumber(w.cvar95Pct, 2)}%`,
            text: `나쁜 5% 거래일의 평균 손실이 하루 ${fmtNumber(Math.abs(w.cvar95Pct), 2)}% 수준이었습니다. 이런 꼬리 손실이 며칠 이어지면 손절·마진 규정에 걸린 자금의 강제 매도가 겹쳐 낙폭이 자기강화될 수 있습니다. VaR은 최대 손실이 아닙니다.`,
          } : null,
          drawdownImpact("최대 낙폭 (1년)", w.maxDrawdownPct),
          has(w.skewness) && (w.skewness < -0.5 || has(w.excessKurtosis) && w.excessKurtosis > 3) ? {
            label: "꼬리 분포",
            text: `왜도 ${fmtNumber(w.skewness, 2)}, 초과 첨도 ${has(w.excessKurtosis) ? fmtNumber(w.excessKurtosis, 2) : "—"}로, 평소보다 급락·급등 같은 극단 움직임이 잦은 분포입니다. 정규분포를 가정한 위험 계산이 실제 손실을 과소평가할 수 있어, 옵션 헤지 비용이 비싸게 매겨지는 종목입니다.`,
          } : null,
        ];
        return <MarketImpact title="위험·수익 결과의 시장 영향" items={items} />;
      })()}
    </>
  );
}

function Technicals({ d }: { d: Stock }) {
  const t = d.technicals;
  const rows: [string, ReactNode][] = [
    ["SMA 20 / 50 / 200", `${num(t.sma20)} / ${num(t.sma50)} / ${num(t.sma200)}`],
    ["50일선 대비", <Signed key="a" value={t.distSma50Pct} />],
    ["200일선 대비", <Signed key="b" value={t.distSma200Pct} />],
    ["50·200일선 배열", t.goldenCross === null ? "—" : t.goldenCross ? "50일선 위 (골든크로스 상태)" : "50일선 아래 (데드크로스 상태)"],
    ["EMA 12 / 26", `${num(t.ema12)} / ${num(t.ema26)}`],
    ["MACD / 시그널 / 히스토그램", `${num(t.macd)} / ${num(t.macdSignal)} / ${num(t.macdHist)}`],
    ["RSI 14 (Wilder)", num(t.rsi14, 1)],
    ["ATR 14", `${num(t.atr14)} (${num(t.atrPct, 2, "%")})`],
    ["볼린저 밴드 (20, 2σ)", `${num(t.bollLower)} ~ ${num(t.bollUpper)}`],
    ["볼린저 %B / 밴드폭", `${num(t.bollPctB, 1, "%")} / ${num(t.bollBandwidthPct, 1, "%")}`],
    ["스토캐스틱 %K / %D", `${num(t.stochK, 1)} / ${num(t.stochD, 1)}`],
    ["OBV 20일 기울기 (평균거래량 정규화)", num(t.obvSlope20, 3)],
    ["VWAP 20일 / 60일 (전형가격)", `${num(t.vwap20)} / ${num(t.vwap60)}`],
    ["거래량 20일/60일 비율", num(t.volumeRatio20v60)],
    ["52주 고점 / 저점", `${num(t.high52w)} / ${num(t.low52w)}`],
    ["52주 고점 대비", <Signed key="c" value={t.distHigh52wPct} />],
    ["52주 저점 대비", <Signed key="d" value={t.distLow52wPct} />],
    ["모멘텀 12-1개월", <Signed key="e" value={t.momentum12_1Pct} />],
  ];
  return (
    <>
      <SectionTitle right={<span className="text-xs text-[var(--dim)]">기준일 {d.lastDate ?? "—"} 종가 기준</span>}>
        기술적 지표
      </SectionTitle>
      <div className="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <p key={label} className="flex items-baseline justify-between gap-4 border-b border-[var(--border)] py-1.5 text-sm">
            <span className="font-bold text-[var(--dim)]">{label}</span>
            <span className="tnum text-right font-mono font-semibold">{value}</span>
          </p>
        ))}
      </div>
      <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div>
          <p className="text-[12px] font-black text-[var(--dim)]">기간 수익률 (배당 제외)</p>
          <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {t.returns.map((r) => (
              <span key={r.labelKo}>{r.labelKo} <Signed value={r.valuePct} /></span>
            ))}
          </p>
        </div>
        <div>
          <p className="text-[12px] font-black text-[var(--dim)]">상대강도 vs {d.benchmark}</p>
          <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {t.relativeStrength.map((r) => (
              <span key={r.labelKo}>{r.labelKo} <Signed value={r.valuePct} /></span>
            ))}
          </p>
        </div>
      </div>
      <MarketImpact
        title="기술적 지표의 시장 영향"
        items={[
          has(t.distSma200Pct) ? {
            label: `200일선 대비 ${sPct(t.distSma200Pct)}`,
            text: t.distSma200Pct > 10
              ? "장기 추세선 위에 크게 떠 있어 추세 추종 자금이 붙기 쉬운 위치입니다. 다만 이격이 클수록 평균 회귀 압력이 커져, 악재 하나에 추세선까지의 되돌림 폭이 커질 수 있습니다."
              : t.distSma200Pct > 0
                ? "장기 추세선 위에 있어 기관 자금이 비중을 유지하기 쉬운 위치입니다. 추세선 이탈 여부가 단기 수급의 분기점이 됩니다."
                : t.distSma200Pct > -10
                  ? "장기 추세선 아래에 있어 추세 추종 자금의 매수 유인이 약한 위치입니다. 반등이 나와도 추세선 부근에서 매물에 막히기 쉽습니다."
                  : "장기 추세선 아래로 크게 밀려 있어 하락 추세가 자리 잡은 상태입니다. 저점 매수는 이익 전망의 전환 같은 펀더멘털 확인 없이는 떨어지는 칼을 잡는 형태가 될 수 있습니다.",
          } : null,
          t.goldenCross !== null ? {
            label: t.goldenCross ? "50일선이 200일선 위" : "50일선이 200일선 아래",
            text: t.goldenCross
              ? "중기 추세가 장기 추세보다 강하다는 뜻으로, 추세 기반 전략의 매수 신호로 쓰입니다. 신호 자체보다 거래량과 상대강도가 동반되는지가 지속성을 가릅니다."
              : "중기 추세가 장기 추세보다 약하다는 뜻으로, 추세 기반 전략에서는 비중 축소 신호로 쓰입니다. 횡보장에서 잦은 교차는 거짓 신호가 될 수 있습니다.",
          } : null,
          has(t.rsi14) ? {
            label: `RSI 14 · ${fmtNumber(t.rsi14, 1)}`,
            text: t.rsi14 >= 70
              ? "과매수 구간으로, 단기 차익 매물이 나오기 쉬운 위치입니다. 강한 추세에서는 과매수가 오래 지속될 수 있어 RSI만으로 하락을 단정할 수는 없습니다."
              : t.rsi14 <= 30
                ? "과매도 구간으로, 기술적 반등이 나오기 쉬운 위치입니다. 다만 하락 추세에서는 과매도가 더 깊어질 수 있어 반등의 질은 거래량으로 확인해야 합니다."
                : "중립 구간으로, 과열도 침체도 아닌 상태입니다. 방향은 실적·정책 같은 외부 촉매가 정하기 쉽습니다.",
          } : null,
          has(t.macdHist) ? {
            label: `MACD 히스토그램 ${fmtSigned(t.macdHist, 2)}`,
            text: t.macdHist > 0
              ? "단기 모멘텀이 중기 평균보다 강해지는 구간입니다. 히스토그램이 줄어들기 시작하면 상승 속도가 둔화한다는 조기 신호로 읽힙니다."
              : "단기 모멘텀이 중기 평균보다 약해지는 구간입니다. 히스토그램이 0으로 수렴하면 하락 속도 둔화 신호로 읽힙니다.",
          } : null,
          has(t.bollBandwidthPct) ? {
            label: `볼린저 밴드폭 ${fmtNumber(t.bollBandwidthPct, 1)}% · %B ${has(t.bollPctB) ? fmtNumber(t.bollPctB, 0) : "—"}`,
            text: t.bollBandwidthPct < 10
              ? "변동성이 압축된 상태로, 방향이 정해지면 큰 움직임으로 이어지는 경우가 많습니다. 압축 자체는 방향을 알려주지 않으므로 실적·정책 일정을 함께 봐야 합니다."
              : has(t.bollPctB) && t.bollPctB > 100
                ? "주가가 상단 밴드 밖에 있어 단기 과열 신호입니다. 밴드 안으로 되돌아오는 조정 압력이 생기기 쉽습니다."
                : has(t.bollPctB) && t.bollPctB < 0
                  ? "주가가 하단 밴드 밖에 있어 단기 과매도 신호입니다. 되돌림 반등이 나오기 쉽지만 추세 하락이면 밴드를 타고 내려갈 수 있습니다."
                  : "밴드폭이 보통 수준이라 변동성 압축·확장 어느 쪽 신호도 강하지 않습니다.",
          } : null,
          has(t.volumeRatio20v60) ? {
            label: `거래량 20일/60일 ${fmtNumber(t.volumeRatio20v60, 2)}배`,
            text: t.volumeRatio20v60 >= 1.3
              ? "최근 거래가 평소보다 활발해 포지션 교체가 일어나고 있습니다. 가격 방향과 함께 보면, 상승 동반이면 신규 자금 유입, 하락 동반이면 청산 압력으로 읽힙니다."
              : t.volumeRatio20v60 <= 0.7
                ? "거래가 한산해 가격 발견이 약한 상태입니다. 작은 주문에도 가격이 크게 움직일 수 있어 호가 스프레드와 체결 충격에 주의해야 합니다."
                : "거래량이 평소 수준이라 수급의 특이 신호는 약합니다.",
          } : null,
          has(t.momentum12_1Pct) ? {
            label: `모멘텀 12-1개월 ${sPct(t.momentum12_1Pct)}`,
            text: t.momentum12_1Pct > 20
              ? "장기 추세가 강한 종목으로 모멘텀 팩터 자금의 편입 대상입니다. 추세 전환 국면에서는 이 자금의 동시 청산이 낙폭을 키울 수 있습니다."
              : t.momentum12_1Pct < -20
                ? "장기 추세가 약한 종목으로, 모멘텀 자금의 회피 대상입니다. 반전은 이익 전망 상향 같은 펀더멘털 전환이 선행하는 경우가 많습니다."
                : "장기 추세가 뚜렷하지 않아 팩터 자금의 방향성 베팅 대상은 아닙니다.",
          } : null,
          has(t.distHigh52wPct) ? {
            label: `52주 고점 대비 ${sPct(t.distHigh52wPct)}`,
            text: t.distHigh52wPct > -5
              ? "고점 부근이라 신고가 돌파 시 추세 매수가 붙을 수 있지만, 고점 매물과 차익 실현이 겹치는 자리이기도 합니다."
              : t.distHigh52wPct < -30
                ? "고점에서 크게 밀려 있어, 반등 시마다 고점 매수자의 본전 매도가 저항으로 작용할 수 있습니다."
                : "고점과 저점 사이 중간 구간으로, 가격대 자체의 수급 신호는 약합니다.",
          } : null,
        ]}
        caution="기술적 지표는 가격·거래량의 변환일 뿐 새로운 정보가 아닙니다. 시장 영향은 추세 추종·손절·헤지 같은 기계적 자금 흐름을 통해서 나타나며, 실적·정책 뉴스 앞에서는 쉽게 무효화됩니다."
      />
    </>
  );
}

function Fundamentals({ d }: { d: Stock }) {
  const groups = useMemo(() => {
    const map = new Map<string, Stock["fundamentals"]>();
    for (const f of d.fundamentals) {
      const list = map.get(f.groupKo) ?? [];
      list.push(f);
      map.set(f.groupKo, list);
    }
    return [...map.entries()];
  }, [d.fundamentals]);
  return (
    <>
      <SectionTitle right={
        <span className="text-xs text-[var(--dim)]">
          재무 기간말 {d.finPeriodEnd ?? "—"} · 제출 {d.finFiled ?? "—"} · 섹터 표본 {d.peerCount}종목
        </span>
      }>
        재무 실무 지표 (TTM · 섹터 상대)
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        SEC 공시에서 구성한 TTM 기준입니다. 백분위는 같은 GICS 섹터({d.peerSector ?? "미분류"}) 내 위치이며,
        표본이 적으면 백분위를 그대로 믿지 마세요. 금융·부동산처럼 영업이익·EBITDA 개념이 맞지 않는 업종은
        해당 지표가 비거나 해석이 다릅니다.
      </p>
      <p className="mt-1.5 text-sm leading-relaxed">
        <span className="font-black">비현실성 게이트</span>{" "}
        <span className="text-[var(--dim)]">
          이 종목 정상 {d.gateSummary.ok}개 · 주의 {d.gateSummary.caution}개 · 격리 {d.gateSummary.quarantined}개
          (섹터 피어 값 중 격리 {d.gateSummary.peerQuarantined}개·주의 {d.gateSummary.peerCaution}개).
          격리값은 원계산값과 사유를 그대로 보이되 백분위·중앙값·comps에서 제외하고, 주의값은 comps에서만 제외합니다.
        </span>
      </p>
      <Formula {...FORMULAS.dupontRoic} />
      {groups.map(([group, rows]) => (
        <div key={group} className="mt-4">
          <h3 className="text-sm font-black">{group}</h3>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-[13px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5 text-left font-bold">지표</th>
                  <th className={thCls}>값</th>
                  <th className={thCls}>섹터 중앙값</th>
                  <th className="px-2 py-1.5 text-left font-bold">섹터 백분위</th>
                  <th className={thCls}>표본</th>
                  <th className="px-2 py-1.5 text-left font-bold">시장 영향 해석</th>
                  <th className="px-2 py-1.5 text-left font-bold">산식</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((f) => (
                  <tr key={f.key} className="border-b border-[var(--border)] align-top">
                    <td className="px-2 py-1.5 font-bold">
                      {f.labelKo}{" "}
                      <GateBadge gate={f.gate} />
                      {f.gate.status !== "ok" && (
                        <span className="mt-0.5 block max-w-72 text-[11px] font-normal leading-snug text-[var(--dim)]">
                          {f.gate.reasons.join(" · ")}
                        </span>
                      )}
                    </td>
                    <td className={`${tdCls} font-black`}>
                      {f.value === null ? "—" : `${fmtNumber(f.value, f.unit === "일" ? 0 : 2)}${f.unit}`}
                    </td>
                    <td className={tdCls}>
                      {f.peerMedian === null ? "—" : `${fmtNumber(f.peerMedian, f.unit === "일" ? 0 : 2)}${f.unit}`}
                    </td>
                    <td className="px-2 py-1.5">
                      {f.gate.status === "quarantined" ? (
                        <span className="text-[12px] font-bold text-[var(--bad)]">격리 — 순위 제외</span>
                      ) : f.peerPercentile === null ? (
                        <span className="text-[var(--dim)]">—</span>
                      ) : (
                        <span className="flex items-center gap-2">
                          <span className="h-2.5 w-20 shrink-0 bg-[var(--surface-alt)]">
                            <span className="block h-full bg-[var(--bronze)]"
                              style={{ width: `${Math.min(100, Math.max(0, f.peerPercentile))}%` }} />
                          </span>
                          <span className="tnum font-mono">{fmtNumber(f.peerPercentile, 0)}</span>
                        </span>
                      )}
                    </td>
                    <td className={tdCls}>
                      {f.peerSample}
                      {f.peerQuarantined > 0 && (
                        <span className="block text-[11px] text-[var(--bad)]">
                          격리 {f.peerQuarantined} 제외
                        </span>
                      )}
                      {f.peerCaution > 0 && (
                        <span className="block text-[11px] text-[var(--warn)]">
                          주의 {f.peerCaution}
                        </span>
                      )}
                    </td>
                    <td className="min-w-64 px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
                      {fundamentalImpact(f)}
                    </td>
                    <td className="min-w-44 px-2 py-1.5 text-[12px] text-[var(--dim)]">{f.formulaKo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <p className="text-sm font-black">구성 기준</p>
        <ul className="mt-1.5 space-y-1 text-[13px] leading-relaxed text-[var(--dim)]">
          {d.fundamentalBasis.map((b) => <li key={b}>· {b}</li>)}
        </ul>
        {d.missing.length > 0 && (
          <p className="mt-2 text-[13px] leading-relaxed">
            <span className="font-black">계산 불가 {d.missing.length}개:</span>{" "}
            <span className="text-[var(--dim)]">{d.missing.join(" · ")}</span>
            <span className="block text-[12px] text-[var(--dim)]">
              입력 개념이 없거나 업종 특성상 해당되지 않는 지표입니다. 추정으로 채우지 않습니다.
            </span>
          </p>
        )}
      </div>
    </>
  );
}

function CompsAndProfile({ d }: { d: Stock }) {
  return (
    <>
      <SectionTitle right={<span className="text-xs text-[var(--dim)]">섹터 회귀 · 적정가치 아님</span>}>
        상대가치 회귀 (컴프스)
      </SectionTitle>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[680px] border-collapse text-[13px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">모형</th>
              <th className={thCls}>실제 배수</th><th className={thCls}>섹터 관계 예측</th>
              <th className={thCls}>프리미엄</th><th className={thCls}>R²</th>
              <th className={thCls}>표본</th>
              <th className="px-2 py-1.5 text-left font-bold">해석</th>
            </tr>
          </thead>
          <tbody>
            {d.comps.map((c) => (
              <tr key={c.labelKo} className="border-b border-[var(--border)] align-top">
                <td className="px-2 py-1.5 font-bold">{c.labelKo}</td>
                <td className={tdCls}>{num(c.actual)}배</td>
                <td className={tdCls}>{c.predicted === null ? "—" : `${fmtNumber(c.predicted, 2)}배`}</td>
                <td className={tdCls}><Signed value={c.premiumPct} /></td>
                <td className={tdCls}>{num(c.r2)}</td>
                <td className={tdCls}>
                  {c.sample}
                  {c.excludedFlagged > 0 && (
                    <span className="block text-[11px] text-[var(--warn)]">
                      주의·격리 {c.excludedFlagged} 제외
                    </span>
                  )}
                </td>
                <td className="px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)]">{c.noteKo}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <MarketImpact
        title="상대가치 결과의 시장 영향"
        items={d.comps.map((c) => has(c.premiumPct) ? {
          label: `${c.labelKo} 프리미엄 ${sPct(c.premiumPct)}`,
          text: c.premiumPct > 20
            ? `섹터의 마진·성장 관계로 설명되는 수준보다 비싸게 거래되고 있습니다. 시장이 이 종목에 회귀 변수가 담지 못한 성장·해자·자본 배분을 인정하고 있다는 뜻일 수 있지만, 그만큼 기대가 높아 실적 실망 시 프리미엄 축소가 낙폭을 키울 수 있습니다.${has(c.r2) && c.r2 < 0.3 ? ` 다만 모형 설명력 R² ${fmtNumber(c.r2, 2)}가 낮아 프리미엄 수치 자체의 신뢰도는 제한적입니다.` : ""}`
            : c.premiumPct < -20
              ? `섹터 관계보다 싸게 거래되고 있습니다. 시장이 회귀 변수 밖의 위험(소송·구조 변화·지배구조 등)을 할인하고 있거나, 재평가 여지가 남아 있다는 뜻입니다. 할인 원인이 해소되는지가 주가 반응을 결정합니다.${has(c.r2) && c.r2 < 0.3 ? ` 다만 모형 설명력 R² ${fmtNumber(c.r2, 2)}가 낮아 할인 수치 자체의 신뢰도는 제한적입니다.` : ""}`
              : "섹터의 마진·성장 관계와 대체로 일치하는 가격입니다. 상대가치만으로는 방향을 읽기 어렵고, 이익 전망의 변화가 주가를 좌우할 구간입니다.",
        } : null)}
      />

      <SectionTitle right={<span className="text-xs text-[var(--dim)]">백분위 높을수록 해당 특성이 강함</span>}>
        특성 프로파일 (섹터 내)
      </SectionTitle>
      <ul className="space-y-2">
        {d.characteristics.map((c) => (
          <li key={c.labelKo} className="text-sm">
            <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <span className="w-52 shrink-0 font-bold">{c.labelKo}</span>
              <span className="tnum font-mono font-black">
                {c.unit === "달러" ? money(c.value) : num(c.value, 1, c.unit)}
              </span>
              <GateBadge gate={c.gate} showReasons />
              <span className="text-[12px] text-[var(--dim)]">
                {c.gate.status === "quarantined"
                  ? "격리 — 순위 제외"
                  : `백분위 ${c.peerPercentile === null ? "—" : fmtNumber(c.peerPercentile, 0)}`}
                {" "}· 표본 {c.peerSample}
                {c.peerQuarantined > 0 ? ` (격리 ${c.peerQuarantined} 제외)` : ""}
              </span>
            </span>
            <span className="mt-1 block h-2.5 w-full bg-[var(--surface-alt)]">
              <span className="block h-full bg-[var(--bronze)]"
                style={{ width: `${c.peerPercentile === null ? 0 : Math.min(100, Math.max(0, c.peerPercentile))}%` }} />
            </span>
            <span className="mt-0.5 block text-[12px] text-[var(--dim)]">{c.noteKo}</span>
            <span className="mt-0.5 block text-[12px] leading-relaxed">
              <strong className="font-bold">시장 영향</strong>{" "}
              <span className="text-[var(--dim)]">{characteristicImpact(c)}</span>
            </span>
          </li>
        ))}
      </ul>

      <SectionTitle right={<span className="text-xs text-[var(--dim)]">1년 베타 {num(d.calculatorInputs.beta252)} 기계 환산</span>}>
        스트레스 시나리오
      </SectionTitle>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[480px] border-collapse text-[13px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">{d.benchmark} 변동</th>
              <th className={thCls}>implied 종목 변동</th>
              <th className={thCls}>implied 가격</th>
            </tr>
          </thead>
          <tbody>
            {d.stress.map((s) => (
              <tr key={s.benchmarkMovePct} className="border-b border-[var(--border)]">
                <td className="px-2 py-1.5 font-bold"><Signed value={s.benchmarkMovePct} digits={0} /></td>
                <td className={tdCls}><Signed value={s.impliedMovePct} /></td>
                <td className={tdCls}>{s.impliedPrice === null ? "—" : `$${fmtNumber(s.impliedPrice, 2)}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[12px] text-[var(--dim)]">
        실제 하락장에서는 상관과 베타가 변하므로 손실 상한이 아닙니다.
      </p>
      <MarketImpact
        title="스트레스 시나리오의 시장 영향"
        items={[
          betaImpact(d.symbol, d.benchmark, d.calculatorInputs.beta252),
          (() => {
            const down10 = d.stress.find((s) => s.benchmarkMovePct === -10);
            return down10 && has(down10.impliedMovePct) ? {
              label: `${d.benchmark} −10% 시나리오`,
              text: `기계 환산으로는 ${sPct(down10.impliedMovePct)} 하락이 됩니다. 실제 약세장에서는 신용 스프레드 확대와 유동성 위축이 겹쳐 베타가 커지는 경향이 있어, 이 수치는 손실의 하한에 가깝게 읽어야 합니다. 반대로 실적 방어력이 확인되면 시장보다 덜 떨어지는 쪽으로 어긋날 수 있습니다.`,
            } : null;
          })(),
        ]}
      />
    </>
  );
}

// ------------------------------------------------------------ calculators

function Calculators({ d }: { d: Stock }) {
  const ci = d.calculatorInputs;
  const impliedShares = ci.dilutedShares !== null && ci.dilutedShares > 0
    ? ci.dilutedShares
    : d.marketCap !== null && d.close !== null && d.close > 0
      ? d.marketCap / d.close : null;
  const [growth, setGrowth] = useState("10");
  const [discount, setDiscount] = useState("9");
  const [terminal, setTerminal] = useState("3");
  const [dcfYears, setDcfYears] = useState(5);
  const [account, setAccount] = useState("100000");
  const [riskPct, setRiskPct] = useState("1");
  const [atrMult, setAtrMult] = useState("2");
  const [targetVol, setTargetVol] = useState("15");
  const [strike, setStrike] = useState(d.close !== null ? String(Math.round(d.close)) : "");
  const [days, setDays] = useState("30");
  const [optVol, setOptVol] = useState(ci.vol252Pct !== null ? ci.vol252Pct.toFixed(1) : "");
  const [divYield, setDivYield] = useState("0");
  const [optType, setOptType] = useState<"call" | "put">("call");

  const dcf = (g: number, r: number, tg: number): number | null =>
    dcfPerShare({
      fcffTtm: ci.fcffTtm, netDebt: ci.netDebt,
      minorityInterest: ci.minorityInterest, dilutedShares: impliedShares,
      growthPct: g, discountPct: r, terminalGrowthPct: tg, years: dcfYears,
    });
  const g = parseNum(growth); const r = parseNum(discount); const tg = parseNum(terminal);
  const dcfValue = g !== null && r !== null && tg !== null ? dcf(g, r, tg) : null;
  const dcfError = ci.fcffTtm === null || ci.fcffTtm <= 0
    ? "TTM FCFF(FCF+세후 이자비용)가 없거나 음수라 이 단순 DCF를 적용할 수 없습니다. 이자비용·실효세율을 확인할 수 없으면 FCFF를 만들지 않습니다."
    : ci.netDebt === null || impliedShares === null
      ? "순차입금 또는 주식수가 없어 주당 가치를 계산할 수 없습니다."
      : g === null || r === null || tg === null
        ? "성장률·할인율·영구성장률을 모두 입력하세요."
        : r <= tg || r <= 0 || g <= -100
          ? "할인율은 영구성장률보다 크고 양수여야 하며, 성장률은 -100%보다 커야 합니다."
          : "";

  const acct = parseNum(account); const risk = parseNum(riskPct);
  const mult = parseNum(atrMult); const tVol = parseNum(targetVol);
  const stopDistance = ci.atr14 !== null && mult !== null && mult > 0
    ? ci.atr14 * mult : null;
  const shares = acct !== null && acct > 0 && risk !== null && risk > 0
    && stopDistance !== null && stopDistance > 0
    ? Math.floor((acct * risk / 100) / stopDistance) : null;
  const positionValue = shares !== null && d.close !== null ? shares * d.close : null;
  const volWeight = tVol !== null && tVol > 0 && ci.vol252Pct !== null && ci.vol252Pct > 0
    ? (tVol / ci.vol252Pct) * 100 : null;
  const sizeError = ci.atr14 === null
    ? "ATR을 계산할 OHLC가 부족합니다."
    : acct === null || acct <= 0 || risk === null || risk <= 0 || mult === null || mult <= 0
      ? "계좌 규모·위험 비율·ATR 배수는 양수로 입력하세요."
      : "";

  const k = parseNum(strike); const dte = parseNum(days);
  const vol = parseNum(optVol); const q = parseNum(divYield);
  const bs = (() => {
    if (d.close === null || d.close <= 0 || k === null || k <= 0
      || dte === null || dte <= 0 || dte > 3650
      || vol === null || vol <= 0 || vol > 500
      || q === null || q < -20 || q > 50) return null;
    return bsGreeks(optType, {
      S: d.close, K: k, T: dte / 365, vol: vol / 100,
      rate: (d.riskFreePct ?? 0) / 100, q: q / 100,
    });
  })();
  const bsError = bs === null
    ? "행사가는 양수, 만기 일수는 1~3650일, 변동성은 0 초과 500% 이하, 배당수익률은 -20~50%로 입력하세요."
    : "";

  return (
    <>
      <SectionTitle right={<span className="text-xs text-[var(--dim)]">가정은 직접 바꿔 확인</span>}>
        계산기
      </SectionTitle>

      <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <h3 className="text-sm font-black">DCF 민감도 (TTM FCFF 기준)</h3>
        <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          입력: TTM FCFF {money(ci.fcffTtm)} (FCF {money(ci.fcfTtm)}+세후 이자비용) · 순차입금 {money(ci.netDebt)} ·
          비지배지분 {money(ci.minorityInterest)} · 현재 EV {money(ci.enterpriseValue)} ·
          주식수 {impliedShares === null ? "—" : `${fmtNumber(impliedShares / 1e9, 2)}B주 (${ci.dilutedShares !== null ? "희석 가중평균" : "시가총액÷주가 대체"})`}.
          FCFF를 WACC로 할인해 기업가치를 구하고 순차입금·비지배지분을 빼는 정의입니다.
          FCFF가 일정 성장률로 자란다고 가정한 단순 모형이라, 성장·마진·재투자 가정을 직접 바꿔 봐야 합니다.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <NumInput label="FCFF 성장률 (%/년)" value={growth} onChange={setGrowth} />
          <NumInput label="할인율 WACC (%)" value={discount} onChange={setDiscount} />
          <NumInput label="영구성장률 (%)" value={terminal} onChange={setTerminal} />
          <div>
            <span className={labelCls}>예측 기간</span>
            <div className="flex gap-1.5">
              {[5, 10].map((y) => (
                <Chip key={y} label={`${y}년`} active={dcfYears === y} onClick={() => setDcfYears(y)} />
              ))}
            </div>
          </div>
        </div>
        <Formula {...FORMULAS.dcf} />
        {dcfError ? (
          <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">{dcfError}</p>
        ) : (
          <>
            <p className="mt-3 text-sm">
              주당 가치 <span className="tnum text-[18px] font-black">${fmtNumber(dcfValue, 2)}</span>
              {d.close !== null && dcfValue !== null && (
                <> · 현재가 대비 <Signed value={(dcfValue / d.close - 1) * 100} /></>
              )}
            </p>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[480px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5 text-left font-bold">할인율 \ 영구성장률</th>
                    {[-1, -0.5, 0, 0.5, 1].map((off) => (
                      <th key={off} className={thCls}>{tg !== null ? `${fmtNumber(tg + off, 1)}%` : "—"}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[-1, -0.5, 0, 0.5, 1].map((roff) => (
                    <tr key={roff} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-bold">{r !== null ? `${fmtNumber(r + roff, 1)}%` : "—"}</td>
                      {[-1, -0.5, 0, 0.5, 1].map((toff) => {
                        const v = g !== null && r !== null && tg !== null
                          ? dcf(g, r + roff, tg + toff) : null;
                        return (
                          <td key={toff} className={`${tdCls} ${roff === 0 && toff === 0 ? "bg-[var(--surface-alt)] font-black" : ""}`}>
                            {v === null ? "—" : `$${fmtNumber(v, 0)}`}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <MarketImpact
              title="DCF 결과의 시장 영향"
              items={[
                dcfValue !== null && d.close !== null && d.close > 0 ? {
                  label: `주당 가치 $${fmtNumber(dcfValue, 2)} · 현재가 대비 ${sPct((dcfValue / d.close - 1) * 100)}`,
                  text: dcfValue > d.close * 1.2
                    ? "입력한 가정이 맞다면 시장 가격이 현금흐름 가치보다 낮다는 뜻입니다. 다만 시장은 이 계산에 없는 위험(경쟁·규제·자본 지출 증가)을 할인하고 있을 수 있어, 괴리 자체가 매수 신호는 아닙니다. 가정을 보수적으로 바꿔도 괴리가 남는지가 핵심입니다."
                    : dcfValue < d.close * 0.8
                      ? "입력한 가정으로는 시장 가격이 현금흐름 가치를 웃돕니다. 시장은 더 높은 성장이나 낮은 할인율을 반영하고 있다는 뜻이라, 성장 기대가 꺾이거나 금리가 오르면 가격 조정 폭이 커질 수 있습니다."
                      : "입력한 가정과 시장 가격이 대체로 일치합니다. 이 경우 주가는 가정(성장·할인율)의 변화 방향에 민감해집니다.",
                } : null,
                g !== null && r !== null && tg !== null ? (() => {
                  const hi = dcf(g, r - 1, tg);
                  const lo = dcf(g, r + 1, tg);
                  return hi !== null && lo !== null && dcfValue !== null && dcfValue > 0 ? {
                    label: "할인율 민감도",
                    text: `할인율이 1%p 오르면 주당 가치는 $${fmtNumber(lo, 0)}로 ${sPct((lo / dcfValue - 1) * 100)}, 1%p 내리면 $${fmtNumber(hi, 0)}로 ${sPct((hi / dcfValue - 1) * 100)} 움직입니다. 민감도가 클수록 이 종목은 실질금리 변화에 배수가 크게 흔들리는 장기 듀레이션 자산처럼 행동합니다.`,
                  } : null;
                })() : null,
              ]}
              caution="DCF는 가정의 함수입니다. 시장 영향은 '시장이 어떤 가정을 가격에 넣고 있는가'를 역으로 읽는 데 있으며, 계산값이 시장 가격으로 수렴한다는 보장은 없습니다."
            />
          </>
        )}
      </div>

      <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <h3 className="text-sm font-black">포지션 사이징 (ATR · 변동성 타깃)</h3>
        <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          입력: ATR14 {num(ci.atr14)} · 1년 변동성 {num(ci.vol252Pct, 1, "%")} · 현재가 {d.close === null ? "—" : `$${fmtNumber(d.close, 2)}`}.
          손절 거리를 ATR 배수로 잡고 계좌 위험 예산 안에서 주식수를 정합니다.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <NumInput label="계좌 규모 ($)" value={account} onChange={setAccount} />
          <NumInput label="1회 위험 비율 (%)" value={riskPct} onChange={setRiskPct} />
          <NumInput label="손절 ATR 배수" value={atrMult} onChange={setAtrMult} />
          <NumInput label="목표 변동성 (%/년)" value={targetVol} onChange={setTargetVol} />
        </div>
        {sizeError ? (
          <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">{sizeError}</p>
        ) : (
          <p className="mt-3 text-sm leading-relaxed">
            손절 거리 <span className="tnum font-black">${fmtNumber(stopDistance, 2)}</span>
            {d.close !== null && stopDistance !== null && (
              <> (손절가 ${fmtNumber(d.close - stopDistance, 2)})</>
            )}
            {" "}· 매수 <span className="tnum font-black">{shares === null ? "—" : `${shares.toLocaleString("ko-KR")}주`}</span>
            {" "}· 포지션 {money(positionValue)}
            {positionValue !== null && acct !== null && acct > 0 && (
              <> (계좌의 {fmtNumber(positionValue / acct * 100, 1)}%)</>
            )}
            <span className="block text-[13px] text-[var(--dim)]">
              변동성 타깃 기준 비중은 {volWeight === null ? "—" : `${fmtNumber(volWeight, 1)}%`}
              {volWeight !== null && volWeight > 100 ? "로 100%를 넘어 레버리지가 필요합니다." : "입니다."}
              {" "}갭 하락에서는 손절가보다 큰 손실이 날 수 있습니다.
            </span>
          </p>
        )}
        {!sizeError && (
          <MarketImpact
            title="포지션 크기 결과의 의미"
            items={[
              positionValue !== null && acct !== null && acct > 0 ? {
                label: `계좌 비중 ${fmtNumber(positionValue / acct * 100, 1)}%`,
                text: positionValue / acct > 0.25
                  ? "위험 예산 기준으로는 적정해도 계좌의 4분의 1을 넘는 집중 포지션입니다. 종목 고유 악재(실적·소송) 하나로 계좌 전체가 흔들릴 수 있어, 위험 비율과 별도로 비중 상한을 두는 것이 일반적입니다."
                  : "손절 거리 대비 위험 예산 안에서 정한 크기라, 계획대로 손절되면 계좌 손실은 설정한 위험 비율 수준으로 제한됩니다. 다만 갭 하락과 유동성 위축에서는 그 제한이 깨질 수 있습니다.",
              } : null,
              volatilityImpact("종목 변동성", ci.vol252Pct, tVol),
              has(d.technicals.atrPct) ? {
                label: `ATR ${fmtNumber(d.technicals.atrPct, 2)}%`,
                text: d.technicals.atrPct >= 3
                  ? "하루 평균 움직임이 커서, 손절을 가깝게 잡으면 일상적 노이즈에 반복해서 걸립니다. 이 종목은 비중을 줄이고 거리를 넓히는 쪽이 비용 효율적입니다."
                  : "하루 평균 움직임이 보통 수준이라 ATR 기반 손절이 노이즈에 과민하게 반응할 가능성은 낮습니다.",
              } : null,
            ]}
          />
        )}
      </div>

      <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <h3 className="text-sm font-black">블랙–숄즈 이론가·그릭스</h3>
        <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          시장 내재변동성 출처가 없어 1년 역사적 변동성을 기본값으로 씁니다. 시장 옵션 가격이 아니며,
          실제 IV와 다르면 이론가도 달라집니다. 무위험수익률은 DGS3MO {num(d.riskFreePct, 2, "%")}입니다.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div>
            <span className={labelCls}>옵션 종류</span>
            <div className="flex gap-1.5">
              <Chip label="콜" active={optType === "call"} onClick={() => setOptType("call")} />
              <Chip label="풋" active={optType === "put"} onClick={() => setOptType("put")} />
            </div>
          </div>
          <NumInput label="행사가 ($)" value={strike} onChange={setStrike} />
          <NumInput label="만기까지 일수" value={days} onChange={setDays} />
          <NumInput label="변동성 (%/년)" value={optVol} onChange={setOptVol} />
          <NumInput label="배당수익률 (%)" value={divYield} onChange={setDivYield} />
        </div>
        <Formula {...FORMULAS.blackScholesD} />
        <Formula {...FORMULAS.blackScholesPrice} />
        <Formula {...FORMULAS.greeks} />
        {bsError ? (
          <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">{bsError}</p>
        ) : bs && (
          <p className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <span>이론가 <span className="tnum font-black">${fmtNumber(bs.price, 2)}</span></span>
            <span>델타 <span className="tnum font-mono">{fmtNumber(bs.delta, 3)}</span></span>
            <span>감마 <span className="tnum font-mono">{fmtNumber(bs.gamma, 4)}</span></span>
            <span>베가 (IV 1%p) <span className="tnum font-mono">${fmtNumber(bs.vegaPerPp, 3)}</span></span>
            <span>세타 (1일) <span className="tnum font-mono">${fmtNumber(bs.thetaPerDay, 3)}</span></span>
            <span>로 (금리 1%p) <span className="tnum font-mono">${fmtNumber(bs.rhoPerPp, 3)}</span></span>
          </p>
        )}
        {bs && !bsError && (
          <MarketImpact
            title="옵션 이론가·그릭스의 시장 영향"
            items={[
              {
                label: `델타 ${fmtNumber(bs.delta, 3)}`,
                text: `주가가 $1 움직이면 옵션 가격은 약 $${fmtNumber(Math.abs(bs.delta), 2)} ${bs.delta >= 0 ? "같은 방향으로" : "반대 방향으로"} 움직입니다. 시장조성자는 이 델타만큼 주식을 사고팔아 헤지하므로, 델타가 큰 옵션이 몰린 구간에서는 주가 움직임이 헤지 매매로 증폭될 수 있습니다.`,
              },
              {
                label: `감마 ${fmtNumber(bs.gamma, 4)}`,
                text: bs.gamma >= 0.02
                  ? "감마가 커서 주가가 움직일수록 델타가 빠르게 변합니다. 만기가 가깝고 행사가 부근일 때 나타나며, 헤지 매매가 가격 움직임을 키우는 구간입니다."
                  : "감마가 작아 델타가 천천히 변합니다. 헤지 매매가 가격에 주는 되먹임은 제한적입니다.",
              },
              {
                label: `베가 IV 1%p당 $${fmtNumber(bs.vegaPerPp, 3)}`,
                text: "내재변동성이 1%p 오르면 이론가가 그만큼 오릅니다. 실적·정책 이벤트 전에는 IV 상승이 주가 방향과 무관하게 옵션 가격을 밀어올리고, 이벤트가 지나면 IV 하락(볼 크러시)으로 방향이 맞아도 옵션 가치가 줄 수 있습니다.",
              },
              {
                label: `세타 하루 $${fmtNumber(bs.thetaPerDay, 3)}`,
                text: bs.thetaPerDay < 0
                  ? "시간이 지날수록 가치가 줄어드는 구조라, 매수자는 주가 움직임이 이 시간 비용을 넘어야 수익이 납니다. 만기가 가까울수록 세타 손실이 가속됩니다."
                  : "시간 경과가 가치에 유리하게 작용하는 구간입니다. 다만 이는 입력한 배당·금리 가정에 민감합니다.",
              },
            ]}
            caution="이론가는 입력한 변동성 가정의 결과이며 시장 옵션 가격이 아닙니다. 실제 시장에서는 내재변동성 스큐와 수급이 가격을 정하므로, 이론가와의 괴리를 차익 기회로 단정할 수 없습니다."
          />
        )}
      </div>
    </>
  );
}

export function PractitionerStock() {
  const queryClient = useQueryClient();
  const [symbolText, setSymbolText] = useState("NVDA");
  const [benchmarkText, setBenchmarkText] = useState("SPY");
  const [years, setYears] = useState(5);
  const [submitted, setSubmitted] = useState({ symbol: "NVDA", benchmark: "SPY", years: 5 });
  const [error, setError] = useState("");
  const [collectNotice, setCollectNotice] = useState("");
  const query = useQuery({
    queryKey: ["practitionerStock", submitted],
    queryFn: () => api.getPractitionerStock(submitted),
    staleTime: 5 * 60_000,
  });
  const collect = useMutation({
    mutationFn: async () => api.collectFinancialsBatch({
      maxCompanies: 25, maxBatches: 1, maxSeconds: 120,
      onlyMissing: false, refreshAll: true,
      idempotencyKey: crypto.randomUUID(),
    }),
    onSuccess: (res) => {
      setCollectNotice(res.message
        + (res.failures.length > 0 ? ` 실패: ${res.failures.slice(0, 5).join(", ")}` : ""));
      void queryClient.invalidateQueries({ queryKey: ["practitionerStock"] });
      void queryClient.invalidateQueries({ queryKey: ["screener"] });
    },
    onError: (e) => setCollectNotice(
      `재수집 실패: ${e instanceof Error ? e.message : String(e)}`),
  });
  const submit = () => {
    const symbol = symbolText.trim().toUpperCase();
    const benchmark = benchmarkText.trim().toUpperCase();
    if (!symbol) { setError("종목 티커를 입력하세요."); return; }
    if (!benchmark) { setError("벤치마크 티커를 입력하세요. 예: SPY"); return; }
    setError("");
    setSubmitted({ symbol, benchmark, years });
  };
  const d = query.data;
  return (
    <div>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        저장된 일봉·SEC 재무·FRED 금리로 실무 계산을 한 화면에서 합니다. 선행 P/E, 배당 조정 총수익률,
        옵션 내재변동성, 공매도 잔고처럼 확보 가능한 출처가 없는 값은 만들지 않고 비워 둡니다.
      </p>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
        <label className="block">
          <span className={labelCls}>종목 티커</span>
          <input {...FIELDS.getPractitionerStock.symbol} value={symbolText} onChange={(e) => setSymbolText(e.target.value)}
            aria-label="실무분석 종목 티커" placeholder="예: NVDA"
            className={`${inputCls} font-mono uppercase`}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />
        </label>
        <label className="block">
          <span className={labelCls}>벤치마크 티커</span>
          <input {...FIELDS.getPractitionerStock.benchmark} value={benchmarkText} onChange={(e) => setBenchmarkText(e.target.value)}
            aria-label="실무분석 벤치마크 티커" placeholder="예: SPY"
            className={`${inputCls} font-mono uppercase`}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }} />
        </label>
        <div>
          <span className={labelCls}>차트 기간</span>
          <div className="flex gap-1.5">
            {[1, 3, 5, 10].map((y) => (
              <Chip key={y} label={`${y}년`} active={years === y} onClick={() => setYears(y)} />
            ))}
          </div>
        </div>
        <button type="button" onClick={submit}
          className="bg-[var(--text)] px-5 py-2.5 text-sm font-black text-[var(--bg)]">
          종목 분석
        </button>
      </div>
      {error && <p role="alert" className="mt-2 bg-[var(--bad-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--bad)]">{error}</p>}
      {query.isPending && <p className="py-8 text-sm text-[var(--dim)]">종목 실무 지표를 계산하는 중입니다…</p>}
      {query.isError && <EmptyState>종목 실무분석을 불러오지 못했습니다. 티커와 저장 일봉을 확인하세요.</EmptyState>}
      {d && (
        <>
          <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h3 className="headline text-[22px] font-black">
              {d.symbol}{d.name ? ` · ${d.name}` : ""}
            </h3>
            {d.gradeLabelKo && (
              <span className="border border-[var(--border-strong)] px-1.5 py-px text-[11px] font-black">{d.gradeLabelKo}</span>
            )}
            <span className="text-sm text-[var(--dim)]">
              {[d.sector, d.subIndustry].filter(Boolean).join(" · ") || "구성종목 정보 없음"}
            </span>
          </div>
          <div className="mt-2">
            <StatGrid items={[
              ["종가", d.close === null ? "—" : `$${fmtNumber(d.close, 2)} (${d.lastDate ?? "—"})`],
              ["시가총액", `${money(d.marketCap)}${d.marketCapSourceLabelKo ? ` (${d.marketCapSourceLabelKo})` : ""}`],
              ["60일 거래대금 중앙값", money(d.dollarVolume60)],
              ["일봉", `${d.bars.toLocaleString("ko-KR")}개 · ${d.from ?? "—"}~${d.to ?? "—"}`],
              ["TTM 매출", money(d.calculatorInputs.revenueTtm)],
              ["TTM FCF", money(d.calculatorInputs.fcfTtm)],
              ["순차입금", money(d.calculatorInputs.netDebt)],
              ["기업가치 EV (근사)", money(d.calculatorInputs.enterpriseValue)],
            ]} />
          </div>
          <MarketImpact
            title={`${d.symbol} 종합 시장 영향`}
            items={[
              d.gradeLabelKo ? {
                label: `${d.gradeLabelKo} · 60일 거래대금 ${money(d.dollarVolume60)}`,
                text: d.gradeLabelKo === "핵심급"
                  ? "시가총액과 유동성이 커 지수·기관 자금 흐름이 가격에 직접 전달되는 종목입니다. 시장 전체의 자금 유입·유출과 섹터 로테이션이 종목 고유 뉴스만큼 중요합니다."
                  : d.gradeLabelKo === "확장급"
                    ? "유동성은 확보돼 있지만 지수 자금의 영향은 핵심급보다 작습니다. 섹터 자금 흐름과 종목 고유 뉴스가 함께 가격을 정합니다."
                    : "유동성이 얇은 편이라 주문 규모에 비해 가격 충격이 커질 수 있습니다. 호재·악재 모두 반응이 증폭되고, 자금 경색 국면에서는 매도 자체가 낙폭을 키울 수 있습니다.",
              } : null,
              has(d.calculatorInputs.fcfTtm) && has(d.marketCap) && d.marketCap > 0 ? {
                label: `FCF 수익률 ${fmtNumber(d.calculatorInputs.fcfTtm / d.marketCap * 100, 2)}%`,
                text: d.calculatorInputs.fcfTtm / d.marketCap >= 0.05
                  ? "시가총액 대비 현금 창출이 커, 자사주·배당·부채 상환 같은 자본 배분이 주가 하방을 지지할 수 있습니다. 금리가 오르는 국면에서도 현금 수익률이 완충 역할을 합니다."
                  : d.calculatorInputs.fcfTtm > 0
                    ? "현금 창출이 시가총액에 비해 작아, 주가 가치는 미래 성장 가정에 더 의존합니다. 할인율이 오르면 배수 축소 압력이 커지는 구조입니다."
                    : "TTM FCF가 음수라 성장을 외부 자금이나 보유 현금으로 조달하는 구조입니다. 신용 여건이 조여지면 자금 조달 비용이 주가에 직접 전달됩니다.",
              } : null,
              has(d.calculatorInputs.netDebt) ? {
                label: `순차입금 ${money(d.calculatorInputs.netDebt)}`,
                text: d.calculatorInputs.netDebt <= 0
                  ? "순현금 상태라 금리 상승이 이자 수익으로 돌아오고, 충격 국면에서 투자·인수 같은 선택지를 유지할 수 있습니다."
                  : has(d.calculatorInputs.enterpriseValue) && d.calculatorInputs.enterpriseValue > 0
                    && d.calculatorInputs.netDebt / d.calculatorInputs.enterpriseValue > 0.4
                    ? "기업가치에서 차입금이 차지하는 비중이 커, 금리와 신용 스프레드 변화가 주주 가치에 증폭돼 전달됩니다. 차환 일정이 가까우면 그 민감도가 더 커집니다."
                    : "차입금이 있지만 기업가치 대비 과도한 수준은 아닙니다. 금리 변화의 전달은 이익 경로를 통해 완만하게 나타날 가능성이 큽니다.",
              } : null,
              betaImpact(d.symbol, d.benchmark, d.calculatorInputs.beta252),
            ]}
          />
          {d.bars === 0 && (
            <div className="mt-3">
              <EmptyState>저장된 일봉이 없습니다. 기업 화면에서 이 종목을 열면 가격 수집이 시작됩니다.</EmptyState>
            </div>
          )}
          <SectionTitle right={<span className="text-xs text-[var(--dim)]">벤치마크는 시작점 가격으로 환산</span>}>
            가격 · 이동평균 · 벤치마크
          </SectionTitle>
          <MultiSeriesChart
            title={`${d.symbol} 종가와 50·200일선, ${d.benchmark} 환산`}
            unitLabel="$"
            rows={d.chartRows.map((r) => ({ period: r.date, ...r }))}
            series={[
              { key: "close", label: `${d.symbol} 종가`, color: "", axis: "left" },
              { key: "sma50", label: "50일선", color: "", axis: "left" },
              { key: "sma200", label: "200일선", color: "", axis: "left", dashed: true },
              { key: "benchmarkIndexed", label: `${d.benchmark} 환산`, color: "", axis: "left", dashed: true },
            ]}
            height={300}
          />
          <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <MultiSeriesChart
              title="63일 롤링 베타·변동성"
              unitLabel="베타 / 연율 %"
              rows={d.rollingRows.map((r) => ({ period: r.date, ...r }))}
              series={[
                { key: "beta63", label: "베타 63일", color: "", axis: "left" },
                { key: "vol63Pct", label: "변동성 63일", color: "", axis: "right", dashed: true, unit: "%", signed: false },
              ]}
              height={190}
              leftUnitLabel="베타 (배)"
              rightUnitLabel="변동성 연율 %"
              referenceLines={[{ value: 1, label: "베타 1 (시장과 동일)" }]}
            />
            <MultiSeriesChart
              title="RSI 14"
              unitLabel="지수 (0~100)"
              rows={d.rollingRows.map((r) => ({ period: r.date, rsi14: r.rsi14 }))}
              series={[{ key: "rsi14", label: "RSI 14", color: "", axis: "left" }]}
              height={190}
              referenceLines={[
                { value: 70, label: "70 과매수 경계" },
                { value: 30, label: "30 과매도 경계" },
              ]}
            />
          </div>
          <RiskTables d={d} />
          <Technicals d={d} />
          <Fundamentals d={d} />
          <CompsAndProfile d={d} />
          <SectionTitle right={<span className="text-xs text-[var(--dim)]">벤더 일정 · IR 확정 전 미확정</span>}>
            실적 일정·EPS 예상
          </SectionTitle>
          {d.earnings.length === 0 ? (
            <EmptyState>가까운 실적 일정이 저장돼 있지 않습니다.</EmptyState>
          ) : (
            <>
              <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {d.earnings.map((e, i) => (
                  <li key={`${e.date}-${i}`} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2.5 text-sm">
                    <span className="tnum font-mono font-black">{e.date}</span>
                    <span className="font-bold">{e.titleKo}</span>
                    <span>EPS 예상 {e.epsEstimate === null ? "—" : fmtNumber(e.epsEstimate, 2)}</span>
                    <span className={e.confirmed
                      ? "border border-[var(--ok)] px-1.5 py-px text-[11px] font-black text-[var(--ok)]"
                      : "border border-[var(--warn)] px-1.5 py-px text-[11px] font-black text-[var(--warn)]"}>
                      {e.confirmed ? "확정" : "미확정"}
                    </span>
                    {e.noteKo && <span className="text-[12px] text-[var(--dim)]">{e.noteKo}</span>}
                  </li>
                ))}
              </ul>
              {d.earnings.length > 1 && (
                <p className="mt-2 text-[12px] text-[var(--dim)]">
                  가까운 날짜에 일정이 여럿이면 출처별 예상일이 겹친 것일 수 있습니다. 확정 공시로 보지 마세요.
                </p>
              )}
              <MarketImpact
                title="실적 일정의 시장 영향"
                items={[{
                  label: "실적 발표 전후",
                  text: "실적 발표는 이익 전망이 한꺼번에 수정되는 이벤트라, 발표 전에는 옵션 내재변동성과 헤지 수요가 오르고 발표 직후에는 서프라이즈 방향으로 가격 점프가 나타날 수 있습니다. EPS 예상치 자체보다 가이던스와 전망 수정 방향이 이후 추세를 정하는 경우가 많습니다. 일정이 미확정이면 날짜가 바뀔 수 있습니다.",
                }]}
              />
            </>
          )}
          <Calculators key={d.symbol} d={d} />
          <div className="mt-5 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
            <p className="text-sm font-black">확장 재무 개념 재수집</p>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
              감가상각·이자·운전자본·리스·배당 등 실무 개념은 SEC에서 다시 수집해야 전 종목에 채워집니다.
              한 번에 가장 오래된 25개 기업을 재수집하며, 중단해도 진행이 유지됩니다.
              섹터 표본 수가 적게 보이면 재수집을 반복하세요.
            </p>
            <button type="button" disabled={collect.isPending}
              onClick={() => collect.mutate()}
              className="mt-2 border border-[var(--border-strong)] px-4 py-2 text-sm font-black disabled:opacity-50">
              {collect.isPending ? "재수집 중…" : "25개 기업 재수집"}
            </button>
            {collectNotice && <p role="status" className="mt-2 text-[13px] font-semibold">{collectNotice}</p>}
          </div>
          <Notes notes={d.notes} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- market

function MarketTable({ title, rows, changeLabels }: {
  title: string; rows: TableRow[]; changeLabels?: [string, string];
}) {
  const [c1, c2] = changeLabels ?? ["1개월 변화", "1년 변화"];
  return (
    <>
      <SectionTitle>{title}</SectionTitle>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1080px] border-collapse text-[13px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">지표</th>
              <th className={thCls}>값</th>
              <th className={thCls}>{c1}</th>
              <th className={thCls}>{c2}</th>
              <th className={thCls}>백분위</th>
              <th className="px-2 py-1.5 text-left font-bold">시장 영향 해석</th>
              <th className="px-2 py-1.5 text-left font-bold">표본 · 산식</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.labelKo} className="border-b border-[var(--border)] align-top">
                <td className="px-2 py-1.5 font-bold">{row.labelKo}</td>
                <td className={`${tdCls} font-black`}>
                  {row.value === null ? "—" : `${fmtNumber(row.value, row.unit === "건" ? 0 : 2)}${row.unit}`}
                </td>
                <td className={tdCls}><Signed value={row.change1m} digits={2} suffix="" /></td>
                <td className={tdCls}><Signed value={row.change1y} digits={2} suffix="" /></td>
                <td className={tdCls}>{num(row.percentile, 1)}</td>
                <td className="min-w-72 px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
                  {marketRowImpact(row)}
                </td>
                <td className="px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
                  {row.sampleFrom ?? "—"}~{row.sampleTo ?? "—"} · {row.sample.toLocaleString("ko-KR")}개
                  <span className="block">{row.formulaKo}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function TaylorCalculator({ d }: { d: Market }) {
  const t = d.taylorInputs;
  const [neutral, setNeutral] = useState("0.5");
  const [gap, setGap] = useState("");
  const [uStar, setUStar] = useState("4.4");
  const rn = parseNum(neutral);
  const outputGap = parseNum(gap);
  const u = parseNum(uStar);
  // Okun approximation when the user leaves the output gap blank:
  // output gap ≈ -2 × (unemployment - natural rate).
  const gapUsed = outputGap ?? (t.unemploymentPct !== null && u !== null
    ? -2 * (t.unemploymentPct - u) : null);
  const taylor = rn !== null && t.corePceYoyPct !== null && gapUsed !== null
    ? rn + t.corePceYoyPct + 0.5 * (t.corePceYoyPct - 2) + 0.5 * gapUsed
    : null;
  const error = rn === null || u === null
    ? "중립 실질금리와 자연실업률을 숫자로 입력하세요."
    : t.corePceYoyPct === null || gapUsed === null
      ? "근원 PCE 또는 실업률 입력이 없어 계산할 수 없습니다."
      : "";
  return (
    <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <h3 className="text-sm font-black">테일러 준칙 계산기</h3>
      <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
        관측 입력: 실효 연방기금금리 {num(t.policyRatePct, 2, "%")} ({t.policyRateDate ?? "—"}) ·
        근원 PCE 전년동월비 {num(t.corePceYoyPct, 2, "%")} · 실업률 {num(t.unemploymentPct, 1, "%")} ·
        실질 GDP 성장률 {num(t.realGdpGrowthPct, 1, "%")}.
        준칙: r* + π + 0.5(π−2) + 0.5×산출갭. 산출갭을 비우면 오쿤 근사 −2×(실업률−자연실업률)를 씁니다.
      </p>
      <div className="mt-3 grid grid-cols-3 gap-3">
        <NumInput label="중립 실질금리 r* (%)" value={neutral} onChange={setNeutral} />
        <NumInput label="산출갭 (% · 비우면 오쿤 근사)" value={gap} onChange={setGap} />
        <NumInput label="자연실업률 (%)" value={uStar} onChange={setUStar} />
      </div>
      {error ? (
        <p role="alert" className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--warn)]">{error}</p>
      ) : (
        <p className="mt-3 text-sm">
          준칙 금리 <span className="tnum text-[18px] font-black">{fmtNumber(taylor, 2)}%</span>
          {t.policyRatePct !== null && taylor !== null && (
            <> · 현재 정책금리 대비 <Signed value={taylor - t.policyRatePct} digits={2} suffix="%p" /></>
          )}
          <span className="block text-[13px] text-[var(--dim)]">
            사용한 산출갭 {fmtSigned(gapUsed, 2, "%")}
            {outputGap === null ? " (오쿤 근사)" : " (직접 입력)"}.
            r*와 자연실업률은 관측값이 아니라 가정입니다.
          </span>
        </p>
      )}
      {!error && taylor !== null && t.policyRatePct !== null && (
        <MarketImpact
          title="테일러 준칙 결과의 시장 영향"
          items={[{
            label: `준칙 금리 ${fmtNumber(taylor, 2)}% · 정책금리 대비 ${fmtSigned(taylor - t.policyRatePct, 2, "%p")}`,
            text: taylor - t.policyRatePct > 0.5
              ? "준칙이 현재 정책금리보다 높아, 물가·고용 조건만으로는 긴축 쪽 압력이 남아 있다는 뜻입니다. 시장이 완화 기대를 많이 반영한 상태라면, 연준 발언이나 물가 서프라이즈에 금리·달러가 되돌려 오르며 배수에 부담이 될 수 있습니다."
              : taylor - t.policyRatePct < -0.5
                ? "준칙이 현재 정책금리보다 낮아, 조건만으로는 완화 여지가 있다는 뜻입니다. 완화가 실현되면 할인율 하락이 배수를 지지하지만, 완화의 배경이 경기 위축이면 이익 하향이 상쇄 요인이 됩니다."
                : "준칙과 정책금리가 대체로 일치해, 정책 스탠스가 물가·고용 조건과 크게 어긋나지 않은 상태입니다. 시장은 다음 물가·고용 발표의 방향에 민감해집니다.",
          }]}
          caution="테일러 준칙은 연준의 실제 결정 규칙이 아니라 가정에 의존하는 벤치마크입니다. r*와 산출갭 가정을 바꾸면 결론이 달라지므로, 시장 영향은 가정의 범위 안에서 읽어야 합니다."
        />
      )}
    </div>
  );
}

export function PractitionerMarket() {
  const query = useQuery({
    queryKey: ["practitionerMarket"],
    queryFn: () => api.getPractitionerMarket({}),
    staleTime: 5 * 60_000,
  });
  const [factorKey, setFactorKey] = useState("momentum");
  if (query.isPending) {
    return <p className="py-8 text-sm text-[var(--dim)]">시장 폭·팩터·상관을 계산하는 중입니다…</p>;
  }
  if (query.isError || !query.data) {
    return <EmptyState>시장 실무분석을 불러오지 못했습니다.</EmptyState>;
  }
  const d = query.data;
  const b = d.breadth;
  const factor = d.factors.find((f) => f.key === factorKey) ?? d.factors[0];
  const corrStyle = (v: number | null): { backgroundColor?: string } => {
    if (v === null) return {};
    const a = Math.round(Math.min(1, Math.abs(v)) * 45);
    return {
      backgroundColor: `color-mix(in srgb, var(${v >= 0 ? "--up" : "--down"}) ${a}%, transparent)`,
    };
  };
  return (
    <div>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        현재 구성종목 {b.sample}개 기준 시장 폭, 월별 특성 팩터, 자산 간 상관, 선도금리·신용·물가 모멘텀을
        저장 데이터로 계산합니다. 기준일 {d.asOf ?? "—"} ·
        계산 기준시점 {new Date(d.snapshot.computedAt).toLocaleString("ko-KR")}
        {d.snapshot.fromCache
          ? " (스냅샷 캐시, 수집으로 입력이 바뀌면 재계산)"
          : d.snapshot.persisted
            ? " (방금 계산해 스냅샷에 저장)"
            : " (스냅샷 저장 실패 — 값은 방금 계산, 다음 열기에서 재계산)"}.
        생존편향과 배당 제외 한계는 아래에 명시합니다.
      </p>
      <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching}
        className="mt-3 border border-[var(--border-strong)] px-4 py-2 text-sm font-black disabled:opacity-50">
        {query.isFetching ? "새로고침 중…" : "시장 실무분석 새로고침"}
      </button>

      <SectionTitle right={<span className="text-xs text-[var(--dim)]">상승 {b.advancers} · 하락 {b.decliners} · 보합 {b.unchanged}</span>}>
        시장 폭 (브레드스)
      </SectionTitle>
      <StatGrid items={[
        ["상승/하락 비율", num(b.advDeclRatio)],
        ["50일선 위 종목", num(b.pctAbove50, 1, "%")],
        ["200일선 위 종목", num(b.pctAbove200, 1, "%")],
        ["52주 신고가 / 신저가", `${b.newHighs52w} / ${b.newLows52w}`],
        ["맥클렐런 오실레이터", num(b.mcclellanOscillator, 1)],
        ["맥클렐런 합산지수", num(b.mcclellanSummation, 0)],
        ["TRIN (암스 지수)", num(b.trin)],
        ["TRIN 10일 평균", num(b.trin10dAvg)],
      ]} />
      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
        <MultiSeriesChart
          title="이동평균 위 종목 비율"
          unitLabel="%"
          rows={b.points.map((p) => ({ period: p.date, ...p }))}
          series={[
            { key: "pctAbove50", label: "50일선 위 %", color: "", axis: "left", signed: false },
            { key: "pctAbove200", label: "200일선 위 %", color: "", axis: "left", dashed: true, signed: false },
          ]}
          height={210}
          referenceLines={[{ value: 50, label: "50% (과반)" }]}
        />
        <MultiSeriesChart
          title="맥클렐런 오실레이터 · TRIN 10일"
          unitLabel="지수 / 배"
          rows={b.points.map((p) => ({ period: p.date, ...p }))}
          series={[
            { key: "mcclellan", label: "맥클렐런", color: "", axis: "left" },
            { key: "trin10d", label: "TRIN 10일 평균", color: "", axis: "right", dashed: true, unit: "배" },
          ]}
          height={210}
          leftUnitLabel="맥클렐런 지수"
          rightUnitLabel="TRIN (배)"
          referenceLines={[{ value: 1, label: "TRIN 1 (중립)", axis: "right" }]}
        />
      </div>
      <div className="mt-3">
        <MultiSeriesChart
          title="상승/하락 비율 10일 누적"
          unitLabel="배"
          rows={b.points.map((p) => ({ period: p.date, advDeclRatio10d: p.advDeclRatio10d }))}
          series={[{ key: "advDeclRatio10d", label: "10일 상승/하락", color: "", axis: "left" }]}
          height={160}
          referenceLines={[{ value: 1, label: "1배 (상승=하락)" }]}
        />
      </div>

      <MarketImpact
        title="시장 폭 결과의 시장 영향"
        items={[
          has(b.pctAbove200) ? {
            label: `200일선 위 종목 ${fmtNumber(b.pctAbove200, 1)}%`,
            text: b.pctAbove200 >= 70
              ? "대부분 종목이 장기 추세 위에 있어 상승이 소수 대형주에만 의존하지 않는 건강한 구조입니다. 다만 과열 구간에서는 작은 악재에도 차익 매물이 넓게 나올 수 있습니다."
              : b.pctAbove200 >= 50
                ? "과반 종목이 장기 추세 위에 있어 추세는 유지되고 있지만, 지수와 개별 종목의 체감이 갈릴 수 있는 구간입니다."
                : b.pctAbove200 >= 30
                  ? "장기 추세 아래 종목이 더 많아, 지수가 버텨도 내부 약세가 진행 중일 수 있습니다. 반등의 질은 이 비율이 회복되는지로 확인해야 합니다."
                  : "대부분 종목이 장기 추세 아래에 있어 약세 구조입니다. 이런 구간에서는 악재가 이미 반영됐을 수 있지만, 추세 전환은 비율의 바닥 확인이 선행하는 경우가 많습니다.",
          } : null,
          has(b.pctAbove50) && has(b.pctAbove200) ? {
            label: `50일선 위 ${fmtNumber(b.pctAbove50, 1)}% vs 200일선 위 ${fmtNumber(b.pctAbove200, 1)}%`,
            text: b.pctAbove50 > b.pctAbove200 + 15
              ? "단기 폭이 장기 폭보다 훨씬 넓어 최근 반등이 넓게 퍼진 모습입니다. 반등이 추세 전환으로 이어지려면 200일선 위 비율이 뒤따라 올라와야 합니다."
              : b.pctAbove50 < b.pctAbove200 - 15
                ? "단기 폭이 장기 폭보다 좁아져 최근 조정이 넓게 퍼진 모습입니다. 장기 추세가 아직 살아 있어도 단기 수급은 약해진 상태입니다."
                : "단기 폭과 장기 폭이 비슷해 추세와 최근 흐름이 같은 방향입니다.",
          } : null,
          {
            label: `52주 신고가 ${b.newHighs52w} · 신저가 ${b.newLows52w}`,
            text: b.newHighs52w > b.newLows52w * 3 && b.newHighs52w > 0
              ? "신고가 종목이 신저가를 크게 웃돌아 추세 자금이 붙기 쉬운 구조입니다. 신고가 종목이 줄기 시작하면 지수가 고점에 있어도 내부 동력이 약해지는 신호로 읽힙니다."
              : b.newLows52w > b.newHighs52w * 3 && b.newLows52w > 0
                ? "신저가 종목이 신고가를 크게 웃돌아 하락 압력이 넓게 퍼져 있습니다. 신저가 수가 줄기 시작하는지가 바닥 확인의 단서가 됩니다."
                : "신고가와 신저가가 팽팽해 방향성 자금이 한쪽으로 몰리지 않은 상태입니다.",
          },
          has(b.mcclellanOscillator) ? {
            label: `맥클렐런 오실레이터 ${fmtNumber(b.mcclellanOscillator, 1)}`,
            text: b.mcclellanOscillator > 50
              ? "상승 종목 우세가 강하게 쌓인 상태로 단기 과열에 가깝습니다. 오실레이터가 꺾이면 단기 조정 압력이 커질 수 있습니다."
              : b.mcclellanOscillator < -50
                ? "하락 종목 우세가 강하게 쌓인 상태로 단기 과매도에 가깝습니다. 기술적 반등이 나오기 쉬운 위치지만 추세 전환과는 구분해야 합니다."
                : "상승·하락 우세가 균형에 가까워 폭 지표만으로는 방향을 읽기 어렵습니다.",
          } : null,
          has(b.trin10dAvg) ? {
            label: `TRIN 10일 평균 ${fmtNumber(b.trin10dAvg, 2)}`,
            text: b.trin10dAvg > 1.2
              ? "하락 종목에 거래량이 몰리는 구조로 매도 압력이 강합니다. 이런 상태가 극단에 이르면 항복 매도 뒤 반등이 나오기도 합니다."
              : b.trin10dAvg < 0.8
                ? "상승 종목에 거래량이 몰리는 구조로 매수 압력이 강합니다. 과열이 쌓이면 작은 악재에도 되돌림이 커질 수 있습니다."
                : "거래량 배분이 중립 수준이라 수급 압력의 방향성은 약합니다.",
          } : null,
        ]}
        caution="시장 폭은 현재 구성종목 기준이라 생존편향이 있고, 지수 수준 자체가 아니라 상승의 질을 보여줍니다. 폭이 좋아도 밸류에이션·금리 충격 앞에서는 지수가 하락할 수 있습니다."
      />

      <SectionTitle right={<span className="text-xs text-[var(--dim)]">월별 리밸런싱 · 동일가중 · 비용 미반영</span>}>
        특성 팩터 5분위
      </SectionTitle>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] border-collapse text-[13px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">팩터</th>
              <th className={thCls}>롱숏 연율 (기하)</th><th className={thCls}>롱숏 변동성</th>
              <th className={thCls}>샤프</th><th className={thCls}>최대 낙폭</th>
              <th className={thCls}>양(+) 비율</th><th className={thCls}>상위 20% 연율 (기하)</th>
              <th className={thCls}>유니버스 연율 (기하)</th><th className={thCls}>월 회전율</th>
              <th className={thCls}>기간</th>
            </tr>
          </thead>
          <tbody>
            {d.factors.map((f) => (
              <tr key={f.key} className="border-b border-[var(--border)]">
                <td className="px-2 py-1.5">
                  <button type="button" onClick={() => setFactorKey(f.key)}
                    aria-label={`${f.labelKo} 팩터 차트 보기`}
                    className={`font-black underline decoration-2 underline-offset-4 ${factor?.key === f.key ? "decoration-[var(--bronze)]" : "decoration-[var(--border-strong)]"}`}>
                    {f.labelKo}
                  </button>
                  <span className="block text-[11px] leading-snug text-[var(--dim)]">{f.definitionKo}</span>
                </td>
                <td className={tdCls}><Signed value={f.longShortAnnReturnPct} /></td>
                <td className={tdCls}>{num(f.longShortVolPct, 1, "%")}</td>
                <td className={tdCls}>{num(f.longShortSharpe)}</td>
                <td className={tdCls}><Signed value={f.longShortMaxDrawdownPct} /></td>
                <td className={tdCls}>{num(f.longShortHitRatePct, 0, "%")}</td>
                <td className={tdCls}><Signed value={f.topQuintileAnnReturnPct} /></td>
                <td className={tdCls}><Signed value={f.universeAnnReturnPct} /></td>
                <td className={tdCls}>{num(f.avgTurnoverPct, 0, "%")}</td>
                <td className={tdCls}>{f.months}개월<br />{f.from ?? "—"}~{f.to ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <MarketImpact
        title="팩터 결과의 시장 영향"
        items={d.factors.flatMap((f) => factorImpact(f).slice(0, 1))}
        caution="팩터 수익은 현재 구성종목·동일가중·비용 미반영 백테스트입니다. 과거에 보상받은 특성이 앞으로도 보상받는다는 보장은 없으며, 팩터에 자금이 몰릴수록 기대수익은 낮아지고 청산 시 낙폭은 커질 수 있습니다."
      />
      {factor && (
        <>
          <div className="mt-3">
            <MultiSeriesChart
              title={`${factor.labelKo} 누적 (시작=100)`}
              unitLabel="지수"
              rows={factor.points.map((p) => ({ period: p.date, ...p }))}
              series={[
                { key: "longShort", label: "롱숏 (상위−하위)", shortLabel: "롱숏", color: "", axis: "left" },
                { key: "topQuintile", label: "상위 20%", color: "", axis: "left", dashed: true },
                { key: "universe", label: "유니버스 동일가중", shortLabel: "유니버스", color: "", axis: "left", dashed: true },
              ]}
              height={260}
              endLabels
              referenceLines={[{ value: 100, label: "기준 100" }]}
            />
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
              <p className="text-sm font-black">{factor.labelKo} 최신 완성 월말 상위 10</p>
              <p className="mt-1 font-mono text-sm leading-relaxed">
                {factor.currentTop.join(" · ") || "—"}
              </p>
            </div>
            <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
              <p className="text-sm font-black">{factor.labelKo} 최신 완성 월말 하위 10</p>
              <p className="mt-1 font-mono text-sm leading-relaxed">
                {factor.currentBottom.join(" · ") || "—"}
              </p>
            </div>
          </div>
          <p className="mt-2 text-[12px] text-[var(--dim)]">
            현재 순위 산출 가능 종목 {factor.eligibleLatest}개. 순위는 최신 완성 월말 기준이며 진행 중인 달은 제외합니다.
          </p>
          <MarketImpact
            title={`${factor.labelKo} 구현 시 시장 영향`}
            items={[
              ...factorImpact(factor).slice(1),
              has(factor.topQuintileAnnReturnPct) && has(factor.universeAnnReturnPct) ? {
                label: `상위 20% 연율 ${sPct(factor.topQuintileAnnReturnPct)} vs 유니버스 ${sPct(factor.universeAnnReturnPct)}`,
                text: factor.topQuintileAnnReturnPct > factor.universeAnnReturnPct
                  ? "상위 그룹만 골라 담아도 유니버스를 웃돈 구간이라, 롱온리 구현에서도 특성의 효과가 나타났습니다. 다만 동일가중이라 소형주 비중이 실제 지수보다 큽니다."
                  : "상위 그룹이 유니버스에 못 미쳐, 이 특성은 롱숏 구조에서만 효과가 있었거나 해당 구간에 보상받지 못했습니다. 롱온리로 따라가면 지수 대비 뒤처질 수 있습니다.",
              } : null,
            ]}
          />
        </>
      )}

      <SectionTitle right={
        <span className="text-xs text-[var(--dim)]">
          공통 {d.crossAsset.sample}일 · {d.crossAsset.from ?? "—"}~{d.crossAsset.to ?? "—"}
        </span>
      }>
        자산 간 상관 (일별 변화)
      </SectionTitle>
      <p className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--dim)]">
        <span
          className="inline-flex items-center gap-1.5"
          role="img"
          aria-label="색상 범례: 고정 척도, 상관계수 마이너스 1에서 플러스 1까지, 진할수록 절댓값이 큼"
        >
          <span className="tnum font-mono">−1</span>
          <span
            aria-hidden
            className="inline-block h-2.5 w-28 border border-[var(--border)]"
            style={{
              background: `linear-gradient(90deg, ${corrStyle(-1).backgroundColor}, transparent, ${corrStyle(1).backgroundColor})`,
            }}
          />
          <span className="tnum font-mono">+1</span>
        </span>
        <span>색 농도 = 상관계수 절댓값 (고정 척도 −1~+1, 날짜가 달라도 같은 농도 = 같은 상관)</span>
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] border-collapse text-[12px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-[var(--dim)]">
              <th className="px-2 py-1.5 text-left font-bold">자산</th>
              {d.crossAsset.labels.map((label) => (
                <th key={label} className="px-1.5 py-1.5 text-right font-bold">{label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {d.crossAsset.matrix.map((row) => (
              <tr key={row.labelKo} className="border-b border-[var(--border)]">
                <td className="px-2 py-1.5 font-bold">{row.labelKo}</td>
                {row.values.map((v, i) => (
                  <td key={i} className="tnum px-1.5 py-1.5 text-right font-mono"
                    style={corrStyle(v)}>
                    {num(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3">
        <MultiSeriesChart
          title="SPY 63일 롤링 상관"
          unitLabel="상관계수"
          rows={d.crossAsset.rolling.map((r) => ({ period: r.date, ...r }))}
          series={[
            { key: "spyVix", label: "SPY×VIX", color: "", axis: "left" },
            { key: "spyHy", label: "SPY×하이일드 OAS", color: "", axis: "left", dashed: true },
            { key: "spyYield10", label: "SPY×국채 10년", color: "", axis: "left", dashed: true },
          ]}
          height={210}
        />
      </div>

      {(() => {
        const spyRow = d.crossAsset.matrix.find((r) => r.labelKo === "SPY");
        const corrWith = (label: string): number | null => {
          const idx = d.crossAsset.labels.indexOf(label);
          return spyRow && idx >= 0 ? spyRow.values[idx] ?? null : null;
        };
        const lastRolling = d.crossAsset.rolling[d.crossAsset.rolling.length - 1];
        return (
          <MarketImpact
            title="자산 간 상관의 시장 영향"
            items={[
              correlationImpact("SPY", "VIX", corrWith("VIX"), d.crossAsset.sample),
              correlationImpact("SPY", "하이일드 OAS 변화", corrWith("하이일드 OAS (bp)"), d.crossAsset.sample),
              correlationImpact("SPY", "국채 10년 금리 변화", corrWith("국채 10년 (bp)"), d.crossAsset.sample),
              correlationImpact("SPY", "달러지수", corrWith("달러지수"), d.crossAsset.sample),
              correlationImpact("SPY", "WTI", corrWith("WTI"), d.crossAsset.sample),
              lastRolling && has(lastRolling.spyYield10) ? {
                label: `최근 63일 SPY×국채 10년 상관 ${fmtNumber(lastRolling.spyYield10, 2)}`,
                text: lastRolling.spyYield10 < -0.3
                  ? "최근에는 금리가 오르면 주가가 내리는 관계가 강합니다. 물가·정책 뉴스가 주식시장의 주된 동인인 국면이라, 금리 발표 일정이 주식 변동성을 좌우하기 쉽습니다."
                  : lastRolling.spyYield10 > 0.3
                    ? "최근에는 금리와 주가가 함께 오르는 관계입니다. 성장 기대가 금리 상승을 동반하는 국면으로, 금리 상승 자체보다 그 원인이 성장인지 물가인지가 중요합니다."
                    : "최근 금리와 주가의 연동이 약합니다. 이익 전망이나 종목 고유 요인이 시장을 움직이는 국면일 수 있습니다.",
              } : null,
            ]}
            caution="상관은 표본 구간에 따라 크게 변합니다. 특히 주식-채권 상관은 물가 국면과 성장 국면에서 부호가 뒤집히므로, 과거 상관으로 헤지 비율을 고정하면 국면 전환 시 헤지가 오히려 손실을 키울 수 있습니다."
          />
        );
      })()}

      <MarketTable title="금리 · 선도금리 · 실질금리 · 손익분기 인플레이션" rows={d.rates} />
      <MarketTable title="신용 스프레드 · 격차 · 주식 베타" rows={d.credit} />
      <MarketTable
        title="거시 모멘텀 · 금융여건"
        rows={d.macro}
        changeLabels={["3개월 연율 (물가) / 1개월 변화", "6개월 연율 (물가) / 1년 변화"]}
      />
      <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
        물가 모멘텀 행은 값=전년동월비, 다음 열=3개월 연율, 그다음 열=6개월 연율입니다.
        그 외 행은 1개월·1년 변화입니다. 각 행 산식에 기준을 적었습니다.
      </p>
      <TaylorCalculator d={d} />
      <Notes notes={d.notes} />
    </div>
  );
}
