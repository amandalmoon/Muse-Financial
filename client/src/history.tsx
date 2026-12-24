// V1.1 historical panels: range statistics, regime comparison, data
// coverage, company financials and historical events. Every figure comes
// from stored observations via server actions; methods and sample ranges
// are shown next to the numbers, and missing data stays missing.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fmtNumber, fmtSigned } from "./lib";
import { Chip, EmptyState, GateBadge, SectionTitle, SeriesChart, VerificationBadge } from "./components";
import {
MarketImpact, correlationImpact, drawdownImpact, has, indicatorImpact,
volatilityImpact,
} from "./impact";
import { useRecessionBands } from "./recession";

const RANGES: { label: string; years: number | null }[] = [
  { label: "1주", years: 7 / 365 },
  { label: "1개월", years: 1 / 12 },
  { label: "3개월", years: 0.25 },
  { label: "6개월", years: 0.5 },
  { label: "1년", years: 1 },
  { label: "3년", years: 3 },
  { label: "5년", years: 5 },
  { label: "10년", years: 10 },
  { label: "20년", years: 20 },
  { label: "30년", years: 30 },
  { label: "전체", years: null },
];

function yearsAgo(years: number): string {
  const d = new Date(Date.now() - years * 365.25 * 24 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function StatCell({ label, value, sub, badge }: {
  label: string; value: string; sub?: string; badge?: ReactNode;
}) {
  return (
    <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
      <div className="text-[11px] font-bold text-[var(--dim)]">{label} {badge}</div>
      <div className="tnum mt-0.5 text-[15px] font-bold">{value}</div>
      {sub && <div className="mt-0.5 text-[11px] leading-snug text-[var(--dim)]">{sub}</div>}
    </div>
  );
}

export function HistoricalStatsPanel({
  kind,
  id,
  correlateOptions,
}: {
  kind: "indicator" | "price";
  id: string;
  correlateOptions?: { kind: "indicator" | "price"; id: string; label: string }[];
}) {
  const [rangeLabel, setRangeLabel] = useState("전체");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [useCustom, setUseCustom] = useState(false);
  const [compareDate, setCompareDate] = useState("");
  const [correlateId, setCorrelateId] = useState("");
  const range = RANGES.find((r) => r.label === rangeLabel);
  const from = useCustom ? customFrom || null : range?.years ? yearsAgo(range.years) : null;
  const to = useCustom ? customTo || null : null;
  const correlate = correlateOptions?.find((o) => o.id === correlateId);
  const query = useQuery({
    queryKey: ["historicalStats", kind, id, from, to, compareDate, correlateId],
    queryFn: () =>
      api.getHistoricalStats({
        kind,
        id,
        from,
        to,
        compareDate: compareDate || null,
        correlateKind: correlate?.kind ?? null,
        correlateId: correlate?.id ?? null,
      }),
  });
  const data = query.data;
  const recessionBands = useRecessionBands(id !== "fred:USREC");
  return (
    <section aria-label="역사적 비교">
      <SectionTitle
        right={
          <span className="text-[11px] text-[var(--dim)]">
            {data ? `표본 ${data.sampleFrom ?? "-"} ~ ${data.sampleTo ?? "-"} · ${fmtNumber(data.sampleCount, 0)}개 관측` : ""}
          </span>
        }
      >
        역사적 비교{data ? ` — ${data.titleKo}` : ""}
      </SectionTitle>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="비교 기간">
        {RANGES.map((r) => (
          <Chip
            key={r.label}
            label={r.label}
            active={!useCustom && rangeLabel === r.label}
            onClick={() => {
              setUseCustom(false);
              setRangeLabel(r.label);
            }}
          />
        ))}
        <Chip label="사용자 지정" active={useCustom} onClick={() => setUseCustom(true)} />
      </div>
      {useCustom && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-1">
            시작
            <input
              type="date"
              aria-label="사용자 지정 시작일"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1"
            />
          </label>
          <label className="flex items-center gap-1">
            종료
            <input
              type="date"
              aria-label="사용자 지정 종료일"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1"
            />
          </label>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-1">
          과거 시점 비교
          <input
            type="date"
            aria-label="과거 특정 시점"
            value={compareDate}
            onChange={(e) => setCompareDate(e.target.value)}
            className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1"
          />
        </label>
        {correlateOptions && correlateOptions.length > 0 && (
          <label className="flex items-center gap-1">
            상관계수 대상
            <select
              aria-label="상관계수 대상 시리즈"
              value={correlateId}
              onChange={(e) => setCorrelateId(e.target.value)}
              className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1"
            >
              <option value="">선택 안 함</option>
              {correlateOptions
                .filter((o) => o.id !== id)
                .map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
            </select>
          </label>
        )}
      </div>
      {query.isPending && <p className="mt-3 text-sm text-[var(--dim)]">저장된 전체 이력으로 계산 중입니다…</p>}
      {query.isError && (
        <p className="mt-3 text-sm text-[var(--bad)]">역사적 통계를 불러오지 못했습니다. 잠시 후 다시 시도하세요.</p>
      )}
      {data && (
        <>
          {data.insufficientReason && (
            <p className="mt-3 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-sm">{data.insufficientReason}</p>
          )}
          <div className="mt-3">
            <SeriesChart title={data.titleKo} unit={data.unit} points={data.points} bands={recessionBands} />
            <p className="mt-1 text-[11px] text-[var(--dim)]">{data.pointsNote}</p>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            <StatCell
              label="최신값"
              value={data.latest ? `${fmtNumber(data.latest.value, 3)} ${data.unit}` : "-"}
              sub={data.latest?.date}
            />
            <StatCell label="역사적 평균" value={fmtNumber(data.mean, 3)} sub={`표본 ${fmtNumber(data.sampleCount, 0)}개 단순평균`} />
            <StatCell label="중앙값" value={fmtNumber(data.median, 3)} />
            <StatCell
              label="역사적 백분위"
              value={data.percentile !== null ? `${fmtNumber(data.percentile, 1)}%` : "-"}
              sub="전체 관측 중 최신값 이하 비율"
            />
            <StatCell
              label="Z-score"
              value={data.zScore !== null ? fmtSigned(data.zScore, 2) : "-"}
              sub="(최신값 − 평균) ÷ 표준편차"
            />
            <StatCell label="최고" value={data.max ? fmtNumber(data.max.value, 3) : "-"} sub={data.max?.date} />
            <StatCell label="최저" value={data.min ? fmtNumber(data.min.value, 3) : "-"} sub={data.min?.date} />
            <StatCell label={data.maShortLabel} value={fmtNumber(data.maShort, 3)} />
            <StatCell label={data.maLongLabel} value={fmtNumber(data.maLong, 3)} />
            <StatCell
              label="변동성 (연율)"
              value={data.volatilityPct !== null ? `${fmtNumber(data.volatilityPct, 1)}%` : "-"}
              sub={data.volatilityNote}
            />
            <StatCell
              label="고점 대비 최대 하락 (수준 기준)"
              value={data.maxDrawdown ? `${fmtNumber(data.maxDrawdown.pct, 1)}%` : "-"}
              sub={data.maxDrawdown ? `${data.maxDrawdown.peakDate} → ${data.maxDrawdown.troughDate}` : undefined}
            />
            {data.compare && (
              <StatCell
                label={`${data.compare.date} 대비`}
                value={`${fmtSigned(data.compare.changeAbs, 3)} (${data.compare.changePct !== null ? `${fmtSigned(data.compare.changePct, 1)}%` : "-"})`}
                sub={`당시 값 ${fmtNumber(data.compare.value, 3)}`}
              />
            )}
            {data.correlation && (
              <StatCell
                label="상관계수 (수준)"
                value={data.correlation.value !== null ? fmtNumber(data.correlation.value, 3) : "표본 부족"}
                sub={`${data.correlation.withId} · 공통 ${fmtNumber(data.correlation.n, 0)}개 · ${data.correlation.commonFrom ?? "-"} ~ ${data.correlation.commonTo ?? "-"} · ${data.correlation.method}`}
              />
            )}
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-sm">
              <caption className="pb-1 text-left text-[12px] font-bold text-[var(--dim)]">
                기간별 변화 (최신 관측 기준 · 금리·스프레드는 %p, 그 외는 % · 기준일은 해당 기간 이전 가장 가까운 실제 관측)
              </caption>
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  {data.returns.map((r) => (
                    <th key={r.label} className="px-2 py-1 font-bold">{r.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="tnum">
                  {data.returns.map((r) => {
                    const isRate = data.unit.includes("%");
                    const primary = isRate ? r.changeAbs : r.pct;
                    return (
                      <td key={r.label} className="px-2 py-1">
                        {primary !== null ? (
                          <span className={primary >= 0 ? "text-[var(--up)]" : "text-[var(--down)]"}>
                            {primary >= 0 ? "▲" : "▼"} {fmtSigned(primary, isRate ? 2 : 1)}
                            {isRate ? "%p" : "%"}
                          </span>
                        ) : (
                          <span className="text-[var(--dim)]" title={r.unavailableReason ?? undefined}>
                            범위 부족
                          </span>
                        )}
                        {r.baseDate && <div className="text-[10px] text-[var(--dim)]">기준 {r.baseDate}</div>}
                        {r.unavailableReason && (
                          <div className="max-w-[160px] text-[10px] leading-snug text-[var(--dim)]">{r.unavailableReason}</div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {data.changes.map((change) => (
              <StatCell
                key={change.label}
                label={`${change.label} 대비`}
                value={
                  change.changeAbs !== null
                    ? `${fmtSigned(change.changeAbs, 3)}${data.unit.includes("%") ? "%p" : ""}`
                    : "-"
                }
                sub={
                  change.baseDate
                    ? `기준 ${change.baseDate} · ${fmtNumber(change.baseValue, 3)}${change.changePct !== null ? ` · ${fmtSigned(change.changePct, 1)}%` : ""}`
                    : change.unavailableReason ?? "기준 관측 없음"
                }
              />
            ))}
            {data.windowAverages.map((window) => (
              <StatCell
                key={window.years}
                label={`최근 ${window.years}년 평균`}
                value={fmtNumber(window.mean, 3)}
                sub={`${window.from ?? "-"} ~ ${window.to ?? "-"} · 표본 ${fmtNumber(window.n, 0)}개${window.fullWindow ? "" : " · 저장 범위 부족(부분 구간)"}`}
              />
            ))}
            {data.recession && (
              <StatCell
                label="경기침체기 평균"
                value={fmtNumber(data.recession.mean, 3)}
                sub={`${data.recession.from ?? "-"} ~ ${data.recession.to ?? "-"} · 표본 ${fmtNumber(data.recession.n, 0)}개 · ${data.recession.note}`}
              />
            )}
            {data.velocity && (
              <StatCell
                label="변화 속도 비교"
                value={
                  data.velocity.recentChangeAbs !== null
                    ? fmtSigned(data.velocity.recentChangeAbs, 3)
                    : "-"
                }
                sub={`${data.velocity.windowLabel} · 직전 구간 ${data.velocity.priorChangeAbs !== null ? fmtSigned(data.velocity.priorChangeAbs, 3) : "-"} · ${data.velocity.method}`}
              />
            )}
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[560px] border-collapse text-sm">
              <caption className="pb-1 text-left text-[12px] font-bold text-[var(--dim)]">
                과거 충격 전후 변화 (충격 직전 관측 대비 절대 변화)
              </caption>
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1">충격</th>
                  <th className="px-2 py-1">직전 값</th>
                  <th className="px-2 py-1">3개월 후 변화</th>
                  <th className="px-2 py-1">12개월 후 변화</th>
                </tr>
              </thead>
              <tbody>
                {data.shocks.map((shock) => (
                  <tr key={shock.eventDate} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1">
                      {shock.labelKo} <span className="font-mono text-[11px] text-[var(--dim)]">{shock.eventDate}</span>
                    </td>
                    <td className="tnum px-2 py-1">
                      {shock.beforeValue !== null ? fmtNumber(shock.beforeValue, 3) : "저장 범위 밖"}
                      {shock.beforeDate && <div className="text-[10px] text-[var(--dim)]">{shock.beforeDate}</div>}
                    </td>
                    <td className="tnum px-2 py-1">{shock.change3mAbs !== null ? fmtSigned(shock.change3mAbs, 3) : "-"}</td>
                    <td className="tnum px-2 py-1">{shock.change12mAbs !== null ? fmtSigned(shock.change12mAbs, 3) : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
            결측 구간 {data.missing.gapCount}개 · 최장 간격 {data.missing.longestGapDays}일. {data.missing.handling}{" "}
            {data.revisionNote}
          </p>
          {data.limitation && (
            <p className="mt-1 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-[12px] leading-relaxed">
              {data.limitation}
            </p>
          )}
          <MarketImpact
            title={`${data.titleKo} 역사 통계의 시장 영향`}
            items={[
              has(data.latest?.value) ? {
                label: `최신값 백분위 ${has(data.percentile) ? `${fmtNumber(data.percentile, 1)}%` : "—"} · Z-score ${has(data.zScore) ? fmtSigned(data.zScore, 2) : "—"}`,
                text: indicatorImpact({
                  titleKo: data.titleKo,
                  latest: data.latest?.value ?? null,
                  mean: data.mean,
                  percentile: data.percentile,
                  change: has(data.latest?.value) && has(data.median)
                    ? data.latest.value - data.median : null,
                  rangeLabel: "역사적 중앙값 대비",
                }),
              } : null,
              has(data.latest?.value) && has(data.maLong) ? {
                label: `${data.maLongLabel} 대비 ${fmtSigned(data.latest.value - data.maLong, 3)}`,
                text: data.latest.value > data.maLong
                  ? "장기 평균 위에 있어 추세·수준이 평균보다 높은 상태입니다. 평균 회귀 압력과 추세 지속이 충돌하는 구간으로, 어느 쪽이 이기는지는 이 지표를 움직이는 펀더멘털의 방향이 정합니다."
                  : "장기 평균 아래에 있어 추세·수준이 평균보다 낮은 상태입니다. 평균 회귀 여지와 구조적 하락 가능성을 함께 봐야 합니다.",
              } : null,
              volatilityImpact("변동성 (연율)", data.volatilityPct),
              data.maxDrawdown
                ? drawdownImpact("고점 대비 최대 하락", data.maxDrawdown.pct)
                : null,
              data.recession && has(data.recession.mean) && has(data.latest?.value) ? {
                label: `경기침체기 평균 ${fmtNumber(data.recession.mean, 3)} vs 최신 ${fmtNumber(data.latest.value, 3)}`,
                text: Math.abs(data.latest.value - data.recession.mean)
                  <= Math.abs(data.recession.mean) * 0.1 + 0.1
                  ? "최신값이 과거 침체기 평균에 가깝습니다. 한 지표의 유사성이 침체를 뜻하지는 않지만, 시장이 침체 시나리오를 가격에 반영하기 쉬운 위치입니다."
                  : "최신값이 과거 침체기 평균과 거리가 있어, 이 지표만으로는 침체 국면과 닮았다고 보기 어렵습니다.",
              } : null,
              data.velocity && has(data.velocity.recentChangeAbs) && has(data.velocity.priorChangeAbs) ? {
                label: "변화 속도",
                text: Math.abs(data.velocity.recentChangeAbs) > Math.abs(data.velocity.priorChangeAbs) * 1.5
                  ? "최근 변화 속도가 직전 구간보다 빨라졌습니다. 시장은 수준보다 속도의 변화에 반응하는 경우가 많아, 이 가속이 이어지는지가 다음 국면을 정합니다."
                  : Math.abs(data.velocity.recentChangeAbs) < Math.abs(data.velocity.priorChangeAbs) * 0.5
                    ? "최근 변화 속도가 직전 구간보다 둔해졌습니다. 방향 전환의 초기 신호일 수 있지만, 한 구간의 둔화만으로 추세 전환을 단정할 수 없습니다."
                    : "변화 속도가 직전 구간과 비슷해 추세가 유지되는 모습입니다.",
              } : null,
              data.correlation
                ? correlationImpact(data.titleKo, data.correlation.withId, data.correlation.value, data.correlation.n)
                : null,
              (() => {
                const shock = data.shocks.find((x) => has(x.change12mAbs));
                return shock ? {
                  label: `과거 충격 반응 (${shock.labelKo})`,
                  text: `충격 후 12개월 변화가 ${fmtSigned(shock.change12mAbs, 3)}였습니다. 과거 충격의 반응 경로는 정책 대응과 초기 조건에 따라 달라지므로, 다음 충격에서 같은 경로가 반복된다는 보장은 없습니다. 다만 이 지표가 충격에 얼마나 민감한지의 크기를 가늠하는 기준이 됩니다.`,
                } : null;
              })(),
            ]}
            caution="역사적 백분위·평균은 선택한 표본 구간에 의존합니다. 구조가 바뀐 지표는 과거 분포가 현재의 정상 수준을 대표하지 못할 수 있습니다."
          />
        </>
      )}
    </section>
  );
}

export function RegimePanel() {
  const query = useQuery({ queryKey: ["regimes"], queryFn: () => api.getRegimeComparison({}) });
  const data = query.data;
  return (
    <section aria-label="경제 국면 비교">
      <SectionTitle>경제 국면 비교 (Historical Regime Comparison)</SectionTitle>
      {query.isPending && <p className="text-sm text-[var(--dim)]">국면별 평균을 계산 중입니다…</p>}
      {data && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-sm">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1">국면</th>
                  {data.metrics.map((m) => (
                    <th key={m.key} className="px-2 py-1" title={m.note}>
                      {m.labelKo} ({m.unit})
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.regimes.map((regime) => (
                  <tr key={regime.id} className="border-b border-[var(--border)] align-top">
                    <td className="px-2 py-2">
                      <div className="font-bold">{regime.labelKo}</div>
                      <div className="nowrap font-mono text-[11px] text-[var(--dim)]">
                        {regime.from} ~ {regime.to}
                      </div>
                      <div className="mt-0.5 max-w-[260px] text-[11px] leading-snug text-[var(--dim)]">{regime.rationaleKo}</div>
                    </td>
                    {data.metrics.map((m) => {
                      const value = regime.values[m.key];
                      const n = regime.sampleCounts[m.key] ?? 0;
                      return (
                        <td key={m.key} className="tnum px-2 py-2">
                          {value !== null && value !== undefined ? (
                            <>
                              {fmtNumber(value, Math.abs(value) >= 1000 ? 0 : 2)}
                              <div className="text-[10px] text-[var(--dim)]">표본 {n}</div>
                            </>
                          ) : (
                            <span className="text-[var(--dim)]">결측</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                <tr className="border-b-2 border-[var(--text)] bg-[var(--surface-alt)] align-top font-bold">
                  <td className="px-2 py-2">{data.current.labelKo}</td>
                  {data.metrics.map((m) => {
                    const value = data.current.values[m.key];
                    return (
                      <td key={m.key} className="tnum px-2 py-2">
                        {value !== null && value !== undefined ? fmtNumber(value, Math.abs(value) >= 1000 ? 0 : 2) : "-"}
                        <div className="text-[10px] font-normal text-[var(--dim)]">{data.current.asOf[m.key] ?? ""}</div>
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">{data.note}</p>
          <ul className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            {data.metrics.map((m) => (
              <li key={m.key}>
                {m.labelKo}: {m.note}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const EVENT_CATEGORIES: { id: string; label: string }[] = [
  { id: "all", label: "전체" },
  { id: "recession", label: "경기침체" },
  { id: "crisis", label: "금융위기" },
  { id: "monetary", label: "통화정책" },
  { id: "inflation", label: "인플레이션" },
  { id: "legislation", label: "입법" },
  { id: "trade", label: "무역정책" },
  { id: "geopolitics", label: "지정학" },
];

export function HistoricalEventsPanel() {
  const [category, setCategory] = useState("all");
  const query = useQuery({
    queryKey: ["historicalEvents", category],
    queryFn: () => api.getHistoricalEvents({ category }),
  });
  const items = query.data?.items ?? [];
  return (
    <section aria-label="역사적 사건">
      <SectionTitle right={<span className="text-[11px] text-[var(--dim)]">2000년 이후 · 1차 출처 연결</span>}>
        역사적 사건 데이터베이스
      </SectionTitle>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="사건 분류">
        {EVENT_CATEGORIES.map((c) => (
          <Chip key={c.id} label={c.label} active={category === c.id} onClick={() => setCategory(c.id)} />
        ))}
      </div>
      {query.isPending && <p className="mt-3 text-sm text-[var(--dim)]">사건을 불러오는 중입니다…</p>}
      {!query.isPending && items.length === 0 && (
        <EmptyState>아직 저장된 역사적 사건이 없습니다. 출처·설정의 Data Coverage에서 사건 소급 수집을 실행하세요.</EmptyState>
      )}
      <ol className="mt-3 space-y-0">
        {items.map((event) => (
          <li key={event.id} className="border-b border-[var(--border)] py-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="nowrap font-mono text-[12px] font-bold">{event.eventDate}</span>
              {event.firstPublicDate && event.firstPublicDate !== event.eventDate && (
                <span className="text-[11px] text-[var(--dim)]">최초 공개 {event.firstPublicDate}</span>
              )}
              <span className="text-[11px] font-bold text-[var(--accent)]">
                {EVENT_CATEGORIES.find((c) => c.id === event.category)?.label ?? event.category}
              </span>
              {event.institution && <span className="text-[11px] text-[var(--dim)]">{event.institution}</span>}
              <VerificationBadge level={event.verification} />
            </div>
            <h3 className="headline mt-1 text-[16px] font-bold leading-snug">{event.titleKo}</h3>
            <p className="mt-1 text-sm leading-relaxed">{event.descriptionKo}</p>
            <a
              href={event.sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-block text-[12px] font-bold text-[var(--accent)] underline underline-offset-2"
            >
              원문{event.sourceName ? ` (${event.sourceName})` : ""} 열기
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function CompanyFinancialsPanel({ ticker }: { ticker: string }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["companyFinancials", ticker],
    queryFn: () => api.getCompanyFinancials({ ticker }),
  });
  const refresh = useMutation({
    mutationFn: () => api.refreshCompanyFinancials({ ticker }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["companyFinancials"] });
      void queryClient.invalidateQueries({ queryKey: ["financialCoverage"] });
    },
  });
  // Opening a company with no stored facts collects them automatically,
  // so any constituent is analyzable without a watchlist step or a
  // manual refresh click. One attempt per ticker per mount; a failure
  // stays visible with the manual button as retry.
  const autoTried = useRef<Set<string>>(new Set());
  const factCount = query.data?.factCount;
  useEffect(() => {
    if (factCount === 0 && !autoTried.current.has(ticker) && !refresh.isPending) {
      autoTried.current.add(ticker);
      refresh.mutate();
    }
    // refresh.mutate is stable; factCount/ticker drive the attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [factCount, ticker]);
  const data = query.data;
  const fmtValue = (value: number, unit: string) => {
    if (unit === "USD" && Math.abs(value) >= 1e9) return `${fmtNumber(value / 1e9, 1)}십억 달러`;
    if (unit === "USD" && Math.abs(value) >= 1e6) return `${fmtNumber(value / 1e6, 0)}백만 달러`;
    if (unit === "shares" && Math.abs(value) >= 1e9) return `${fmtNumber(value / 1e9, 2)}십억 주`;
    if (unit === "shares" && Math.abs(value) >= 1e6) return `${fmtNumber(value / 1e6, 0)}백만 주`;
    return `${fmtNumber(value, 2)} ${unit}`;
  };
  type NormValue = NonNullable<NonNullable<typeof data>["metrics"][number]["latestAnnual"]>;
  const ValueCell = ({ value, unit }: { value: NormValue | null; unit: string }) => {
    if (!value) return <span className="text-[var(--dim)]">-</span>;
    return (
      <div>
        <div className="font-bold">
          {fmtValue(value.value, unit)}
          {value.conflict && <span className="ml-1 text-[11px] font-bold text-[var(--warn)]">개념 충돌</span>}
          {value.revised && <span className="ml-1 text-[11px] font-bold text-[var(--warn)]">수정 공시</span>}
        </div>
        <div className="text-[10px] leading-snug text-[var(--dim)]">
          {value.periodStart ? `${value.periodStart} ~ ` : ""}
          {value.periodEnd}
          {value.fiscalPeriod ? ` · ${value.fiscalPeriod}` : ""} · {value.form ?? ""} 제출 {value.filed}
        </div>
        <div className="break-all font-mono text-[10px] leading-snug text-[var(--dim)]">
          {value.concepts.join(" + ")}
        </div>
        {value.sourceUrl && (
          <a
            href={value.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] font-bold text-[var(--accent)] underline underline-offset-2"
          >
            원문 공시 {value.accession}
          </a>
        )}
        {value.conflictNote && <div className="mt-0.5 text-[11px] leading-snug text-[var(--warn)]">{value.conflictNote}</div>}
        {value.revised && value.originalValue !== null && (
          <div className="mt-0.5 text-[11px] leading-snug text-[var(--dim)]">
            원래 발표값 {fmtValue(value.originalValue, unit)} ({value.originalFiled} 제출)
          </div>
        )}
      </div>
    );
  };
  return (
    <section aria-label={`${ticker} 재무제표`}>
      <SectionTitle
        right={
          <span className="text-[11px] text-[var(--dim)]">
            SEC Company Facts XBRL 정규화{data ? ` · 사실 ${fmtNumber(data.factCount, 0)}건` : ""}
          </span>
        }
      >
        {ticker} 구조화 재무제표 (정규화)
      </SectionTitle>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
          className="border border-[var(--border-strong)] px-3 py-1 text-[13px] font-bold disabled:opacity-50"
        >
          {refresh.isPending ? "재무 재수집 중…" : "재무제표 새로고침"}
        </button>
        {refresh.data && <span className="text-[12px] text-[var(--dim)]">{refresh.data.message}</span>}
        {refresh.isError && (
          <span className="text-[12px] text-[var(--bad)]">
            재수집 실패: {refresh.error instanceof Error ? refresh.error.message : String(refresh.error)}
          </span>
        )}
      </div>
      {query.isPending && <p className="mt-2 text-sm text-[var(--dim)]">재무 사실을 불러오는 중입니다…</p>}
      {data && data.metrics.length === 0 && (
        <EmptyState>
          {refresh.isPending
            ? `${ticker} 재무를 SEC에서 수집하는 중입니다…`
            : refresh.data && !refresh.data.ok
              ? `자동 수집이 완료되지 않았습니다: ${refresh.data.message}${refresh.data.failures.length ? ` (${refresh.data.failures.join("; ")})` : ""} 위 새로고침으로 다시 시도할 수 있습니다.`
              : "아직 저장된 XBRL 재무 사실이 없습니다. 위 새로고침으로 SEC에서 수집하세요."}
        </EmptyState>
      )}
      {data && data.metrics.length > 0 && (
        <>
          <p className="mt-2 text-[12px] text-[var(--dim)]">
            최신 10-K 보고기간말 {data.completeness.latest10kReportDate ?? "-"} · 최신 10-Q 보고기간말{" "}
            {data.completeness.latest10qReportDate ?? "-"}
          </p>
          {data.completeness.warnings.length > 0 && (
            <ul className="mt-2 space-y-1 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-[12px] leading-relaxed">
              {data.completeness.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {data.ratios.map((ratio) => (
              <StatCell
                key={ratio.labelKo}
                label={ratio.labelKo}
                badge={<GateBadge gate={ratio.gate} />}
                value={ratio.valuePct !== null ? `${fmtNumber(ratio.valuePct, 1)}%` : "-"}
                sub={`${ratio.formula}${ratio.periodEnd ? ` · ${ratio.periodEnd}` : ""}${
                  ratio.gate.status !== "ok"
                    ? ` · ${ratio.gate.labelKo}: ${ratio.gate.reasons.join(" · ")}`
                    : ""
                }`}
              />
            ))}
          </div>
          <MarketImpact
            title={`${ticker} 재무 비율·추세의 시장 영향`}
            items={[
              ...data.ratios.map((ratio) => {
                if (!has(ratio.valuePct)) return null;
                if (ratio.gate.status === "quarantined") {
                  return {
                    label: `${ratio.labelKo} ${fmtNumber(ratio.valuePct, 1)}% (격리)`,
                    text: `격리된 값이라 시장 영향 해석을 만들지 않습니다. ${ratio.gate.reasons.join(" · ")}`,
                  };
                }
                const v = ratio.valuePct;
                const text = ratio.labelKo.includes("이익률")
                  ? v >= 20
                    ? "마진이 높아 가격 결정력이나 규모의 경제가 있는 구조입니다. 경기 둔화 국면에서 이익 방어력이 상대적으로 크고, 시장이 질에 프리미엄을 주는 국면에서 자금이 몰릴 수 있습니다. 다만 높은 마진이 이미 배수에 반영됐는지는 밸류에이션과 함께 봐야 합니다."
                    : v >= 5
                      ? "마진이 중간 수준이라 매출 성장과 비용 관리 양쪽이 이익 방향을 정합니다. 원가·임금 압력이 마진을 먼저 건드립니다."
                      : v >= 0
                        ? "마진이 얇아 작은 매출·원가 충격에도 이익이 크게 흔들리는 구조입니다. 시장은 이런 기업에 낮은 배수를 적용하는 경향이 있습니다."
                        : "적자 구조라 자금 조달 여건과 현금 소진 속도가 주가에 직접 전달됩니다. 신용 여건이 조여지면 희석성 증자 위험이 커집니다."
                  : ratio.labelKo.includes("부채비율")
                    ? v >= 200
                      ? "레버리지가 높아 금리와 신용 스프레드 변화가 주주 가치에 증폭돼 전달됩니다. 차환 일정이 가까우면 민감도가 더 커집니다."
                      : v >= 100
                        ? "레버리지가 중간 수준이라 금리 변화의 전달은 이익 경로를 통해 완만하게 나타날 가능성이 큽니다."
                        : "레버리지가 낮아 충격 국면에서 버틸 여력이 상대적으로 크고, 자사주·투자 같은 자본 배분 선택지도 넓습니다."
                    : ratio.labelKo.includes("ROE") || ratio.labelKo.includes("ROA")
                      ? v >= 15
                        ? "자본 수익성이 높아 이익 재투자와 주주환원 여력이 큽니다. 다만 레버리지가 ROE를 밀어올린 것인지 부채비율과 함께 확인해야 합니다."
                        : v >= 5
                          ? "자본 수익성이 보통 수준이라, 개선 여부가 재평가의 관건입니다."
                          : "자본 수익성이 낮아 시장이 낮은 배수를 적용하기 쉬운 구조입니다. 개선이 확인되면 재평가 폭이 클 수 있습니다."
                      : "이 비율의 수준과 방향이 이익 전망과 자금 여건을 통해 주가에 전달됩니다.";
                return { label: `${ratio.labelKo} ${fmtNumber(v, 1)}%`, text };
              }),
              ...["매출", "영업이익", "순이익", "영업현금흐름"].map((label) => {
                const metric = data.metrics.find((m) => m.labelKo === label);
                const hist = metric?.annualHistory ?? [];
                if (hist.length < 2) return null;
                const latest = hist[hist.length - 1];
                const prev = hist[hist.length - 2];
                if (!latest || !prev || prev.value <= 0) return null;
                const growth = (latest.value / prev.value - 1) * 100;
                return {
                  label: `${label} 연간 변화 ${fmtSigned(growth, 1, "%")} (${prev.periodEnd} → ${latest.periodEnd})`,
                  text: growth >= 15
                    ? "빠른 성장이 확인되는 항목입니다. 시장은 성장 지속성을 가격에 반영하기 시작하므로, 다음 발표에서 둔화가 확인되면 되돌림 폭이 커질 수 있습니다."
                    : growth >= 0
                      ? "완만한 성장이 이어지고 있습니다. 방향이 유지되는지가 이익 전망 수정의 기준이 됩니다."
                      : "감소가 확인되는 항목입니다. 일회성 요인인지 구조적 둔화인지에 따라 시장 반응이 갈리며, 가이던스 확인이 중요합니다.",
                };
              }),
            ]}
            caution="재무 비율은 같은 기간 정규화 값으로 계산했지만 업종마다 정상 수준이 다릅니다. 섹터 상대 위치는 종목 실무분석(PRAC)의 백분위와 함께 봐야 합니다."
          />
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-sm">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1">항목</th>
                  <th className="px-2 py-1">최근 연간 / 기준일</th>
                  <th className="px-2 py-1">최근 개별 분기</th>
                  <th className="px-2 py-1">연초 누적 (YTD)</th>
                  <th className="px-2 py-1">연간 이력 (최대 12개)</th>
                </tr>
              </thead>
              <tbody>
                {data.metrics.map((metric) => (
                  <tr key={metric.id} className="border-b border-[var(--border)] align-top">
                    <td className="px-2 py-2">
                      <div className="font-bold">{metric.labelKo}</div>
                      <div className="text-[10px] text-[var(--dim)]">
                        {metric.statement} · {metric.unit}
                      </div>
                      <div className="mt-0.5 max-w-[220px] text-[11px] leading-snug text-[var(--dim)]">{metric.noteKo}</div>
                    </td>
                    <td className="tnum px-2 py-2">
                      <ValueCell value={metric.latestAnnual ?? metric.latestInstant} unit={metric.unit} />
                    </td>
                    <td className="tnum px-2 py-2">
                      <ValueCell value={metric.latestQuarter} unit={metric.unit} />
                    </td>
                    <td className="tnum px-2 py-2">
                      <ValueCell value={metric.latestYtd} unit={metric.unit} />
                    </td>
                    <td className="tnum px-2 py-2 text-[11px] leading-relaxed text-[var(--dim)]">
                      {metric.annualHistory
                        .map((h) => `${h.periodEnd}: ${fmtValue(h.value, metric.unit)}${h.conflict ? " (충돌)" : ""}`)
                        .join(" · ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <summary className="text-sm font-bold">XBRL 후보 개념 감사 — 오래된 개념·병합 제외·충돌·수정</summary>
            <div className="mt-2 space-y-3">
              {data.metrics.map((metric) => (
                <div key={metric.id}>
                  <div className="text-[13px] font-bold">{metric.labelKo}</div>
                  <ul className="mt-1 space-y-1 text-[12px] leading-relaxed text-[var(--dim)]">
                    {metric.audit.candidates.map((cand) => (
                      <li key={cand.concept}>
                        <span className="break-all font-mono text-[11px]">{cand.concept}</span> · 관계 {cand.relation}
                        {cand.stale && <span className="font-bold text-[var(--warn)]"> · 오래된 개념</span>}
                        {cand.excludedReason && <span> · {cand.excludedReason}</span>} · 사실 {cand.factCount}건 · 최신 연간{" "}
                        {cand.latestAnnualEnd ?? "-"} · 최신 분기 {cand.latestQuarterEnd ?? "-"} · 최신 기준일{" "}
                        {cand.latestInstantEnd ?? "-"} — {cand.noteKo}
                      </li>
                    ))}
                    {metric.audit.conflicts.map((conflict) => (
                      <li key={`${conflict.periodEnd}-${conflict.kind}`} className="text-[var(--warn)]">
                        충돌 {conflict.periodEnd} ({conflict.kind}): {conflict.detail}
                      </li>
                    ))}
                    {metric.audit.revisions.map((revision) => (
                      <li key={`${revision.periodEnd}-${revision.kind}`}>
                        수정 {revision.periodEnd} ({revision.kind}): 원래 {fmtValue(revision.originalValue, metric.unit)} (
                        {revision.originalFiled}) → 현재 {fmtValue(revision.currentValue, metric.unit)} ({revision.currentFiled})
                      </li>
                    ))}
                    {metric.audit.unitMismatches > 0 && (
                      <li>단위 불일치로 제외된 사실 {metric.audit.unitMismatches}건 (기대 단위 {metric.unit})</li>
                    )}
                  </ul>
                </div>
              ))}
            </div>
          </details>
          <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <summary className="text-sm font-bold">자동 회귀 검사</summary>
            <ul className="mt-2 space-y-1 text-[12px] leading-relaxed">
              {data.regression.map((check) => (
                <li key={check.label}>
                  <span className={check.ok ? "font-bold text-[var(--ok)]" : check.ok === false ? "font-bold text-[var(--bad)]" : "font-bold text-[var(--warn)]"}>
                    {check.ok ? "통과" : check.ok === false ? "실패" : "판정 불가"}
                  </span>{" "}
                  {check.label} — <span className="text-[var(--dim)]">{check.evidence}</span>
                </li>
              ))}
            </ul>
          </details>
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">{data.note}</p>
        </>
      )}
    </section>
  );
}

const BACKFILL_SCOPES: { scope: string; label: string }[] = [
  { scope: "all", label: "전체 소급 수집" },
  { scope: "fred", label: "FRED 전체 이력" },
  { scope: "bea", label: "BEA 1929년~" },
  { scope: "bls", label: "BLS 구간 수집" },
  { scope: "treasury", label: "Treasury 전체" },
  { scope: "prices", label: "일봉 OHLCV" },
  { scope: "sec", label: "SEC 공시·재무" },
  { scope: "vintages", label: "ALFRED 빈티지" },
  { scope: "events", label: "역사적 사건" },
  { scope: "audit", label: "커버리지 감사" },
  { scope: "v12", label: "V1.2 재무·신규 시리즈" },
  { scope: "resume", label: "미완료 구간만 재개" },
];

export function CoveragePanel({ setNotice }: { setNotice: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [providerFilter, setProviderFilter] = useState("all");
  const [onlyNeeds, setOnlyNeeds] = useState(false);
  // The audit table holds hundreds of rows; render a page at a time so
  // opening Sources does not build a 100k-pixel page.
  const [showCount, setShowCount] = useState(60);
  const query = useQuery({ queryKey: ["coverage"], queryFn: () => api.getCoverage({}) });
  const backfill = useMutation({
    mutationFn: (scope: string) =>
      api.runBackfill({
        scope: scope as "all" | "fred" | "bea" | "bls" | "treasury" | "prices" | "sec" | "vintages" | "events" | "audit" | "v12" | "resume",
        force: false,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (result) => {
      setNotice(result.message);
      void queryClient.invalidateQueries({ queryKey: ["coverage"] });
    },
    onError: (error) => setNotice(`소급 수집 시작 실패: ${error instanceof Error ? error.message : String(error)}`),
  });
  const recompute = useMutation({
    mutationFn: () => api.getCoverage({ refresh: true }),
    onSuccess: (result) => {
      queryClient.setQueryData(["coverage"], result);
      setNotice("커버리지 감사를 현재 저장 데이터로 다시 계산했습니다.");
    },
    onError: (error) => setNotice(`커버리지 재계산 실패: ${error instanceof Error ? error.message : String(error)}`),
  });
  const data = query.data;
  const auditedAt = data?.items.reduce<string | null>(
    (latest, item) => (latest === null || item.auditedAt > latest ? item.auditedAt : latest),
    null,
  );
  const providers = [...new Set((data?.items ?? []).map((i) => i.provider))];
  const items = (data?.items ?? []).filter(
    (i) => (providerFilter === "all" || i.provider === providerFilter) && (!onlyNeeds || i.canBackfill),
  );
  return (
    <section aria-label="데이터 커버리지">
      <SectionTitle
        right={
          data ? (
            <span className="text-[11px] text-[var(--dim)]">
              지표 관측 {fmtNumber(data.totals.indicatorObservations, 0)} · 일봉 {fmtNumber(data.totals.priceRows, 0)} · 공시{" "}
              {fmtNumber(data.totals.filings, 0)} · 재무 사실 {fmtNumber(data.totals.financialFacts, 0)} · 빈티지{" "}
              {fmtNumber(data.totals.vintages, 0)} · 사건 {fmtNumber(data.totals.events, 0)}
            </span>
          ) : undefined
        }
      >
        Data Coverage — 원자료 범위와 수집 범위
      </SectionTitle>
      <p className="text-[13px] leading-relaxed text-[var(--dim)]">
        소급 수집은 일상 갱신과 분리돼 구간별 체크포인트로 진행되며 중단 후 재개할 수 있습니다. 수집 가능한데 부족하게
        저장된 항목은 <strong className="text-[var(--warn)]">보완 필요</strong>로 표시됩니다.
        {data ? ` 현재 보완 필요 ${data.totals.needsBackfill}건.` : ""}
        {auditedAt ? ` 감사 기준 ${new Date(auditedAt).toLocaleString("ko-KR")} (24시간 이내면 저장된 감사를 그대로 표시).` : ""}
      </p>
      <div className="mt-2">
        <button
          type="button"
          disabled={recompute.isPending}
          onClick={() => recompute.mutate()}
          className="border border-[var(--border-strong)] px-3 py-1 text-[13px] font-bold disabled:opacity-50"
        >
          {recompute.isPending ? "재계산 중…" : "커버리지 다시 계산"}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="소급 수집 실행">
        {BACKFILL_SCOPES.map((item) => (
          <button
            key={item.scope}
            type="button"
            disabled={backfill.isPending}
            onClick={() => backfill.mutate(item.scope)}
            className="border border-[var(--border-strong)] px-3 py-1 text-[13px] font-bold disabled:opacity-50"
          >
            {item.label}
          </button>
        ))}
      </div>
      {data && data.jobs.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <caption className="pb-1 text-left text-[12px] font-bold text-[var(--dim)]">소급 수집 진행 상태</caption>
            <thead>
              <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                <th className="px-2 py-1">작업</th>
                <th className="px-2 py-1">상태</th>
                <th className="px-2 py-1">체크포인트</th>
                <th className="px-2 py-1">최근 갱신</th>
                <th className="px-2 py-1">오류</th>
              </tr>
            </thead>
            <tbody>
              {data.jobs.map((job) => (
                <tr key={job.jobKey} className="border-b border-[var(--border)] align-top">
                  <td className="px-2 py-1 font-bold">{job.jobKey}</td>
                  <td className="px-2 py-1">
                    {{ running: "실행 중", succeeded: "완료", partial: "부분 완료 (재개 가능)", failed: "실패 (재개 가능)" }[job.status] ?? job.status}
                  </td>
                  <td className="max-w-[320px] break-words px-2 py-1 font-mono text-[11px] text-[var(--dim)]">
                    {job.checkpoint ?? "-"}
                  </td>
                  <td className="nowrap px-2 py-1 text-[12px]">{job.updatedAt.slice(0, 16).replace("T", " ")}</td>
                  <td className="px-2 py-1 text-[12px] text-[var(--bad)]">{job.error ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-1.5" role="group" aria-label="제공처 필터">
        <Chip label="전체" active={providerFilter === "all"} onClick={() => { setProviderFilter("all"); setShowCount(60); }} />
        {providers.map((provider) => (
          <Chip
            key={provider}
            label={provider}
            active={providerFilter === provider}
            onClick={() => { setProviderFilter(provider); setShowCount(60); }}
          />
        ))}
        <Chip label="보완 필요만" active={onlyNeeds} onClick={() => { setOnlyNeeds((v) => !v); setShowCount(60); }} />
      </div>
      {query.isPending && <p className="mt-3 text-sm text-[var(--dim)]">커버리지를 계산 중입니다…</p>}
      {data && (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[860px] border-collapse text-sm">
            <thead>
              <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                <th className="px-2 py-1">시리즈</th>
                <th className="px-2 py-1">원자료 범위</th>
                <th className="px-2 py-1">수집 범위</th>
                <th className="px-2 py-1">관측 수 (수집/원자료)</th>
                <th className="px-2 py-1">커버리지</th>
                <th className="px-2 py-1">결측·중복·수정치</th>
                <th className="px-2 py-1">부족 원인·제한</th>
              </tr>
            </thead>
            <tbody>
              {items.slice(0, showCount).map((item) => (
                <tr key={item.seriesPk} className="border-b border-[var(--border)] align-top">
                  <td className="px-2 py-2">
                    <div className="font-bold">
                      {item.titleKo}
                      {item.canBackfill && <span className="ml-1 text-[11px] font-bold text-[var(--warn)]">보완 필요</span>}
                    </div>
                    <div className="font-mono text-[10px] text-[var(--dim)]">
                      {item.seriesPk} · {item.unit ?? ""} · {item.frequency ?? ""}
                    </div>
                    {item.definitionKo && (
                      <div className="mt-0.5 max-w-[300px] text-[11px] leading-snug text-[var(--dim)]">{item.definitionKo}</div>
                    )}
                  </td>
                  <td className="nowrap px-2 py-2 font-mono text-[11px]">
                    {item.sourceFirst ? `${item.sourceFirst} ~ ${item.sourceLast ?? ""}` : "감사 대기"}
                  </td>
                  <td className="nowrap px-2 py-2 font-mono text-[11px]">
                    {item.storedFirst ? `${item.storedFirst} ~ ${item.storedLast ?? ""}` : "미수집"}
                  </td>
                  <td className="tnum px-2 py-2">
                    {fmtNumber(item.storedCount, 0)}
                    {item.sourceCount !== null ? ` / ${fmtNumber(item.sourceCount, 0)}` : ""}
                  </td>
                  <td className="tnum px-2 py-2">
                    {item.coveragePct !== null ? `${fmtNumber(item.coveragePct, 1)}%` : "-"}
                  </td>
                  <td className="px-2 py-2 text-[11px] leading-snug text-[var(--dim)]">
                    결측 구간 {item.missing.length}개
                    {item.missing.slice(0, 2).map((m) => (
                      <div key={`${m.from}-${m.to}`} className="font-mono">
                        {m.from} → {m.to} ({m.gapDays}일)
                      </div>
                    ))}
                    <div>중복 {item.duplicateCount} · 수정치 {item.revisionPreserved ? "빈티지 보존" : "최신값만"}</div>
                  </td>
                  <td className="max-w-[280px] px-2 py-2 text-[11px] leading-snug">
                    <div className="font-bold">{item.cause ?? "-"}</div>
                    {item.limitation && <div className="text-[var(--dim)]">{item.limitation}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length > showCount && (
            <button
              type="button"
              onClick={() => setShowCount((n) => n + 120)}
              className="mt-3 border border-[var(--border-strong)] px-4 py-2 text-sm font-bold"
            >
              더 보기 ({fmtNumber(showCount, 0)} / {fmtNumber(items.length, 0)}행 표시 중)
            </button>
          )}
        </div>
      )}
    </section>
  );
}
