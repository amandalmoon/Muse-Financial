// Stage 3 analysis tools: screener, chart overlay, portfolio, and
// yield-curve/credit. All figures come from stored rows via the
// terminal actions; limits (dividend-excluded returns, survivorship,
// partial financial coverage, fixed-weight assumption) are shown with
// the numbers, and missing values render as —, never zero.
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { fmtNumber, fmtSigned, type Dashboard } from "./lib";
import { Chip, EmptyState, GateBadge, MultiSeriesChart, SectionTitle, YieldCurveChart } from "./components";
import { PractitionerMarket, PractitionerStock } from "./practitioner";
import {
  MarketImpact, correlationImpact, drawdownImpact, has, marketRowImpact,
  sPct, volatilityImpact, type ImpactItem,
} from "./impact";

export type TerminalTab = "screener" | "overlay" | "portfolio" | "yield" | "practitioner" | "marketPractitioner";

type ScreenerRow = ApiResponse<typeof api, "getScreener">["rows"][number];
type Preset = ApiResponse<typeof api, "getTerminalState">["presets"][number];
type Holding = ApiResponse<typeof api, "getTerminalState">["holdings"][number];

const TABS: { id: TerminalTab; label: string; desc: string }[] = [
  { id: "screener", label: "스크리너", desc: "상위 500종목 조건 검색" },
  { id: "overlay", label: "차트 비교", desc: "지수화 · 이동평균 · 낙폭 · 지표 겹치기" },
  { id: "portfolio", label: "포트폴리오", desc: "비중 입력 · 기여도 · 상관" },
  { id: "yield", label: "수익률 곡선 · 신용", desc: "만기별 곡선 변화 · 스프레드 백분위" },
  { id: "practitioner", label: "종목 실무분석", desc: "베타·VaR·기술지표·TTM 밸류에이션·컴프스·계산기" },
  { id: "marketPractitioner", label: "시장 실무분석", desc: "시장 폭·팩터·상관·선도금리·물가 모멘텀" },
];

function Notes({ notes }: { notes: string[] }) {
  return (
    <ul className="mt-3 space-y-1 text-[12px] leading-relaxed text-[var(--dim)]">
      {notes.map((n) => <li key={n}>· {n}</li>)}
    </ul>
  );
}

function Signed({ value, digits = 1, suffix = "%" }: { value: number | null; digits?: number; suffix?: string }) {
  if (value === null) return <span className="text-[var(--dim)]">—</span>;
  const color = value > 0 ? "text-[var(--up)]" : value < 0 ? "text-[var(--down)]" : "";
  const arrow = value > 0 ? "▲ " : value < 0 ? "▼ " : "";
  return <span className={`tnum font-semibold ${color}`}>{arrow}{fmtSigned(value, digits, suffix)}</span>;
}

const inputCls = "w-full border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 text-sm";
const labelCls = "mb-1 block text-[12px] font-bold text-[var(--dim)]";

function NumField({ label, value, onChange, placeholder }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string;
}) {
  return (
    <label className="block">
      <span className={labelCls}>{label}</span>
      <input
        type="number" inputMode="decimal" value={value} placeholder={placeholder}
        aria-label={label} className={inputCls}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
const toNum = (s: string): number | null => {
  const n = Number(s);
  return s.trim() === "" || !Number.isFinite(n) ? null : n;
};
const fromNum = (n: number | null): string => (n === null ? "" : String(n));
const fmtDollarVolume = (v: number | null): string =>
  v === null ? "—" : v >= 1e9 ? `$${fmtNumber(v / 1e9, 2)}B` : `$${fmtNumber(v / 1e6, 1)}M`;
const GRADE_OPTIONS = [
  { value: "", label: "전체 등급" },
  { value: "core", label: "핵심급" },
  { value: "extended", label: "확장급" },
  { value: "watch", label: "관찰급" },
  { value: "excluded", label: "제외급" },
  { value: "unclassified", label: "미분류" },
];

// ---------------------------------------------------------------- Screener

type SortKey = "marketCap" | "dollarVolume60" | "ret1m" | "ret3m" | "ret1y" | "vol1y" | "mdd1y" | "opMargin" | "roe" | "debtRatio";
const SORTS: { key: SortKey; label: string }[] = [
  { key: "marketCap", label: "시가총액" }, { key: "dollarVolume60", label: "유동성 (60일 거래대금)" },
  { key: "ret1y", label: "1년 수익률" },
  { key: "ret3m", label: "3개월 수익률" }, { key: "ret1m", label: "1개월 수익률" },
  { key: "vol1y", label: "변동성" }, { key: "mdd1y", label: "최대 낙폭" },
  { key: "opMargin", label: "영업이익률" }, { key: "roe", label: "ROE" },
  { key: "debtRatio", label: "부채비율" },
];

function Screener({ onOpenCompany }: { onOpenCompany: (ticker: string) => void }) {
  const queryClient = useQueryClient();
  const screener = useQuery({
    queryKey: ["screener"],
    queryFn: () => api.getScreener({}),
    staleTime: 5 * 60_000,
  });
  const state = useQuery({ queryKey: ["terminalState"], queryFn: () => api.getTerminalState({}) });
  const [sector, setSector] = useState("");
  const [grade, setGrade] = useState("");
  const [minCapB, setMinCapB] = useState("");
  const [ret1yMin, setRet1yMin] = useState("");
  const [ret1yMax, setRet1yMax] = useState("");
  const [volMax, setVolMax] = useState("");
  const [opMarginMin, setOpMarginMin] = useState("");
  const [roeMin, setRoeMin] = useState("");
  const [debtRatioMax, setDebtRatioMax] = useState("");
  const [above200Only, setAbove200Only] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("marketCap");
  const [sortAsc, setSortAsc] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [notice, setNotice] = useState("");

  const save = useMutation({
    mutationFn: async (presets: Preset[]) =>
      api.saveTerminalState({ presets, holdings: state.data?.holdings ?? [] }),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["terminalState"] }); },
    onError: (e) => setNotice(`저장 실패: ${e instanceof Error ? e.message : String(e)}`),
  });

  const currentPreset = (name: string): Preset => ({
    name, sector, grade, minCapB: toNum(minCapB), ret1yMin: toNum(ret1yMin), ret1yMax: toNum(ret1yMax),
    volMax: toNum(volMax), opMarginMin: toNum(opMarginMin), roeMin: toNum(roeMin),
    debtRatioMax: toNum(debtRatioMax), above200Only,
  });
  const applyPreset = (p: Preset) => {
    setSector(p.sector); setGrade(p.grade ?? ""); setMinCapB(fromNum(p.minCapB)); setRet1yMin(fromNum(p.ret1yMin));
    setRet1yMax(fromNum(p.ret1yMax)); setVolMax(fromNum(p.volMax));
    setOpMarginMin(fromNum(p.opMarginMin)); setRoeMin(fromNum(p.roeMin));
    setDebtRatioMax(fromNum(p.debtRatioMax)); setAbove200Only(p.above200Only);
  };

  const filtered = useMemo(() => {
    const rows = screener.data?.rows ?? [];
    const f = {
      minCap: toNum(minCapB), rMin: toNum(ret1yMin), rMax: toNum(ret1yMax),
      vMax: toNum(volMax), om: toNum(opMarginMin), roe: toNum(roeMin), dr: toNum(debtRatioMax),
    };
    // Quarantined ratios never pass a ratio filter and sink to the
    // bottom of a ratio ranking (the value stays visible in the row).
    const usable = (r: ScreenerRow, key: "opMargin" | "roe" | "debtRatio") =>
      r[key] !== null && r.gates[key].status !== "quarantined" ? r[key] : null;
    const pass = (r: ScreenerRow) => {
      const om = usable(r, "opMargin");
      const roe = usable(r, "roe");
      const dr = usable(r, "debtRatio");
      return (sector === "" || r.sector === sector)
        && (grade === "" || r.grade === grade)
        && (f.minCap === null || (r.marketCap !== null && r.marketCap >= f.minCap * 1e9))
        && (f.rMin === null || (r.ret1y !== null && r.ret1y >= f.rMin))
        && (f.rMax === null || (r.ret1y !== null && r.ret1y <= f.rMax))
        && (f.vMax === null || (r.vol1y !== null && r.vol1y <= f.vMax))
        && (f.om === null || (om !== null && om >= f.om))
        && (f.roe === null || (roe !== null && roe >= f.roe))
        && (f.dr === null || (dr !== null && dr <= f.dr))
        && (!above200Only || r.above200 === true);
    };
    return rows.filter(pass).sort((a, b) => {
      if (sortKey === "opMargin" || sortKey === "roe" || sortKey === "debtRatio") {
        const qa = a.gates[sortKey].status === "quarantined";
        const qb = b.gates[sortKey].status === "quarantined";
        if (qa !== qb) return qa ? 1 : -1;
      }
      const av = a[sortKey]; const bv = b[sortKey];
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return sortAsc ? av - bv : bv - av;
    });
  }, [screener.data, sector, grade, minCapB, ret1yMin, ret1yMax, volMax, opMarginMin, roeMin, debtRatioMax, above200Only, sortKey, sortAsc]);

  if (screener.isPending) return <p className="py-8 text-sm text-[var(--dim)]">상위 500종목 지표를 계산하는 중입니다…</p>;
  if (screener.isError || !screener.data) {
    return <EmptyState>스크리너 데이터를 불러오지 못했습니다. 잠시 후 다시 열어 보세요.</EmptyState>;
  }
  const { coverage, sectors, notes } = screener.data;
  const presets = state.data?.presets ?? [];

  return (
    <div>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        구성종목 {coverage.members}개 중 가격 보유 {coverage.withPrices}개, 재무 비율 보유 {coverage.withRatios}개
        {coverage.latestDate ? ` · 가격 기준일 ${coverage.latestDate}` : ""}. 조건에 값이 없는 종목은 제외됩니다.
        등급은 시가총액·60일 거래대금으로 판정하며, 등급별 재무 집계는 핵심급·확장급에서 보유율 80% 이상일 때만 합니다.
      </p>
      <p className="mt-1 text-sm leading-relaxed">
        <span className="font-black">비현실성 게이트</span>{" "}
        <span className="text-[var(--dim)]">
          정상 {coverage.okValues}개 값 · 주의 {coverage.cautionValues}개 값 · 격리 {coverage.quarantinedValues}개 값({coverage.rowsWithQuarantine}종목).
          격리값은 원계산값과 사유를 표시하되 등급 중앙값·보유율·순위·조건 필터에서 제외합니다.
        </span>
      </p>

      {screener.data.gradeSummary.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-collapse text-[13px] sm:min-w-[720px]">
            <thead>
              <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                <th className="px-2 py-1.5">등급</th>
                <th className="px-2 py-1.5 text-right">종목</th>
                <th className="px-2 py-1.5 text-right">재무 보유율</th>
                <th className="hidden px-2 py-1.5 text-right sm:table-cell">중앙값 1년</th>
                <th className="hidden px-2 py-1.5 text-right md:table-cell">중앙값 변동성</th>
                <th className="px-2 py-1.5 text-right">중앙값 영업이익률</th>
                <th className="hidden px-2 py-1.5 text-right sm:table-cell">중앙값 ROE</th>
                <th className="hidden px-2 py-1.5 lg:table-cell">집계 방식</th>
              </tr>
            </thead>
            <tbody>
              {screener.data.gradeSummary.map((g) => (
                <tr key={g.grade} className="border-b border-[var(--border)]">
                  <td className="px-2 py-1.5 font-black">
                    <button type="button" className="underline decoration-[var(--bronze)] decoration-2 underline-offset-4"
                      aria-label={`${g.labelKo}만 보기`} onClick={() => setGrade(g.grade)}>
                      {g.labelKo}
                    </button>
                  </td>
                  <td className="tnum px-2 py-1.5 text-right font-mono">{fmtNumber(g.count, 0)}</td>
                  <td className="tnum px-2 py-1.5 text-right font-mono">
                    {g.ratioCoveragePct !== null ? `${fmtNumber(g.ratioCoveragePct, 0)}% (${g.withRatios}개)` : "—"}
                  </td>
                  <td className="hidden px-2 py-1.5 text-right sm:table-cell"><Signed value={g.medianRet1y} /></td>
                  <td className="tnum hidden px-2 py-1.5 text-right font-mono md:table-cell">
                    {g.medianVol1y !== null ? `${fmtNumber(g.medianVol1y, 1)}%` : "—"}
                  </td>
                  <td className="tnum px-2 py-1.5 text-right font-mono">
                    {g.medianOpMargin !== null ? `${fmtNumber(g.medianOpMargin, 1)}%` : "집계 보류"}
                  </td>
                  <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">
                    {g.medianRoe !== null ? `${fmtNumber(g.medianRoe, 1)}%` : "집계 보류"}
                  </td>
                  <td className="hidden px-2 py-1.5 text-[12px] text-[var(--dim)] lg:table-cell">
                    {g.methodKo} · {g.aggregateNoteKo}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <label className="block">
          <span className={labelCls}>섹터</span>
          <select aria-label="섹터" value={sector} onChange={(e) => setSector(e.target.value)} className={inputCls}>
            <option value="">전체 섹터</option>
            {sectors.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label className="block">
          <span className={labelCls}>등급 (시가총액·유동성)</span>
          <select aria-label="등급" value={grade} onChange={(e) => setGrade(e.target.value)} className={inputCls}>
            {GRADE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        <NumField label="시가총액 최소 (십억 달러)" value={minCapB} onChange={setMinCapB} placeholder="예: 100" />
        <NumField label="1년 수익률 최소 (%)" value={ret1yMin} onChange={setRet1yMin} />
        <NumField label="1년 수익률 최대 (%)" value={ret1yMax} onChange={setRet1yMax} />
        <NumField label="변동성 최대 (연율 %)" value={volMax} onChange={setVolMax} />
        <NumField label="영업이익률 최소 (%)" value={opMarginMin} onChange={setOpMarginMin} />
        <NumField label="ROE 최소 (%)" value={roeMin} onChange={setRoeMin} />
        <NumField label="부채비율 최대 (총부채/총자산 %)" value={debtRatioMax} onChange={setDebtRatioMax} />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Chip label="200일선 위만" active={above200Only} onClick={() => setAbove200Only(!above200Only)} />
        <label className="flex items-center gap-2 text-sm">
          <span className="font-bold text-[var(--dim)]">정렬</span>
          <select aria-label="정렬 기준" value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)}
            className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-2 text-sm">
            {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </label>
        <Chip label={sortAsc ? "오름차순" : "내림차순"} active={sortAsc} onClick={() => setSortAsc(!sortAsc)} />
        <span className="text-sm font-bold">결과 {filtered.length}개</span>
      </div>

      <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <p className="text-sm font-bold">조건 세트 저장</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <input value={presetName} onChange={(e) => setPresetName(e.target.value)}
            aria-label="조건 세트 이름" placeholder="이름 (예: 저변동 고수익률)"
            className="min-w-0 flex-1 border border-[var(--border-strong)] bg-[var(--bg)] px-2.5 py-2 text-sm" />
          <button type="button" disabled={save.isPending}
            className="bg-[var(--text)] px-4 py-2 text-sm font-black text-[var(--bg)] disabled:opacity-50"
            onClick={() => {
              if (!presetName.trim()) { setNotice("조건 세트 이름을 입력하세요."); return; }
              save.mutate([...presets.filter((p) => p.name !== presetName.trim()), currentPreset(presetName.trim())]);
              setNotice(`"${presetName.trim()}" 조건 세트를 저장했습니다.`);
              setPresetName("");
            }}>
            현재 조건 저장
          </button>
        </div>
        {presets.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-2">
            {presets.map((p) => (
              <li key={p.name} className="flex items-stretch border border-[var(--border-strong)]">
                <button type="button" onClick={() => applyPreset(p)} aria-label={`조건 세트 적용: ${p.name}`}
                  className="px-3 py-2 text-sm font-bold">{p.name}</button>
                <button type="button" aria-label={`조건 세트 삭제: ${p.name}`}
                  className="border-l border-[var(--border)] px-2.5 text-sm text-[var(--dim)]"
                  onClick={() => save.mutate(presets.filter((x) => x.name !== p.name))}>×</button>
              </li>
            ))}
          </ul>
        )}
        {notice && <p role="status" className="mt-2 text-[13px] font-semibold">{notice}</p>}
      </div>

      <SectionTitle right={<span className="text-xs text-[var(--dim)]">종목을 누르면 기업 화면으로 이동</span>}>
        스크리너 결과
      </SectionTitle>
      {filtered.length === 0 ? (
        <EmptyState>조건을 만족하는 종목이 없습니다. 재무 비율 조건은 수집된 기업에만 값이 있습니다.</EmptyState>
      ) : (
        <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {filtered.slice(0, 100).map((r) => (
            <li key={r.symbol} className="py-2.5">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <button type="button" onClick={() => onOpenCompany(r.symbol)}
                  aria-label={`${r.symbol} 기업 화면 열기`}
                  className="font-mono text-[15px] font-black underline decoration-[var(--bronze)] decoration-2 underline-offset-4">
                  {r.symbol}
                </button>
                <span className="min-w-36 flex-1 truncate text-sm">{r.name}</span>
                <span className="border border-[var(--border-strong)] px-1.5 py-px text-[11px] font-black">{r.gradeLabelKo}</span>
                <span className="text-[12px] text-[var(--dim)]">{r.sector ?? "미분류"}</span>
                <span className="tnum text-sm font-bold">
                  {r.close !== null ? `$${fmtNumber(r.close, 2)}` : "—"}
                  {r.marketCap !== null ? ` · 시총 $${fmtNumber(r.marketCap / 1e9, 0)}B${r.marketCapSourceLabelKo === "발행주식수×가격 보완값" ? " (주식수×가격)" : ""}` : ""}
                </span>
              </div>
              <p className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[13px]">
                <span>1개월 <Signed value={r.ret1m} /></span>
                <span>3개월 <Signed value={r.ret3m} /></span>
                <span>1년 <Signed value={r.ret1y} /></span>
                <span className="tnum">변동성 {fmtNumber(r.vol1y, 1)}%</span>
                <span>낙폭 <Signed value={r.mdd1y} /></span>
                <span className="tnum">52주 고점 대비 {fmtSigned(r.distHigh52w, 1, "%")}</span>
                <span>{r.above200 === null ? "200일선 —" : r.above200 ? "200일선 위" : "200일선 아래"}</span>
              </p>
              <p className="mt-0.5 flex flex-wrap items-baseline gap-x-4 gap-y-0.5 text-[13px] text-[var(--dim)]">
                <span className="tnum">영업이익률 {fmtNumber(r.opMargin, 1)}% <GateBadge gate={r.gates.opMargin} /></span>
                <span className="tnum">순이익률 {fmtNumber(r.netMargin, 1)}% <GateBadge gate={r.gates.netMargin} /></span>
                <span className="tnum">ROE {fmtNumber(r.roe, 1)}% <GateBadge gate={r.gates.roe} /></span>
                <span className="tnum">부채비율 {fmtNumber(r.debtRatio, 1)}% <GateBadge gate={r.gates.debtRatio} /></span>
                <span className="tnum">60일 거래대금 {fmtDollarVolume(r.dollarVolume60)}</span>
                {r.turnover60Pct !== null && <span className="tnum">회전율 {fmtNumber(r.turnover60Pct, 2)}%</span>}
                {r.finPeriodEnd && <span>재무 기준 {r.finPeriodEnd}</span>}
              </p>
              {(r.quarantinedCount > 0 || r.cautionCount > 0) && (
                <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
                  {([
                    ["영업이익률", r.gates.opMargin],
                    ["순이익률", r.gates.netMargin],
                    ["ROE", r.gates.roe],
                    ["부채비율", r.gates.debtRatio],
                  ] as const)
                    .filter(([, g]) => g.status !== "ok")
                    .map(([label, g]) => `${label} ${g.labelKo}: ${g.reasons.join(" · ")}`)
                    .join(" / ")}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {filtered.length > 100 && (
        <p className="mt-2 text-[13px] text-[var(--dim)]">상위 100개만 표시합니다. 조건을 좁히거나 정렬을 바꿔 보세요.</p>
      )}
      {filtered.length > 0 && (() => {
        const median = (xs: (number | null)[]): number | null => {
          const vs = xs.filter((v): v is number => has(v)).sort((a, b) => a - b);
          return vs.length === 0 ? null : vs[Math.floor(vs.length / 2)] ?? null;
        };
        const medRet = median(filtered.map((r) => r.ret1y));
        const medVol = median(filtered.map((r) => r.vol1y));
        const medMdd = median(filtered.map((r) => r.mdd1y));
        const above = filtered.filter((r) => r.above200 === true).length;
        const aboveKnown = filtered.filter((r) => r.above200 !== null).length;
        const sectorCounts = new Map<string, number>();
        for (const r of filtered) {
          if (r.sector) sectorCounts.set(r.sector, (sectorCounts.get(r.sector) ?? 0) + 1);
        }
        const topSector = [...sectorCounts.entries()].sort((a, b) => b[1] - a[1])[0];
        const coreShare = filtered.filter((r) => r.grade === "core").length / filtered.length * 100;
        const medOp = median(filtered.map((r) =>
          r.gates.opMargin.status === "quarantined" ? null : r.opMargin));
        const medRoe = median(filtered.map((r) =>
          r.gates.roe.status === "quarantined" ? null : r.roe));
        return (
          <MarketImpact
            title="스크리너 결과 집합의 시장 영향"
            items={[
              {
                label: `결과 ${filtered.length}개 · 1년 수익률 중앙값 ${sPct(medRet)}`,
                text: has(medRet) && medRet > 20
                  ? "조건을 통과한 종목들이 이미 크게 오른 상태입니다. 추세가 강한 집합이라 자금 유입이 이어질 수 있지만, 기대가 가격에 많이 반영돼 실적 실망 시 되돌림 폭도 큽니다. 과거 수익률 조건으로 거른 집합은 그 자체로 생존·선택 편향이 있습니다."
                  : has(medRet) && medRet < -10
                    ? "조건을 통과한 종목들이 이미 크게 내린 상태입니다. 악재 반영이 진행됐을 수 있지만, 하락 이유가 구조적이면 싼 가격이 더 싸질 수 있습니다. 반전은 이익 전망의 방향 전환이 확인될 때 나타나는 경우가 많습니다."
                    : "결과 집합의 과거 성과가 극단적이지 않아, 방향은 앞으로의 이익 전망과 금리 경로가 정하기 쉽습니다.",
              },
              aboveKnown > 0 ? {
                label: `200일선 위 ${fmtNumber(above / aboveKnown * 100, 0)}%`,
                text: above / aboveKnown >= 0.7
                  ? "대부분 종목이 장기 추세 위에 있어 추세 추종 자금이 붙기 쉬운 집합입니다. 다만 과열이 쌓이면 차익 매물이 넓게 나올 수 있습니다."
                  : above / aboveKnown <= 0.3
                    ? "대부분 종목이 장기 추세 아래에 있어, 반등이 나와도 추세선 부근 매물에 막히기 쉬운 집합입니다."
                    : "추세 위·아래가 섞여 있어 종목 선별이 지수 방향보다 중요해지는 집합입니다.",
              } : null,
              volatilityImpact("변동성 중앙값", medVol),
              drawdownImpact("최대 낙폭 중앙값 (1년)", medMdd),
              topSector ? {
                label: `최다 섹터 ${topSector[0]} ${fmtNumber(topSector[1] / filtered.length * 100, 0)}%`,
                text: topSector[1] / filtered.length >= 0.4
                  ? "결과가 한 섹터에 몰려 있어, 이 집합을 담는 것은 사실상 섹터 베팅입니다. 해당 섹터의 규제·원자재·금리 민감도가 포트폴리오 전체를 좌우합니다."
                  : "섹터가 비교적 분산돼 있어 단일 섹터 충격의 영향은 제한적입니다.",
              } : null,
              {
                label: `핵심급 비중 ${fmtNumber(coreShare, 0)}%`,
                text: coreShare >= 70
                  ? "유동성이 큰 대형주 중심이라 체결 충격이 작고 지수 자금 흐름과 함께 움직입니다."
                  : coreShare <= 30
                    ? "핵심급이 아닌 종목이 많아 유동성 충격에 취약합니다. 자금 경색 국면에서는 매도 자체가 가격을 무너뜨릴 수 있어 비중과 호가 확인이 중요합니다."
                    : "대형주와 그 외 종목이 섞여 있어 유동성 수준이 종목마다 다릅니다.",
              },
              has(medOp) || has(medRoe) ? {
                label: `영업이익률 중앙값 ${has(medOp) ? `${fmtNumber(medOp, 1)}%` : "—"} · ROE 중앙값 ${has(medRoe) ? `${fmtNumber(medRoe, 1)}%` : "—"}`,
                text: "재무 비율이 있는 종목만의 중앙값입니다. 수익성이 높은 집합은 경기 둔화 국면에서 이익 방어력이 상대적으로 크지만, 그 우위가 이미 배수에 반영됐는지는 밸류에이션과 함께 봐야 합니다. 재무 미수집 종목은 이 계산에서 빠졌으므로 집합 전체의 특성으로 단정할 수 없습니다.",
              } : null,
            ]}
            caution="스크리너 결과는 조건으로 선택된 집합이라 시장 전체를 대표하지 않습니다. 과거 수익률·재무 조건은 미래 성과를 보장하지 않으며, 조건을 바꾸면 해석도 함께 바뀝니다."
          />
        );
      })()}
      <Notes notes={notes} />
    </div>
  );
}

// ---------------------------------------------------------------- Overlay

function Overlay({ data }: { data: Dashboard }) {
  const [symbolsText, setSymbolsText] = useState("NVDA, SPY");
  const [years, setYears] = useState(3);
  const [indicatorId, setIndicatorId] = useState("");
  const [submitted, setSubmitted] = useState<{ symbols: string[]; years: number; indicatorId: string | null }>(
    { symbols: ["NVDA", "SPY"], years: 3, indicatorId: null },
  );
  const [error, setError] = useState("");
  const overlay = useQuery({
    queryKey: ["overlay", submitted],
    queryFn: () => api.getOverlay(submitted),
  });
  const submit = () => {
    const symbols = symbolsText.split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (symbols.length === 0) { setError("티커를 하나 이상 입력하세요."); return; }
    if (symbols.length > 6) { setError("최대 6개까지 겹쳐 볼 수 있습니다."); return; }
    setError("");
    setSubmitted({ symbols, years, indicatorId: indicatorId || null });
  };
  const d = overlay.data;
  const chartRows = useMemo(
    () => (d?.rows ?? []).map((r) => ({ ...r, period: String(r.date ?? "") })),
    [d],
  );
  const ddKey = d?.series[0] ? `${d.series[0].key}_DD` : null;
  const ddRows = useMemo(
    () => (d && ddKey ? d.rows.map((r) => ({ period: String(r.date ?? ""), dd: typeof r[ddKey] === "number" ? r[ddKey] : null })) : []),
    [d, ddKey],
  );
  return (
    <div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto]">
        <label className="block">
          <span className={labelCls}>티커 (쉼표 구분, 최대 6개 · 첫 종목에 이동평균·낙폭 표시)</span>
          <input value={symbolsText} onChange={(e) => setSymbolsText(e.target.value)}
            aria-label="겹쳐 볼 티커" placeholder="예: NVDA, SPY, QQQ"
            className={`${inputCls} font-mono uppercase`} />
        </label>
        <div>
          <span className={labelCls}>기간</span>
          <div className="flex gap-1.5">
            {[1, 3, 5, 10].map((y) => (
              <Chip key={y} label={`${y}년`} active={years === y} onClick={() => setYears(y)} />
            ))}
          </div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <label className="block">
          <span className={labelCls}>겹칠 지표 (선택 · 우측 축, 원 단위)</span>
          <select aria-label="겹칠 지표" value={indicatorId} onChange={(e) => setIndicatorId(e.target.value)} className={inputCls}>
            <option value="">지표 없음</option>
            {data.indicators.map((i) => (
              <option key={i.id} value={i.id}>{i.titleKo} ({i.seriesId} · {i.unit})</option>
            ))}
          </select>
        </label>
        <button type="button" onClick={submit}
          className="bg-[var(--text)] px-5 py-2.5 text-sm font-black text-[var(--bg)]">
          차트 비교
        </button>
      </div>
      {error && <p role="alert" className="mt-2 bg-[var(--bad-bg)] px-3 py-2 text-[13px] font-semibold text-[var(--bad)]">{error}</p>}
      {overlay.isPending && <p className="py-8 text-sm text-[var(--dim)]">차트를 계산하는 중입니다…</p>}
      {overlay.isError && <EmptyState>차트 데이터를 불러오지 못했습니다.</EmptyState>}
      {d && (
        <>
          <SectionTitle right={<span className="text-xs text-[var(--dim)]">기준일 {d.baseDate ?? "—"} = 100</span>}>
            지수화 비교 (배당 제외)
          </SectionTitle>
          <MultiSeriesChart
            title={`${submitted.symbols.join(" · ")} 지수화 가격${d.indicatorLabel ? ` + ${d.indicatorLabel}` : ""}`}
            unitLabel="지수 (기준일=100)"
            rows={chartRows}
            series={d.series.map((s) => ({
              key: s.key, label: s.labelKo, color: "", axis: s.axis,
              dashed: s.key.includes("_MA"),
            }))}
            height={300}
          />
          {ddKey && d.series[0] && (
            <div className="mt-3">
              <MultiSeriesChart
                title={`${d.series[0].key} 낙폭 (기준일 이후 고점 대비)`}
                unitLabel="%"
                rows={ddRows}
                series={[{ key: "dd", label: "낙폭 %", color: "", axis: "left" }]}
                height={140}
              />
            </div>
          )}
          <ul className="mt-4 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {d.stats.map((s) => (
              <li key={s.symbol} className="py-2.5 text-sm">
                <span className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                  <span className="font-mono font-black">{s.symbol}</span>
                  {s.gradeLabelKo && (
                    <span className="border border-[var(--border-strong)] px-1.5 py-px text-[11px] font-black">{s.gradeLabelKo}</span>
                  )}
                  {s.found ? (
                    <>
                      <span>{s.from} ~ {s.to} · {s.bars}거래일</span>
                      <span>수익률 <Signed value={s.retPct} /></span>
                      <span className="tnum">변동성 {fmtNumber(s.volPct, 1)}%</span>
                      <span>최대 낙폭 <Signed value={s.mddPct} /></span>
                      <span className="tnum">60일 거래대금 {fmtDollarVolume(s.dollarVolume60)}</span>
                    </>
                  ) : (
                    <span className="text-[var(--bad)]">저장된 일봉이 없습니다. 기업 화면에서 열면 수집이 시작됩니다.</span>
                  )}
                </span>
                <span className="mt-0.5 block text-[12px] leading-relaxed text-[var(--dim)]">{s.interpretationKo}</span>
              </li>
            ))}
          </ul>
          {(() => {
            const found = d.stats.filter((s) => s.found && has(s.retPct));
            if (found.length === 0) return null;
            const sorted = [...found].sort((a, b) => (b.retPct ?? 0) - (a.retPct ?? 0));
            const best = sorted[0];
            const worst = sorted[sorted.length - 1];
            const items: (ImpactItem | null)[] = [];
            if (best && worst && best.symbol !== worst.symbol) {
              items.push({
                label: `상대 성과 격차 ${best.symbol} ${sPct(best.retPct)} vs ${worst.symbol} ${sPct(worst.retPct)}`,
                text: `기간 중 ${(best.retPct ?? 0) - (worst.retPct ?? 0) >= 50 ? "격차가 매우 커 자금이 한쪽으로 강하게 쏠린 구간입니다. 이런 격차 뒤에는 추세 지속과 평균 회귀가 충돌하는데, 어느 쪽이 이기는지는 이익 전망의 방향이 정하는 경우가 많습니다" : "격차가 보통 수준이라 종목 고유 요인보다 시장·섹터 공통 요인이 성과를 좌우한 구간으로 읽힙니다"}. 지수화 차트는 시작점 선택에 민감하므로, 시작점을 바꾸면 격차의 크기도 달라집니다.`,
              });
            }
            for (const s of found) {
              items.push(volatilityImpact(`${s.symbol} 변동성`, s.volPct));
              items.push(drawdownImpact(`${s.symbol} 최대 낙폭`, s.mddPct));
            }
            if (d.indicatorLabel) {
              items.push({
                label: `지표 겹치기: ${d.indicatorLabel}`,
                text: "우측 축 지표와 주가의 동행은 상관일 뿐 인과가 아닙니다. 지표가 주가를 움직이는 경로(할인율·이익·위험선호)를 특정할 수 있을 때만 시장 영향으로 읽을 수 있고, 두 시리즈 모두 추세를 가지면 겉보기 동행이 과장됩니다.",
              });
            }
            return <MarketImpact title="차트 비교 결과의 시장 영향" items={items} />;
          })()}
          <Notes notes={d.notes} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Portfolio

function Portfolio() {
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ["terminalState"], queryFn: () => api.getTerminalState({}) });
  const [draft, setDraft] = useState<Holding[] | null>(null);
  const [years, setYears] = useState(3);
  const [notice, setNotice] = useState("");
  const holdings = draft ?? state.data?.holdings ?? [];
  const valid = holdings.filter((h) => h.symbol.trim() !== "" && h.weight > 0);
  const portfolio = useQuery({
    queryKey: ["portfolio", valid, years],
    queryFn: () => api.getPortfolio({ holdings: valid, years }),
    enabled: valid.length > 0,
  });
  const save = useMutation({
    mutationFn: async (next: Holding[]) =>
      api.saveTerminalState({ presets: state.data?.presets ?? [], holdings: next }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["terminalState"] });
      setNotice("보유 종목을 저장했습니다.");
    },
    onError: (e) => setNotice(`저장 실패: ${e instanceof Error ? e.message : String(e)}`),
  });
  const setHolding = (i: number, patch: Partial<Holding>) =>
    setDraft(holdings.map((h, j) => (j === i ? { ...h, ...patch } : h)));
  const totalWeight = valid.reduce((s, h) => s + h.weight, 0);
  const d = portfolio.data;
  const chartRows = useMemo(
    () => (d?.rows ?? []).map((r) => ({ period: r.date, portfolio: r.portfolio, benchmark: r.benchmark })),
    [d],
  );

  return (
    <div>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        보유 종목과 비중을 입력하면 기간 수익률·기여도·변동성·상관 구조를 저장 일봉으로 계산합니다.
        입력값은 서버에 저장돼 다시 열어도 유지됩니다.
      </p>
      <div className="mt-4 space-y-2">
        {holdings.map((h, i) => (
          <div key={i} className="flex gap-2">
            <input value={h.symbol} aria-label={`보유 종목 ${i + 1} 티커`} placeholder="티커 (예: NVDA)"
              className="min-w-0 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 font-mono text-sm uppercase"
              onChange={(e) => setHolding(i, { symbol: e.target.value.toUpperCase() })} />
            <input type="number" inputMode="decimal" value={h.weight || ""} aria-label={`보유 종목 ${i + 1} 비중`}
              placeholder="비중" className="w-28 border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 text-sm"
              onChange={(e) => setHolding(i, { weight: Number(e.target.value) || 0 })} />
            <button type="button" aria-label={`보유 종목 ${i + 1} 삭제`}
              className="border border-[var(--border-strong)] px-3 text-sm text-[var(--dim)]"
              onClick={() => setDraft(holdings.filter((_, j) => j !== i))}>삭제</button>
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" className="border border-[var(--border-strong)] px-4 py-2 text-sm font-bold"
          onClick={() => setDraft([...holdings, { symbol: "", weight: 0 }])}>
          종목 추가
        </button>
        <button type="button" disabled={save.isPending}
          className="bg-[var(--text)] px-4 py-2 text-sm font-black text-[var(--bg)] disabled:opacity-50"
          onClick={() => save.mutate(valid)}>
          보유 종목 저장
        </button>
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-bold text-[var(--dim)]">기간</span>
          {[1, 3, 5, 10].map((y) => (
            <Chip key={y} label={`${y}년`} active={years === y} onClick={() => setYears(y)} />
          ))}
        </div>
        {totalWeight > 0 && <span className="text-sm text-[var(--dim)]">비중 합 {fmtNumber(totalWeight, 1)} (100으로 정규화해 계산)</span>}
      </div>
      {notice && <p role="status" className="mt-2 text-[13px] font-semibold">{notice}</p>}

      {valid.length === 0 && (
        <div className="mt-5"><EmptyState>보유 종목이 비어 있습니다. 티커와 비중을 입력하면 바로 분석이 표시됩니다.</EmptyState></div>
      )}
      {valid.length > 0 && portfolio.isPending && (
        <p className="py-8 text-sm text-[var(--dim)]">포트폴리오를 계산하는 중입니다…</p>
      )}
      {d && valid.length > 0 && (
        <>
          <SectionTitle right={<span className="text-xs text-[var(--dim)]">{d.from ?? "—"} ~ {d.to ?? "—"} · 공통 {d.tradingDays}거래일</span>}>
            포트폴리오 vs SPY (기준일=100, 배당 제외)
          </SectionTitle>
          <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-3">
            {[
              ["포트폴리오 수익률", <Signed key="a" value={d.retPct} />],
              ["SPY 수익률", <Signed key="b" value={d.benchmarkRetPct} />],
              ["변동성 (연율)", <span key="c" className="tnum">{fmtNumber(d.volPct, 1)}% (SPY {fmtNumber(d.benchmarkVolPct, 1)}%)</span>],
              ["최대 낙폭", <Signed key="d" value={d.mddPct} />],
              ["SPY 최대 낙폭", <Signed key="e" value={d.benchmarkMddPct} />],
              ["보유 종목", <span key="f" className="tnum">{valid.length}개{d.missing.length > 0 ? ` (제외 ${d.missing.length}개)` : ""}</span>],
            ].map(([label, value]) => (
              <div key={String(label)} className="bg-[var(--surface)] px-3 py-2.5">
                <p className="text-[12px] font-bold text-[var(--dim)]">{label}</p>
                <p className="mt-0.5 text-[16px] font-black">{value}</p>
              </div>
            ))}
          </div>
          <div className="mt-3">
            <MultiSeriesChart
              title="포트폴리오 누적 지수 vs SPY"
              unitLabel="지수 (기준일=100)"
              rows={chartRows}
              series={[
                { key: "portfolio", label: "포트폴리오", color: "", axis: "left" },
                { key: "benchmark", label: "SPY (S&P 500 추종 ETF)", color: "", axis: "left", dashed: true },
              ]}
              height={280}
            />
          </div>
          <SectionTitle>종목별 기여도</SectionTitle>
          <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {d.contributions.map((c) => (
              <li key={c.symbol} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2.5 text-sm">
                <span className="font-mono font-black">{c.symbol}</span>
                {c.gradeLabelKo && (
                  <span className="border border-[var(--border-strong)] px-1.5 py-px text-[11px] font-black">{c.gradeLabelKo}</span>
                )}
                <span className="tnum">비중 {fmtNumber(c.weightPct, 1)}%</span>
                <span>{c.sector ?? "미분류"}</span>
                <span className="tnum text-[var(--dim)]">60일 거래대금 {fmtDollarVolume(c.dollarVolume60)}</span>
                {c.found ? (
                  <>
                    <span>종목 수익률 <Signed value={c.retPct} /></span>
                    <span>기여도 <Signed value={c.contributionPct} digits={2} suffix="%p" /></span>
                  </>
                ) : (
                  <span className="text-[var(--bad)]">저장 일봉 없음 — 계산에서 제외</span>
                )}
              </li>
            ))}
          </ul>
          {d.gradeWeights.length > 0 && (
            <>
              <SectionTitle right={<span className="text-xs text-[var(--dim)]">확장급 이하 비중은 유동성 점검 대상</span>}>
                등급 비중 (시가총액·유동성 분류)
              </SectionTitle>
              <ul className="space-y-1.5">
                {d.gradeWeights.map((g) => (
                  <li key={g.gradeLabelKo} className="flex items-center gap-3 text-sm">
                    <span className="w-44 shrink-0 truncate font-bold">
                      {g.gradeLabelKo}{" "}
                      <span className="font-mono text-[12px] font-medium text-[var(--dim)]">{g.symbols.join(", ")}</span>
                    </span>
                    <span className="h-3 flex-1 bg-[var(--surface-alt)]">
                      <span
                        className={`block h-full ${g.gradeLabelKo === "핵심급" ? "bg-[var(--bronze)]" : "bg-[var(--warn)]"}`}
                        style={{ width: `${Math.min(100, g.weightPct)}%` }}
                      />
                    </span>
                    <span className="tnum w-16 text-right font-bold">{fmtNumber(g.weightPct, 1)}%</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {d.sectorWeights.length > 0 && (
            <>
              <SectionTitle>섹터 비중</SectionTitle>
              <ul className="space-y-1.5">
                {d.sectorWeights.map((s) => (
                  <li key={s.sector} className="flex items-center gap-3 text-sm">
                    <span className="w-44 shrink-0 truncate">{s.sector}</span>
                    <span className="h-3 flex-1 bg-[var(--surface-alt)]">
                      <span className="block h-full bg-[var(--bronze)]" style={{ width: `${Math.min(100, s.weightPct)}%` }} />
                    </span>
                    <span className="tnum w-16 text-right font-bold">{fmtNumber(s.weightPct, 1)}%</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {d.correlations.length > 0 && (
            <>
              <SectionTitle right={<span className="text-xs text-[var(--dim)]">일별 수익률 · 공통 거래일</span>}>
                종목 간 상관 (절대값 큰 순)
              </SectionTitle>
              <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {d.correlations.map((c) => (
                  <li key={`${c.a}-${c.b}`} className="flex flex-wrap items-baseline gap-x-4 py-2 text-sm">
                    <span className="font-mono font-bold">{c.a} × {c.b}</span>
                    <span className="tnum font-black">{fmtNumber(c.value, 2)}</span>
                    <span className="text-[var(--dim)]">표본 {c.sample}일</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {(() => {
            const topSector = [...d.sectorWeights].sort((a, b) => b.weightPct - a.weightPct)[0];
            const topContrib = [...d.contributions]
              .filter((c) => has(c.contributionPct))
              .sort((a, b) => Math.abs(b.contributionPct ?? 0) - Math.abs(a.contributionPct ?? 0))[0];
            const corrValues = d.correlations
              .map((c) => c.value)
              .filter((v): v is number => has(v));
            const avgCorr = corrValues.length > 0
              ? corrValues.reduce((s, v) => s + v, 0) / corrValues.length
              : null;
            const nonCore = d.gradeWeights
              .filter((g) => g.gradeLabelKo !== "핵심급")
              .reduce((s, g) => s + g.weightPct, 0);
            return (
              <MarketImpact
                title="포트폴리오 결과의 시장 영향"
                items={[
                  has(d.retPct) && has(d.benchmarkRetPct) ? {
                    label: `SPY 대비 ${sPct(d.retPct - d.benchmarkRetPct, 1)}p`,
                    text: d.retPct > d.benchmarkRetPct
                      ? "기간 중 지수를 웃돌았습니다. 초과 성과가 소수 종목 집중에서 왔는지, 섹터 배분에서 왔는지에 따라 지속 가능성이 다릅니다. 고정 비중 리밸런싱 가정이라 실제 보유 수익과는 다를 수 있습니다."
                      : "기간 중 지수에 못 미쳤습니다. 방어적 구성의 대가인지, 종목 선별의 문제인지는 변동성·낙폭과 함께 봐야 합니다. 하락장에서 덜 떨어졌다면 상대 성과가 국면별로 뒤집힐 수 있습니다.",
                  } : null,
                  volatilityImpact("포트폴리오 변동성", d.volPct, d.benchmarkVolPct),
                  drawdownImpact("포트폴리오 최대 낙폭", d.mddPct),
                  topSector ? {
                    label: `최대 섹터 ${topSector.sector} ${fmtNumber(topSector.weightPct, 1)}%`,
                    text: topSector.weightPct >= 40
                      ? "한 섹터에 집중돼 있어, 그 섹터의 규제·금리·원자재 충격이 포트폴리오 전체를 좌우합니다. 종목 수를 늘려도 섹터가 같으면 분산 효과는 제한적입니다."
                      : "섹터 집중이 과도하지 않아 단일 섹터 충격의 영향은 제한적입니다.",
                  } : null,
                  topContrib ? {
                    label: `최대 기여 ${topContrib.symbol} ${fmtSigned(topContrib.contributionPct, 2, "%p")}`,
                    text: "성과가 이 종목에 크게 의존하고 있습니다. 실적 발표 같은 종목 이벤트 하나가 포트폴리오 수익률을 좌우할 수 있어, 비중 상한과 이벤트 일정 확인이 중요합니다.",
                  } : null,
                  has(avgCorr) ? {
                    label: `평균 종목 간 상관 ${fmtNumber(avgCorr, 2)}`,
                    text: avgCorr >= 0.6
                      ? "종목들이 강하게 연동돼 있어 분산 효과가 작습니다. 시장 충격이 오면 대부분이 함께 하락할 가능성이 큽니다."
                      : avgCorr >= 0.35
                        ? "연동이 중간 수준이라 분산 효과가 부분적으로 작동합니다. 위기 국면에서는 상관이 높아지는 경향이 있어 평상시 수치보다 분산 효과가 작아질 수 있습니다."
                        : "연동이 낮아 분산 효과가 상대적으로 큽니다. 다만 위기 국면에서는 상관이 급등할 수 있습니다.",
                  } : null,
                  d.correlations[0]
                    ? correlationImpact(d.correlations[0].a, d.correlations[0].b, d.correlations[0].value, d.correlations[0].sample)
                    : null,
                  nonCore > 0 ? {
                    label: `핵심급 아닌 비중 ${fmtNumber(nonCore, 1)}%`,
                    text: nonCore >= 40
                      ? "유동성이 얇은 종목 비중이 커, 자금 경색 국면에서 매도 충격과 호가 스프레드 확대가 낙폭을 키울 수 있습니다."
                      : "유동성이 얇은 종목 비중이 제한적이라 체결 충격 위험은 상대적으로 작습니다.",
                  } : null,
                ]}
                caution="포트폴리오 계산은 고정 비중 매일 리밸런싱·배당 제외 가정입니다. 실제 시장 영향은 보유 비중이 가격 변화로 drift하는 현실과 거래비용을 포함하면 달라집니다."
              />
            );
          })()}
          <Notes notes={d.notes} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Yield/credit

function YieldCredit() {
  const query = useQuery({ queryKey: ["yieldCredit"], queryFn: () => api.getYieldCredit({}) });
  if (query.isPending) return <p className="py-8 text-sm text-[var(--dim)]">수익률 곡선과 신용 지표를 불러오는 중입니다…</p>;
  if (query.isError || !query.data) return <EmptyState>금리·신용 데이터를 불러오지 못했습니다.</EmptyState>;
  const d = query.data;
  const toPoints = (key: "current" | "ago1m" | "ago1y") =>
    d.curve.map((c) => ({ maturity: c.labelKo, years: c.years, value: c[key] }));
  return (
    <div>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        금리·신용은 거시 지표라 종목 등급 분류를 적용하지 않습니다. 등급별 분석은 스크리너·차트 비교·
        포트폴리오와 알림, 시장 화면의 등급별 시장 폭에서 적용됩니다.
      </p>
      <SectionTitle right={
        <span className="text-xs text-[var(--dim)]">
          현재 {d.curveDate ?? "—"} · 1개월 전 {d.curveAgo1mDate ?? "—"} · 1년 전 {d.curveAgo1yDate ?? "—"} (공통 관측일)
        </span>
      }>
        국채 수익률 곡선 변화
      </SectionTitle>
      <YieldCurveChart
        title="국채 수익률곡선"
        current={toPoints("current")} ago1m={toPoints("ago1m")} ago1y={toPoints("ago1y")}
        currentDate={d.curveDate} ago1mDate={d.curveAgo1mDate} ago1yDate={d.curveAgo1yDate}
      />
      <ul className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
        {d.curve.map((c) => (
          <li key={c.labelKo} className="flex flex-wrap items-baseline gap-x-4 py-2 text-sm">
            <span className="w-16 font-bold">{c.labelKo}</span>
            <span className="tnum font-black">{fmtNumber(c.current, 2)}%</span>
            <span className="tnum text-[var(--dim)]">1개월 전 {fmtNumber(c.ago1m, 2)}%</span>
            <span>1개월 변화 {c.current !== null && c.ago1m !== null
              ? <Signed value={c.current - c.ago1m} digits={2} suffix="%p" /> : "—"}</span>
            <span className="tnum text-[var(--dim)]">1년 전 {fmtNumber(c.ago1y, 2)}%</span>
            <span>1년 변화 {c.current !== null && c.ago1y !== null
              ? <Signed value={c.current - c.ago1y} digits={2} suffix="%p" /> : "—"}</span>
          </li>
        ))}
      </ul>
      {(() => {
        const at = (years: number) => d.curve.find((c) => c.years === years);
        const y2 = at(2); const y10 = at(10); const y3m = at(0.25);
        const chg = (c: typeof y2) =>
          c && has(c.current) && has(c.ago1m) ? c.current - c.ago1m : null;
        const c2 = chg(y2); const c10 = chg(y10);
        const items: (ImpactItem | null)[] = [];
        if (y10 && has(y10.current)) {
          items.push({
            label: `국채 10년 ${fmtNumber(y10.current, 2)}%`,
            text: y10.current >= 4.5
              ? "장기금리 수준이 높아 주식 밸류에이션의 할인율 부담이 큽니다. 고배수 성장주와 금리 민감 섹터(부동산·유틸리티)가 먼저 압박받고, 현금·단기채의 상대 매력이 커져 주식으로의 자금 유입이 제한될 수 있습니다."
              : y10.current <= 3.5
                ? "장기금리 수준이 낮아 할인율 부담이 작고 배수 확장에 우호적입니다. 다만 낮은 금리가 성장 공포를 반영한 것이라면 이익 전망 하향이 상쇄 요인이 됩니다."
                : "장기금리가 중간 수준이라, 수준 자체보다 변화 방향과 속도가 주식 반응을 좌우하기 쉽습니다.",
          });
        }
        if (has(c2) && has(c10)) {
          const steepen = c10 - c2;
          items.push({
            label: `최근 1개월 곡선 변화 (2년 ${fmtSigned(c2, 2, "%p")} · 10년 ${fmtSigned(c10, 2, "%p")})`,
            text: Math.abs(steepen) < 0.05
              ? "단기·장기가 비슷하게 움직인 평행 이동에 가깝습니다. 전체 할인율이 함께 변하므로 주식 전반의 배수에 같은 방향으로 전달됩니다."
              : steepen > 0
                ? c10 > 0
                  ? "장기금리가 더 오른 베어 스티프닝입니다. 기간 프리미엄·발행 부담·물가 우려가 반영될 때 나타나며, 할인율 상승으로 고배수 종목에 부담이 큽니다. 은행 예대마진에는 우호적일 수 있습니다."
                  : "단기금리가 더 내린 불 스티프닝입니다. 완화 기대가 반영될 때 나타나며 위험자산에 우호적일 수 있지만, 배경이 경기 위축 우려이면 이익 하향이 상쇄합니다."
                : c2 > 0
                  ? "단기금리가 더 오른 베어 플래트닝입니다. 긴축 기대가 강해지는 모습으로, 성장·유동성 양쪽에 부담이 됩니다."
                  : "장기금리가 더 내린 불 플래트닝입니다. 성장·물가 둔화 기대가 반영될 때 나타나며, 채권에는 우호적이지만 주식에는 이익 전망 하향 신호일 수 있습니다.",
          });
        }
        if (y3m && has(y3m.current)) {
          items.push({
            label: `단기금리(3개월) ${fmtNumber(y3m.current, 2)}%`,
            text: "단기금리는 정책금리에 연동돼 현금·머니마켓 수익률을 정합니다. 단기금리가 높을수록 위험자산이 넘어야 할 허들 수익률이 높아져, 배수 확장이 제한되고 현금 보유의 기회비용이 낮아집니다.",
          });
        }
        return <MarketImpact title="수익률 곡선 변화의 시장 영향" items={items} />;
      })()}

      <SectionTitle>금리차 (스프레드)</SectionTitle>
      <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
        {d.spreads.map((s) => (
          <li key={s.labelKo} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 py-2.5 text-sm">
            <span className="font-bold">{s.labelKo}</span>
            <span className="tnum text-[16px] font-black">{fmtSigned(s.value, 2, "%p")}</span>
            <span>1개월 변화 <Signed value={s.change1mPp} digits={2} suffix="%p" /></span>
            <span className="tnum">이력 백분위 {fmtNumber(s.percentile, 1)}%</span>
            <span className="text-[12px] text-[var(--dim)]">
              기준 {s.date ?? "—"} · 표본 {s.sampleFrom ?? "—"}~{s.sampleTo ?? "—"} {s.sampleCount.toLocaleString()}개
            </span>
            <span className="block w-full text-[12px] leading-relaxed">
              <strong className="font-bold">시장 영향</strong>{" "}
              <span className="text-[var(--dim)]">
                {marketRowImpact({
                  labelKo: s.labelKo, value: s.value, unit: "%p",
                  change1m: s.change1mPp, change1y: null, percentile: s.percentile,
                })}
              </span>
            </span>
          </li>
        ))}
      </ul>

      <SectionTitle right={<span className="text-xs text-[var(--dim)]">차트 최근 약 3년 · 백분위는 전체 표본</span>}>
        신용 스프레드 · 금융여건
      </SectionTitle>
      <div className="space-y-4">
        {d.credit.map((c) => (
          <div key={c.id}>
            <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
              <span className="font-bold">{c.labelKo}</span>
              <span className="tnum text-[16px] font-black">{fmtNumber(c.value, 2)}{c.unit === "%p" ? "%p" : ""}</span>
              <span>1개월 변화 <Signed value={c.change1mPp} digits={2} suffix={c.unit === "%p" ? "%p" : ""} /></span>
              <span className="tnum text-[var(--dim)]">1년 전 {fmtNumber(c.ago1y, 2)}</span>
              <span className="tnum">백분위 {fmtNumber(c.percentile, 1)}%</span>
              <span className="text-[12px] text-[var(--dim)]">
                기준 {c.date ?? "—"} · 표본 {c.sampleFrom ?? "—"}~{c.sampleTo ?? "—"} {c.sampleCount.toLocaleString()}개
              </span>
            </p>
            <p className="mt-1 text-[12px] leading-relaxed">
              <strong className="font-bold">시장 영향</strong>{" "}
              <span className="text-[var(--dim)]">
                {marketRowImpact({
                  labelKo: c.labelKo, value: c.value, unit: c.unit,
                  change1m: c.change1mPp, change1y: null, percentile: c.percentile,
                })}
              </span>
            </p>
            <div className="mt-1.5">
              <MultiSeriesChart
                title={`${c.labelKo} 추이`}
                unitLabel={c.unit}
                rows={c.points.map((p) => ({ period: p.date, value: p.value }))}
                series={[{ key: "value", label: c.labelKo, color: "", axis: "left" }]}
                height={130}
              />
            </div>
          </div>
        ))}
      </div>
      <Notes notes={d.notes} />
    </div>
  );
}

// ---------------------------------------------------------------- Screen

export function TerminalScreen({
  data, initialTab, onOpenCompany,
}: {
  data: Dashboard;
  initialTab: TerminalTab;
  onOpenCompany: (ticker: string) => void;
}) {
  const [tab, setTab] = useState<TerminalTab>(initialTab);
  useEffect(() => { setTab(initialTab); }, [initialTab]);
  return (
    <div>
      <div className="border-b-2 border-[var(--text)] pb-3 pt-4">
        <p className="eyebrow">EXPLORE · 분석 도구</p>
        <h2 className="headline mt-1 text-[26px] font-black leading-tight sm:text-[32px]">분석 도구</h2>
        <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-[var(--dim)]">
          스크리너, 차트 비교, 포트폴리오, 수익률 곡선·신용, 종목·시장 실무분석을 저장된 실제 데이터로 계산합니다.
          각 분석·계산 결과에는 그 수치가 할인율·이익 기대·위험 프리미엄·유동성·신용·정책 기대 중 어떤 경로로
          시장에 전달될 수 있는지를 설명하는 시장 영향 해석을 함께 표시합니다. 조건부 해석이며 예측이 아닙니다.
          종목은 시가총액·유동성 등급(핵심급·확장급·관찰급·제외급·미분류)으로 분류해 등급에 맞는 방식으로 집계·해석합니다.
          명령줄에서 SCR · CHART · PORT · YC · PRAC · FACTOR 로 바로 열 수 있습니다.
        </p>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="tablist" aria-label="분석 도구 탭">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id}
            aria-label={`${t.label} 탭: ${t.desc}`}
            onClick={() => setTab(t.id)}
            className={tab === t.id
              ? "border border-[var(--text)] bg-[var(--text)] px-3.5 py-2 text-sm font-black text-[var(--bg)]"
              : "border border-[var(--border-strong)] px-3.5 py-2 text-sm font-bold text-[var(--dim)]"}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="mt-4">
        {tab === "screener" && <Screener onOpenCompany={onOpenCompany} />}
        {tab === "overlay" && <Overlay data={data} />}
        {tab === "portfolio" && <Portfolio />}
        {tab === "yield" && <YieldCredit />}
        {tab === "practitioner" && <PractitionerStock />}
        {tab === "marketPractitioner" && <PractitionerMarket />}
      </div>
    </div>
  );
}
