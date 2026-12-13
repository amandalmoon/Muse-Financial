import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import {
CATEGORY_LABELS,
VERIFICATION_LABELS,
fmtDateOnly,
fmtEventTime,
fmtKst,
fmtKstFull,
fmtNumber,
fmtSigned,
providerState,
relativeTime,
type Analysis,
type Dashboard,
type Indicator,
type NewsItem,
} from "./lib";
import {
Chip,
ContributionWaterfall,
EmptyState,
ImportanceDots,
IndicatorCard,
MultiSeriesChart,
YieldCurveChart,
NewsCard,
SectionTitle,
VerificationBadge,
} from "./components";
import {
AcceptancePanel,
AutoRefreshPlanPanel,
SectorReturnsTable,
VintagePanel,
} from "./v1panels";
import { OperationsPanel } from "./operations";
import { FinancialMonitorShell } from "./design";
import type { ResearchReportId } from "./research";
import { CoveragePanel, HistoricalStatsPanel, RegimePanel } from "./history";

const FIELDS = actionFields<typeof Actions>();

export function App() {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [openNewsId, setOpenNewsId] = useState<number | null>(null);
  const [researchReportId, setResearchReportId] = useState<ResearchReportId>("daily");
  const autoTried = useRef(false);

  const dashboard = useQuery({ queryKey: ["dashboard"], queryFn: () => api.getDashboard({}) });
  const invalidate = () => queryClient.invalidateQueries();

  const refreshAll = useMutation({
    mutationFn: () => api.refreshAllData({ force: true }),
    onSuccess: (result) => {
      const failed = result.results.filter((r) => !r.ok);
      setNotice(
        failed.length === 0 && result.secOk
          ? "제공처를 다시 호출했습니다. FRED·BEA는 커넥터 수집 작업이 끝나면 자동으로 반영됩니다."
          : `일부 수집이 실패했습니다 (${failed.map((f) => f.provider).join(", ")}${result.secOk ? "" : ", SEC"}). 실패한 제공처는 기존 저장 데이터를 유지했습니다. 출처·설정에서 사유를 확인하세요.`,
      );
    },
    onError: () => setNotice("전체 새로고침 요청이 실패했습니다. 저장된 데이터는 그대로입니다."),
    onSettled: invalidate,
  });

  const refreshNews = useMutation({
    mutationFn: () => api.refreshNews({}),
    onSuccess: (result) => setNotice(result.message),
    onError: () => setNotice("뉴스 수집 작업을 시작하지 못했습니다."),
    onSettled: invalidate,
  });

  const bootstrap = useMutation({
    mutationFn: () => api.bootstrap({}),
    onSettled: invalidate,
  });

  const setNewsState = useMutation({
    mutationFn: (args: { eventId: number; read?: boolean; bookmarked?: boolean }) =>
      api.setNewsState(args),
    onSettled: invalidate,
  });

  const data = dashboard.data;

  // First ever open with nothing stored: populate once from real sources.
  // Later opens render stored rows as-is so persistence is visible.
  useEffect(() => {
    if (!data || autoTried.current) return;
    const nothingStored =
      data.newsTotal === 0 &&
      data.indicators.every((i) => i.latestValue === null) &&
      data.providers.every((p) => !p.lastAttemptAt);
    if (nothingStored) {
      autoTried.current = true;
      bootstrap.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const openNews = (item: NewsItem) => {
    setOpenNewsId(item.id);
    if (!item.read) setNewsState.mutate({ eventId: item.id, read: true });
  };
  const toggleBookmark = (item: NewsItem) =>
    setNewsState.mutate({ eventId: item.id, bookmarked: !item.bookmarked });

  const busy = refreshAll.isPending || bootstrap.isPending;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-[1380px] px-4 pb-14 sm:px-6 lg:px-8">
        {notice && (
          <p role="status" className="mt-3 rounded-[var(--radius)] bg-[var(--surface-alt)] px-4 py-3 text-sm leading-relaxed">
            {notice}
          </p>
        )}
        {dashboard.isPending && <p className="py-12 text-sm text-[var(--dim)]">저장된 금융 정보를 불러오는 중입니다…</p>}
        {dashboard.error && (
          <div className="mt-4 rounded-[var(--radius)] bg-[var(--bad-bg)] px-4 py-3 text-sm text-[var(--bad)]" role="alert">
            저장된 정보를 불러오지 못했습니다. 잠시 후 다시 열어보세요.
          </div>
        )}
        {data && (
          <FinancialMonitorShell
            data={data}
            onOpenNews={openNews}
            onToggleBookmark={toggleBookmark}
            setNotice={setNotice}
            onCollectNews={() => refreshNews.mutate()}
            collectingNews={refreshNews.isPending}
            onRefreshAll={() => refreshAll.mutate()}
            refreshingAll={busy}
            renderArchive={() => <ArchiveView onOpenNews={openNews} onToggleBookmark={toggleBookmark} />}
            renderSources={() => <SourcesView data={data} setNotice={setNotice} />}
            renderMarketsExtras={() => (
              <>
                <SectorReturnsTable sectors={data.quotes.filter((q) => q.groupName === "sector")} />
                <EarningsPanel />
                <AnalysisRisk />
                <HistoricalStatsPanel
                  kind="price"
                  id="SPY"
                  correlateOptions={[
                    { kind: "indicator", id: "fred:DGS10", label: "국채 10년물 수익률" },
                    { kind: "indicator", id: "fred:VIXCLS", label: "VIX" },
                    { kind: "price", id: "QQQ", label: "QQQ 일봉" },
                  ]}
                />
              </>
            )}
            renderIndicatorsExtras={(indicatorId) => (
              <>
                <HistoricalStatsPanel
                  kind="indicator"
                  id={indicatorId ?? "bea:GDP_GROWTH_Q"}
                  correlateOptions={[
                    { kind: "indicator", id: "bls:LNS14000000", label: "실업률" },
                    { kind: "indicator", id: "fred:DGS10", label: "국채 10년물 수익률" },
                    { kind: "indicator", id: "bea:CORE_PCE_PRICE_M", label: "근원 PCE 가격지수" },
                    { kind: "price", id: "SPY", label: "SPY 일봉" },
                  ]}
                />
                <AnalysisEconomy />
              </>
            )}
            renderRegimesExtras={() => <RegimePanel />}
            renderCompaniesExtras={(ticker) => (
              <HistoricalStatsPanel
                kind="price"
                id={ticker}
                correlateOptions={[{ kind: "price", id: "SPY", label: "SPY 일봉" }]}
              />
            )}
            researchReportId={researchReportId}
            onResearchReportIdChange={setResearchReportId}
          />
        )}
      </main>

      {openNewsId !== null && (
        <NewsDetailOverlay
          id={openNewsId}
          onClose={() => setOpenNewsId(null)}
          onOpenNews={(item) => openNews(item)}
          onToggleBookmark={toggleBookmark}
        />
      )}
    </div>
  );
}

function byId(data: Dashboard, id: string): Indicator | undefined {
  return data.indicators.find((i) => i.id === id);
}

type RangeKey = "1m" | "3m" | "1y" | "5y" | "all";
type ModeKey = "level" | "rangePct" | "periodPct" | "yoyPct" | "periodDiff";
interface TsPoint {
  date: string;
  label?: string;
  value: number | null;
  releaseDate?: string | null;
  fetchedAt?: string | null;
}

const RANGE_MONTHS: Record<RangeKey, number | null> = { "1m": 1, "3m": 3, "1y": 12, "5y": 60, all: null };
const FREQ_RANK: Record<string, number> = { daily: 0, weekly: 1, monthly: 2, quarterly: 3 };
const FREQ_LABEL: Record<string, string> = { daily: "일별", weekly: "주간", monthly: "월간", quarterly: "분기" };

function transformPoints(points: TsPoint[], mode: ModeKey, frequency: string): TsPoint[] {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  if (mode === "level") return sorted;
  const yoySteps = frequency === "daily" ? 252 : frequency === "weekly" ? 52 : frequency === "quarterly" ? 4 : 12;
  return sorted.map((point, i) => {
    if (point.value === null) return { ...point, value: null };
    if (mode === "rangePct") return point; // rebased after range filter
    const baseIndex = mode === "yoyPct" ? i - yoySteps : i - 1;
    const base = baseIndex >= 0 ? sorted[baseIndex] : undefined;
    if (!base || base.value === null) return { ...point, value: null };
    if (mode === "periodDiff") return { ...point, value: point.value - base.value };
    if (base.value === 0) return { ...point, value: null };
    return { ...point, value: ((point.value - base.value) / Math.abs(base.value)) * 100 };
  });
}

function bucketKey(date: string, frequency: string): string {
  if (frequency === "monthly") return date.slice(0, 7);
  if (frequency === "quarterly") {
    const month = Number(date.slice(5, 7));
    return `${date.slice(0, 4)}Q${Math.floor((month - 1) / 3) + 1}`;
  }
  if (frequency === "weekly") {
    const d = new Date(`${date}T00:00:00Z`);
    const day = (d.getUTCDay() + 6) % 7; // Monday = 0
    d.setUTCDate(d.getUTCDate() - day);
    return d.toISOString().slice(0, 10);
  }
  return date;
}

function bucketize(points: TsPoint[], frequency: string): Map<string, number | null> {
  const map = new Map<string, number | null>();
  for (const point of points) map.set(bucketKey(point.date, frequency), point.value);
  return map;
}

function downloadCsv(filename: string, header: string[], rows: (string | number | null)[][]) {
  const escape = (v: string | number | null) => {
    const text = v === null ? "" : String(v);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const csv = [header, ...rows].map((row) => row.map(escape).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function TimeSeriesPanel({
  title,
  unit,
  frequency,
  points,
  sourceUrl,
  sourceLabel,
  compareOptions,
  downloadName,
  defaultMode = "level",
  levelLabel = "절대 수준",
  modeNote,
}: {
  title: string;
  unit: string;
  frequency: string;
  points: TsPoint[];
  sourceUrl?: string;
  sourceLabel?: string;
  compareOptions?: Indicator[];
  downloadName: string;
  defaultMode?: ModeKey;
  levelLabel?: string;
  modeNote?: string;
}) {
  const [range, setRange] = useState<RangeKey>("1y");
  const [mode, setMode] = useState<ModeKey>(defaultMode);
  const [advancedOpen, setAdvancedOpen] = useState(
    () => typeof window === "undefined" || window.matchMedia("(min-width: 640px)").matches,
  );
  const [compareId, setCompareId] = useState("");
  const [showRaw, setShowRaw] = useState(false);
  const compareQuery = useQuery({
    queryKey: ["indicator", compareId],
    queryFn: () => api.getIndicatorSeries({ id: compareId }),
    enabled: compareId.length > 0,
  });
  const compare = compareId ? compareQuery.data : undefined;

  const { rows, series, alignNote, unitLabel } = useMemo(() => {
    const months = RANGE_MONTHS[range];
    const allDates = points.map((p) => p.date).sort();
    const latest = allDates[allDates.length - 1];
    const cutoff = (() => {
      if (!months || !latest) return null;
      // Calendar months anchored to the latest observation, with
      // month-end clamping (Mar 31 - 1 month = Feb 28/29, not Mar 3).
      const [year = 1970, month = 1, day = 1] = latest.split("-").map(Number);
      const total = year * 12 + (month - 1) - months;
      const targetYear = Math.floor(total / 12);
      const targetMonth = (total % 12) + 1;
      const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
      const targetDay = Math.min(day, lastDay);
      return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
    })();
    const inRange = (list: TsPoint[]) => (cutoff ? list.filter((p) => p.date >= cutoff) : list);
    const rebase = (list: TsPoint[]) => {
      if (mode !== "rangePct") return list;
      const first = list.find((p) => p.value !== null && p.value !== 0);
      if (!first || first.value === null) return list;
      const base = first.value;
      return list.map((p) => ({
        ...p,
        value: p.value === null ? null : ((p.value - base) / Math.abs(base)) * 100,
      }));
    };
    const primary = rebase(inRange(transformPoints(points, mode, frequency)));
    const compareFreq = compare?.summary.frequency ?? frequency;
    const alignFreq =
      (FREQ_RANK[compareFreq] ?? 0) > (FREQ_RANK[frequency] ?? 0) ? compareFreq : frequency;
    const primaryBuckets = bucketize(primary, alignFreq);
    const compareBuckets = compare
      ? bucketize(rebase(inRange(transformPoints(compare.points, mode, compareFreq))), alignFreq)
      : new Map<string, number | null>();
    const keys = [...new Set([...primaryBuckets.keys(), ...compareBuckets.keys()])].sort();
    const chartRows = keys.map((key) => ({
      period: key,
      x: key,
      primary: primaryBuckets.get(key) ?? null,
      compare: compareBuckets.get(key) ?? null,
    }));
    const sameUnit = !compare || compare.summary.unit === unit || mode !== "level";
    const chartSeries = [
      { key: "primary", label: title, color: "var(--series-1)", axis: "left" as const },
      ...(compare
        ? [
            {
              key: "compare",
              label: `${compare.summary.titleKo} (${compare.summary.seriesId})`,
              color: "var(--series-2)",
              axis: sameUnit ? ("left" as const) : ("right" as const),
            },
          ]
        : []),
    ];
    const note = compare
      ? compareFreq === frequency
        ? `정렬 기준: 같은 ${FREQ_LABEL[frequency]} 관측기간끼리 맞췄습니다. 결측 구간은 선을 잇지 않습니다.`
        : `정렬 기준: 관측 빈도가 달라 낮은 빈도(${FREQ_LABEL[alignFreq]})로 맞췄고, 각 기간의 마지막 관측값을 사용했습니다(보간 없음).${sameUnit ? "" : " 단위가 달라 오른쪽 축을 사용합니다."}`
      : `관측 빈도 ${FREQ_LABEL[frequency] ?? frequency}. 결측 구간은 선을 잇지 않습니다.`;
    const label =
      mode === "level"
        ? compare && !sameUnit
          ? `${unit} / ${compare.summary.unit}`
          : unit
        : mode === "periodDiff"
          ? `${unit} 차이`
          : "%";
    return { rows: chartRows, series: chartSeries, alignNote: note, unitLabel: label };
  }, [points, range, mode, frequency, compare, title, unit]);

  const ranges: [RangeKey, string][] = [
    ["1m", "1개월"],
    ["3m", "3개월"],
    ["1y", "1년"],
    ["5y", "5년"],
    ["all", "전체"],
  ];
  const modes: [ModeKey, string][] = [
    ["level", levelLabel],
    ["rangePct", "기간 시작 대비 %"],
    ["periodPct", "직전 관측 대비 %"],
    ["yoyPct", levelLabel.includes("지수") ? "물가상승률 (전년동월비 %)" : "전년 대비 %"],
    ["periodDiff", "직전 대비 차이"],
  ];
  const actualRows = rows.filter((row) => row.primary !== null);
  const actualFirst = actualRows[0]?.period;
  const actualLast = actualRows[actualRows.length - 1]?.period;
  const rangeLabel = ranges.find(([value]) => value === range)?.[1] ?? range;
  const rawRows = [...points].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 24);
  const releaseCount = points.filter((p) => p.releaseDate).length;

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-1.5" role="group" aria-label={`${title} 조회 기간`}>
        {ranges.map(([value, label]) => (
          <Chip key={value} label={label} active={range === value} onClick={() => setRange(value)} />
        ))}
        <span className="ml-1 text-[11px] text-[var(--dim)]">
          요청 {rangeLabel} · 실제 <span className="nowrap font-mono">{actualFirst ?? "—"} ~ {actualLast ?? "—"}</span> · 관측 {actualRows.length}개
        </span>
      </div>
      <details
        className="mb-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5"
        open={advancedOpen}
        onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
      >
        <summary className="text-xs font-bold text-[var(--dim)]">
          차트 설정 · {modes.find(([value]) => value === mode)?.[1] ?? mode}
          {compareId ? " · 비교 중" : ""}
        </summary>
        <div className="flex flex-wrap items-center gap-1.5 pt-2" role="group" aria-label={`${title} 표시 방식`}>
          {modes.map(([value, label]) => (
            <Chip key={value} label={label} active={mode === value} onClick={() => setMode(value)} />
          ))}
        </div>
      <div className="flex flex-wrap items-center gap-2 py-2">
        {compareOptions && compareOptions.length > 0 && (
          <label className="flex items-center gap-2 text-[13px] font-semibold text-[var(--dim)]">
            복수 지표 비교
            <select
              aria-label="비교 지표 선택"
              value={compareId}
              onChange={(e) => setCompareId(e.target.value)}
              className="max-w-56 border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-[13px] text-[var(--text)]"
            >
              <option value="">비교 안 함</option>
              {compareOptions.map((ind) => (
                <option key={ind.id} value={ind.id}>
                  {ind.titleKo} ({ind.seriesId})
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className="border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-[13px] font-bold"
          aria-label={`${title} 데이터 CSV 다운로드`}
          onClick={() =>
            downloadCsv(
              `${downloadName}-${range}-${mode}.csv`,
              ["기준기간", title, ...(series[1] ? [series[1].label] : [])],
              rows.map((r) => [r.period, r.primary, ...(series[1] ? [r.compare] : [])]),
            )
          }
        >
          CSV 다운로드
        </button>
        <button
          type="button"
          className="border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-[13px] font-bold"
          aria-expanded={showRaw}
          onClick={() => setShowRaw((v) => !v)}
        >
          {showRaw ? "원자료 닫기" : "원자료 열람"}
        </button>
        {sourceUrl && (
          <a href={sourceUrl} target="_blank" rel="noreferrer" className="text-[13px] font-bold text-[var(--accent)] underline underline-offset-2">
            {sourceLabel ?? "공식 원본"}
          </a>
        )}
      </div>
      </details>
      {modeNote && <p className="mb-2 text-[11px] leading-relaxed text-[var(--dim)]">{modeNote}</p>}
      <MultiSeriesChart title={title} unitLabel={unitLabel} rows={rows} series={series} />
      <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
        {alignNote}
        {mode === "yoyPct" && frequency === "daily" ? " 일별 전년 대비는 252거래일 전 관측값 기준입니다." : ""}
        {releaseCount > 0
          ? ` 발표일(vintage)이 기록된 관측 ${releaseCount}건은 원자료 표에서 확인할 수 있습니다.`
          : " 이 지표는 원본 API가 관측별 발표일을 제공하지 않아 발표일을 표시하지 않습니다(수집 시각과 구분)."}
      </p>
      {showRaw && (
        <div className="mt-2 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          <table className="w-full text-left text-xs sm:text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--dim)]">
                <th className="px-2 py-2 font-bold sm:px-3">관측기간</th>
                <th className="px-2 py-2 font-bold sm:px-3">값 ({unit})</th>
                <th className="px-2 py-2 font-bold sm:px-3">발표일</th>
                <th className="px-2 py-2 font-bold sm:px-3">수집 시각</th>
              </tr>
            </thead>
            <tbody>
              {rawRows.map((point) => (
                <tr key={point.date} className="border-b border-[var(--border)] last:border-0">
                  <td className="px-2 py-1.5 font-mono sm:px-3">{point.label ?? point.date}</td>
                  <td className="px-2 py-1.5 font-mono sm:px-3">{point.value !== null ? fmtNumber(point.value, 4) : "결측"}</td>
                  <td className="px-2 py-1.5 font-mono sm:px-3">{point.releaseDate ?? "미제공"}</td>
                  <td className="px-2 py-1.5 font-mono sm:px-3">{point.fetchedAt ? fmtKst(point.fetchedAt) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function IndicatorChartPanel({
  indicatorId,
  compareOptions,
}: {
  indicatorId: string;
  compareOptions?: Indicator[];
}) {
  const query = useQuery({
    queryKey: ["indicator", indicatorId],
    queryFn: () => api.getIndicatorSeries({ id: indicatorId }),
  });
  if (query.isPending) return <p className="py-6 text-sm text-[var(--dim)]">지표 이력을 불러오는 중입니다…</p>;
  if (!query.data) return null;
  const { summary, points } = query.data;
  const isPriceIndex = ["CUSR0000SA0", "CUSR0000SA0L1E", "WPSFD49207", "PCE_PRICE_M", "CORE_PCE_PRICE_M"].includes(summary.seriesId);
  return (
    <TimeSeriesPanel
      key={summary.id}
      title={`${summary.titleKo} (${summary.seriesId})`}
      unit={summary.unit}
      frequency={summary.frequency}
      points={points}
      sourceUrl={summary.sourceUrl}
      sourceLabel={`${summary.provider.toUpperCase()} 원본`}
      compareOptions={compareOptions?.filter((i) => i.id !== indicatorId)}
      downloadName={summary.seriesId}
      defaultMode={isPriceIndex ? "yoyPct" : "level"}
      levelLabel={isPriceIndex ? "가격지수 수준" : "절대 수준"}
      modeNote={
        isPriceIndex
          ? "가격지수 수준과 물가상승률은 다른 지표입니다. 기본 차트는 지수에서 계산한 전년동월비(%)이며, 차트 설정에서 가격지수 수준으로 바꿀 수 있습니다."
          : undefined
      }
    />
  );
}

function MetricCell({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3">
      <p className="text-[12px] font-bold text-[var(--dim)]">{label}</p>
      <p className="mt-0.5 font-mono text-lg font-semibold leading-tight">{value}</p>
      {sub && <p className="mt-0.5 text-[11px] leading-snug text-[var(--dim)]">{sub}</p>}
    </div>
  );
}

function useAnalysis() {
  return useQuery({ queryKey: ["analysis"], queryFn: () => api.getAnalysis({}) });
}

function AnalysisEconomy() {
  const query = useAnalysis();
  if (query.isPending) return <p className="py-6 text-sm text-[var(--dim)]">경제 분석을 계산하는 중입니다…</p>;
  if (!query.data) return null;
  const a: Analysis = query.data;
  return (
    <>
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">BEA <span className="nowrap font-mono">{a.gdp.period ?? "—"}</span> · 계절조정 연율</span>}
      >
        경제 분석: GDP 성장과 기여도
      </SectionTitle>
      <div className="grid gap-3 xl:grid-cols-2">
        <div className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
          <p className="text-sm">
            실질 GDP 성장률{" "}
            <strong className="tnum font-mono text-xl">{a.gdp.growth !== null ? fmtSigned(a.gdp.growth, 2, "%") : "미수집"}</strong>
            {a.gdp.contributionSum !== null && (
              <span className="ml-2 text-xs text-[var(--dim)]">
                주요 기여도 합 <span className="nowrap font-mono">{fmtSigned(a.gdp.contributionSum, 2, "%p")}</span>
                {a.gdp.sumDiff !== null ? <> · 성장률과의 차이 <span className="nowrap font-mono">{fmtSigned(a.gdp.sumDiff, 2, "%p")}</span></> : null}
              </span>
            )}
          </p>
          <div className="mt-4">
            <ContributionWaterfall
              title="GDP 성장 기여도 워터폴"
              items={a.gdp.contributions}
              totalLabel="실질 GDP 성장률"
              totalValue={a.gdp.growth}
            />
          </div>
          <p className="mt-3 text-[11px] leading-relaxed text-[var(--dim)]">{a.gdp.formula}</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
          <h3 className="text-sm font-black">민간 국내투자 세부 기여도</h3>
          <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
            비주거 구조물을 포함해 다섯 항목을 모두 표시합니다.
            {a.gdp.detailSum !== null && a.gdp.investment !== null ? (
              <> 세부 합계 <span className="nowrap font-mono font-bold text-[var(--text)]">{fmtSigned(a.gdp.detailSum, 2, "%p")}</span> · 민간 국내투자 총계 <span className="nowrap font-mono font-bold text-[var(--text)]">{fmtSigned(a.gdp.investment, 2, "%p")}</span> · 차이 <span className="nowrap font-mono">{fmtSigned(a.gdp.detailDiff, 2, "%p")}</span></>
            ) : (
              <> 같은 분기의 구조물 기여도가 아직 저장되지 않았으면 합계를 만들지 않습니다.</>
            )}
          </p>
          <div className="mt-4">
            <ContributionWaterfall
              title="민간 국내투자 세부 워터폴"
              items={a.gdp.detail}
              totalLabel="민간 국내투자"
              totalValue={a.gdp.investment}
            />
          </div>
          <p className="mt-3 text-[11px] leading-relaxed text-[var(--dim)]">
            출처: BEA NIPA 표 1.1.2 (T10102) 7행 총계와 10~14행 세부 항목. 같은 분기 값만 대조합니다.
          </p>
        </div>
      </div>

      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">BEA <span className="nowrap font-mono">{a.income.period ?? "—"}</span></span>}
      >
        개인소득·소비 변화
      </SectionTitle>
      <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        <MetricCell label="개인소득 전월비" value={fmtSigned(a.income.personalIncomeMoM, 2, "%")} sub={`3개월 연율 ${fmtSigned(a.income.personalIncome3mAnn, 1, "%")}`} />
        <MetricCell label="가처분소득 전월비" value={fmtSigned(a.income.disposableMoM, 2, "%")} sub="세후 소득" />
        <MetricCell label="개인소비지출 전월비" value={fmtSigned(a.income.pceMoM, 2, "%")} sub={`3개월 연율 ${fmtSigned(a.income.pce3mAnn, 1, "%")}`} />
        <MetricCell
          label="개인저축률"
          value={a.income.savingRate !== null ? `${fmtNumber(a.income.savingRate, 1)}%` : "—"}
          sub={a.income.savingRatePrev !== null ? `전월 ${fmtNumber(a.income.savingRatePrev, 1)}%` : undefined}
        />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">{a.income.formula}</p>

      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">PCE <span className="nowrap font-mono">{a.inflation.period ?? "—"}</span> · CPI <span className="nowrap font-mono">{a.inflation.cpiPeriod ?? "—"}</span></span>}
      >
        PCE·근원 PCE 인플레이션
      </SectionTitle>
      <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        <MetricCell label="PCE 물가 전년동월비" value={fmtSigned(a.inflation.pceYoY, 2, "%")} sub={`3개월 연율 ${fmtSigned(a.inflation.pce3mAnn, 2, "%")}`} />
        <MetricCell label="근원 PCE 전년동월비" value={fmtSigned(a.inflation.coreYoY, 2, "%")} sub={`3개월 연율 ${fmtSigned(a.inflation.core3mAnn, 2, "%")}`} />
        <MetricCell label="CPI 전년동월비" value={fmtSigned(a.inflation.cpiYoY, 2, "%")} sub="BLS 지수에서 계산" />
        <MetricCell label="근원 CPI 전년동월비" value={fmtSigned(a.inflation.coreCpiYoY, 2, "%")} sub="BLS 지수에서 계산" />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">{a.inflation.formula}</p>
    </>
  );
}

function YieldCurvePanel({ analysis }: { analysis: Analysis }) {
  return (
    <YieldCurveChart
      title="국채 수익률곡선"
      current={analysis.rates.curve}
      ago1m={analysis.rates.curve1mAgo}
      ago1y={analysis.rates.curve1yAgo}
      currentDate={analysis.rates.date}
      ago1mDate={analysis.rates.curve1mDate}
      ago1yDate={analysis.rates.curve1yDate}
    />
  );
}

function AnalysisRisk() {
  const query = useAnalysis();
  if (query.isPending) return <p className="py-6 text-sm text-[var(--dim)]">리스크 분석을 계산하는 중입니다…</p>;
  if (!query.data) return null;
  const a: Analysis = query.data;
  return (
    <>
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">공통 관측일 <span className="nowrap font-mono">{a.rates.decompositionDate ?? "없음"}</span></span>}
      >
        명목금리·실질금리·손익분기 인플레이션 (10년)
      </SectionTitle>
      <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        <MetricCell label="명목금리 DGS10" value={a.rates.nominal10 !== null ? `${fmtNumber(a.rates.nominal10, 2)}%` : "—"} sub={`기준 ${a.rates.nominalDate ?? "공통일 없음"}`} />
        <MetricCell label="실질금리 DFII10" value={a.rates.real10 !== null ? `${fmtNumber(a.rates.real10, 2)}%` : "미수집"} sub={`물가연동국채 수익률 · 기준 ${a.rates.realDate ?? "공통일 없음"}`} />
        <MetricCell label="손익분기 인플레이션 T10YIE" value={a.rates.breakeven !== null ? `${fmtNumber(a.rates.breakeven, 2)}%` : "미수집"} sub={`FRED 산출값 · 기준 ${a.rates.breakevenDate ?? "공통일 없음"}`} />
        <MetricCell
          label="참고 차이"
          value={a.rates.identityDiff !== null ? fmtSigned(a.rates.identityDiff, 3, "%p") : "—"}
          sub="명목 − 실질 − T10YIE (엄밀한 항등식 아님)"
        />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">{a.rates.formula}</p>
      <div className="mt-3">
        <YieldCurvePanel analysis={a} />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <MetricCell label="10년−2년 금리차" value={a.rates.spread10y2y !== null ? fmtSigned(a.rates.spread10y2y, 2, "%p") : "—"} />
        <MetricCell label="10년−3개월 금리차" value={a.rates.spread10y3m !== null ? fmtSigned(a.rates.spread10y3m, 2, "%p") : "미수집"} />
      </div>

      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">하이일드 기준 <span className="nowrap font-mono">{a.credit.date ?? "—"}</span> · 투자등급 기준 <span className="nowrap font-mono">{a.credit.igDate ?? "—"}</span></span>}
      >
        신용 스프레드 분석
      </SectionTitle>
      <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        <MetricCell label="하이일드 OAS" value={a.credit.hy !== null ? `${fmtNumber(a.credit.hy, 2)}%p` : "—"} sub={`1개월 변화 ${fmtSigned(a.credit.hyChange1m, 2, "%p")}`} />
        <MetricCell label="하이일드 이력 백분위" value={a.credit.hyPercentile !== null ? `${fmtNumber(a.credit.hyPercentile, 1)}%` : "—"} sub={`${a.credit.hyStartDate ?? "—"}~${a.credit.hyEndDate ?? "—"} · 일별 ${a.credit.hySampleCount.toLocaleString()}개 중 현재 이하 비율`} />
        <MetricCell label="투자등급 OAS" value={a.credit.ig !== null ? `${fmtNumber(a.credit.ig, 2)}%p` : "—"} sub={`1개월 변화 ${fmtSigned(a.credit.igChange1m, 2, "%p")}`} />
        <MetricCell label="투자등급 이력 백분위" value={a.credit.igPercentile !== null ? `${fmtNumber(a.credit.igPercentile, 1)}%` : "—"} sub={`${a.credit.igStartDate ?? "—"}~${a.credit.igEndDate ?? "—"} · 일별 ${a.credit.igSampleCount.toLocaleString()}개 중 현재 이하 비율`} />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">{a.credit.formula}</p>
      <div className="mt-3 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        {a.credit.longTerm.map((item) => (
          <MetricCell
            key={item.id}
            label={item.labelKo}
            value={item.value !== null ? `${fmtNumber(item.value, 2)}${item.unit === "%p" ? "%p" : ""}` : "미수집"}
            sub={`백분위 ${item.percentile !== null ? `${fmtNumber(item.percentile, 1)}%` : "—"} · ${item.startDate ?? "—"}~${item.date ?? "—"} · 표본 ${item.sampleCount.toLocaleString()}개 · ${item.note}`}
          />
        ))}
      </div>

      <SectionTitle>유동성·금융 스트레스 구성요소</SectionTitle>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <MetricCell label="연준 총자산" value={a.liquidity.walclTrillion !== null ? `${fmtNumber(a.liquidity.walclTrillion, 2)}조 달러` : "—"} sub={`4주 변화 ${fmtSigned(a.liquidity.walclChange4wPct, 2, "%")}`} />
        <MetricCell label="M2 전년동월비" value={fmtSigned(a.liquidity.m2YoY, 1, "%")} />
        <MetricCell label="VIX" value={a.liquidity.vix !== null ? fmtNumber(a.liquidity.vix, 1) : "—"} sub="30일 기대 변동성" />
        <MetricCell label="NFCI 금융여건" value={a.liquidity.nfci !== null ? fmtSigned(a.liquidity.nfci, 3) : "—"} sub="0보다 크면 긴축적" />
        <MetricCell label="STLFSI 금융스트레스" value={a.liquidity.stlfsi !== null ? fmtSigned(a.liquidity.stlfsi, 3) : "미수집"} sub="0이 정상 수준" />
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">{a.liquidity.formula}</p>
    </>
  );
}

function EarningsPanel() {
  const calendar = useQuery({
    queryKey: ["calendar-earnings"],
    queryFn: () => api.getCalendar({ pastDays: 0, futureDays: 120 }),
  });
  const todayEt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const earnings = (calendar.data?.items ?? []).filter(
    (i) => i.kind === "earnings" && i.eventDate >= todayEt,
  );
  const tracked = earnings.filter((i) => /^(AAPL|NVDA|MSFT) /.test(i.titleKo));
  const nearTerm = earnings.filter((i) => !/^(AAPL|NVDA|MSFT) /.test(i.titleKo)).slice(0, 12);
  const rows = [...tracked, ...nearTerm];
  return (
    <>
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">Finnhub 실적 캘린더 · EPS 예상 포함</span>}
      >
        실적 캘린더
      </SectionTitle>
      {calendar.isPending ? (
        <p className="py-4 text-sm text-[var(--dim)]">실적 일정을 불러오는 중입니다…</p>
      ) : rows.length === 0 ? (
        <EmptyState>
          저장된 실적 일정이 없습니다. Finnhub 시세 새로고침을 실행하면 추적 기업과 가까운 시장 전체 실적
          일정이 수집됩니다.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          {rows.map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5">
              <span className="font-mono text-xs font-semibold">{item.eventDate}</span>
              <span className="text-sm font-bold">{item.titleKo}</span>
              {!item.confirmed && (
                <span className="border border-[var(--warn)] px-2 py-0.5 text-[11px] font-black text-[var(--warn)]">
                  벤더 일정·IR 확정 전
                </span>
              )}
              <span className="text-xs text-[var(--dim)]">
                {item.referencePeriod ?? ""}
                {item.consensusValue !== null
                  ? ` · EPS 예상 ${fmtNumber(item.consensusValue, 2)} (Finnhub 비GAAP 컨센서스)`
                  : " · EPS 예상 미제공"}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        추적 기업(AAPL·NVDA·MSFT·관심 기업)의 다음 실적 일정과 가까운 시장 전체 일정입니다. 날짜는 Finnhub
        벤더 일정이라 기업 IR 확정 공지와 다를 수 있어 미확정으로 표시하며, EPS·매출 예상은 애널리스트
        컨센서스이지 실제 결과가 아닙니다. 전체 일정은 경제 일정 화면에서 볼 수 있습니다.
      </p>
    </>
  );
}

function ArchiveView({
  onOpenNews,
  onToggleBookmark,
}: {
  onOpenNews: (item: NewsItem) => void;
  onToggleBookmark: (item: NewsItem) => void;
}) {
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"updated" | "event" | "firstSeen" | "importance">("updated");
  const [view, setView] = useState<"list" | "article">("list");
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const news = useQuery({
    queryKey: ["news-archive", category, query, sort, bookmarkedOnly],
    queryFn: () =>
      api.getNews({
        category: category as "all" | "markets" | "macro" | "monetary" | "politics" | "world" | "companies" | "risk",
        query,
        sort,
        bookmarkedOnly,
        limit: 60,
        offset: 0,
      }),
  });
  const sortLabel =
    sort === "updated"
      ? "최근 갱신일 내림차순"
      : sort === "event"
        ? "사건 발생 시각 내림차순 (시각 미확인은 뒤)"
        : sort === "firstSeen"
          ? "최초 게시일 내림차순"
          : "중요도 내림차순, 동률이면 최근 갱신순";
  return (
    <>
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">정렬 기준: {sortLabel}</span>}
      >
        과거 뉴스 검색·저장 기사
      </SectionTitle>
      <div className="flex flex-wrap gap-2">
        <input
          {...FIELDS.getNews.query}
          aria-label="뉴스 검색"
          placeholder="제목·내용 검색"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-52 flex-1 border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm"
        />
        <Chip label="저장한 기사만" active={bookmarkedOnly} onClick={() => setBookmarkedOnly((v) => !v)} />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2" role="group" aria-label="정렬 기준">
        <span className="text-xs font-bold text-[var(--dim)]">정렬</span>
        <Chip label="최근 갱신순" active={sort === "updated"} onClick={() => setSort("updated")} />
        <Chip label="사건 발생순" active={sort === "event"} onClick={() => setSort("event")} />
        <Chip label="최초 게시순" active={sort === "firstSeen"} onClick={() => setSort("firstSeen")} />
        <Chip label="중요도순" active={sort === "importance"} onClick={() => setSort("importance")} />
        <span className="mx-1 hidden h-4 w-px bg-[var(--border)] sm:inline-block" aria-hidden />
        <span className="text-xs font-bold text-[var(--dim)]">보기</span>
        <Chip label="압축 목록" active={view === "list"} onClick={() => setView("list")} />
        <Chip label="기사형" active={view === "article"} onClick={() => setView("article")} />
      </div>
      <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="분야 필터">
        <Chip label="전체 분야" active={category === "all"} onClick={() => setCategory("all")} />
        {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
          <Chip key={value} label={label} active={category === value} onClick={() => setCategory(value)} />
        ))}
      </div>
      {news.isPending ? (
        <p className="py-8 text-sm text-[var(--dim)]">뉴스를 불러오는 중입니다…</p>
      ) : !news.data || news.data.items.length === 0 ? (
        <div className="mt-4">
          <EmptyState>
            {bookmarkedOnly
              ? "저장한 기사가 없습니다. 뉴스 카드의 저장 버튼으로 북마크할 수 있습니다."
              : "조건에 맞는 뉴스가 없습니다. 뉴스 수집·검증을 실행하거나 검색어를 바꿔보세요."}
          </EmptyState>
        </div>
      ) : (
        <>
          <p className="mt-3 text-xs text-[var(--dim)]">
            조건에 맞는 기사 총 {news.data.total}건 중 {news.data.items.length}건 표시 · {sortLabel}
          </p>
          {view === "list" ? (
            <div className="mt-2 border-t border-[var(--border)]">
              {news.data.items.map((item) => (
                <NewsCard key={item.id} item={item} onOpen={onOpenNews} onToggleBookmark={onToggleBookmark} variant="list" />
              ))}
            </div>
          ) : (
            <div className="mt-2 grid gap-x-10 md:grid-cols-2">
              {news.data.items.map((item) => (
                <NewsCard key={item.id} item={item} onOpen={onOpenNews} onToggleBookmark={onToggleBookmark} />
              ))}
            </div>
          )}
          <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
            사건 발생일, 최초 게시일, 최근 갱신일은 서로 다른 기준입니다. 같은 사건의 후속 보도는 새 게시물이 아니라
            기존 게시물에 변경 이력으로 쌓이며, 그 경우 최근 갱신일이 앞으로 이동합니다.
          </p>
        </>
      )}
    </>
  );
}

function DataCatalogPanel() {
  const catalog = useQuery({ queryKey: ["data-catalog"], queryFn: () => api.getDataCatalog({}) });
  const [provider, setProvider] = useState("all");
  const [domain, setDomain] = useState("all");
  const [query, setQuery] = useState("");
  if (catalog.isPending) return <p className="py-6 text-sm text-[var(--dim)]">데이터 품질 목록을 불러오는 중입니다…</p>;
  if (!catalog.data) return null;
  const domains = [...new Map(catalog.data.items.map((i) => [i.domain, i.domainKo])).entries()];
  const items = catalog.data.items.filter(
    (item) =>
      (provider === "all" || item.provider === provider) &&
      (domain === "all" || item.domain === domain) &&
      (query.trim() === "" ||
        `${item.seriesId} ${item.titleKo} ${item.meaningKo}`.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const countOf = (name: string) => catalog.data.items.filter((i) => i.provider === name).length;
  const storedOf = (name: string) =>
    catalog.data.items.filter((i) => i.provider === name && i.count > 0).length;
  return (
    <>
      <SectionTitle
        right={
          <span className="font-mono text-xs text-[var(--dim)]">
            FRED {storedOf("fred")}/{countOf("fred")} · BEA {storedOf("bea")}/{countOf("bea")} 시리즈 저장됨
          </span>
        }
      >
        데이터 품질 검증: 전체 시리즈 목록
      </SectionTitle>
      <div className="mb-3 flex flex-wrap gap-2">
        {(
          [
            ["all", "전체"],
            ["fred", "FRED"],
            ["bea", "BEA"],
            ["bls", "BLS"],
            ["treasury", "Treasury"],
          ] as [string, string][]
        ).map(([value, label]) => (
          <Chip key={value} label={label} active={provider === value} onClick={() => setProvider(value)} />
        ))}
        <select
          aria-label="경제 분야 필터"
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          className="border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm"
        >
          <option value="all">전 분야</option>
          {domains.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <input
          aria-label="시리즈 검색"
          placeholder="시리즈 ID·이름 검색"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-44 flex-1 border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm sm:max-w-64"
        />
      </div>
      <p className="mb-3 rounded-[var(--radius)] bg-[var(--surface-alt)] px-4 py-3 text-xs leading-relaxed text-[var(--dim)]">
        BEA 검증: 시리즈 {catalog.data.beaChecks.seriesCount}개(분기 {catalog.data.beaChecks.quarterlyCount} · 월간{" "}
        {catalog.data.beaChecks.monthlyCount}), 연간 기간 행 {catalog.data.beaChecks.annualPeriodRows}건, 중복 기간 행{" "}
        {catalog.data.beaChecks.duplicatePeriodRows}건, 단위 {catalog.data.beaChecks.units.join(" / ")}.{" "}
        {catalog.data.beaChecks.note}
      </p>
      <ul className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
        {items.map((item) => (
          <li key={item.id} className="px-4 py-3">
            <details>
              <summary className="cursor-pointer list-none">
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="font-mono text-xs font-semibold text-[var(--accent)]">{item.id}</span>
                  <span className="text-sm font-bold">{item.titleKo}</span>
                  <span className="text-[11px] font-bold text-[var(--dim)]">{item.domainKo}</span>
                  <span className="ml-auto font-mono text-[11px] text-[var(--dim)]">
                    {item.count > 0
                      ? `${item.firstPeriod} ~ ${item.lastPeriod} · ${item.count}건`
                      : "미수집"}
                  </span>
                </span>
                <span className="mt-0.5 block text-xs text-[var(--dim)]">
                  {item.unit} · {FREQ_LABEL[item.frequency] ?? item.frequency} ·{" "}
                  {item.seasonal === "SA" ? "계절조정" : item.seasonal === "NSA" ? "계절조정 안 함" : "계절조정 해당 없음"} ·{" "}
                  {item.annualized ? "연율 표기" : "연율 아님"}
                  {item.tableRef ? ` · ${item.tableRef}` : ""}
                  {item.gapCount > 0 ? ` · 큰 간격 ${item.gapCount}곳` : ""}
                  {item.duplicateCount > 0 ? ` · 중복 ${item.duplicateCount}건` : ""}
                </span>
              </summary>
              <div className="mt-2 space-y-1 text-[13px] leading-relaxed text-[var(--dim)]">
                <p>
                  <strong className="text-[var(--text)]">경제적 의미</strong> {item.meaningKo}
                </p>
                <p>
                  <strong className="text-[var(--text)]">관측·발표·수집</strong> 최초 관측 {item.firstPeriod ?? "—"},
                  최종 관측 {item.lastPeriod ?? "—"}
                  {item.latestValue !== null ? ` (값 ${fmtNumber(item.latestValue, 4)})` : ""}. 발표일 기록 비율{" "}
                  {Math.round(item.releaseCoverage * 100)}%
                  {item.latestReleaseDate ? `, 최근 발표일 ${item.latestReleaseDate}` : ""}. 마지막 수집{" "}
                  {item.lastFetchedAt ? `${fmtKstFull(item.lastFetchedAt)} (한국 시간)` : "없음"}. {item.releaseNote}
                </p>
                <p>
                  <strong className="text-[var(--text)]">결측·중복</strong> 큰 관측 간격 {item.gapCount}곳
                  {item.maxGapDays !== null ? ` (최대 ${item.maxGapDays}일)` : ""}, 중복 기간 {item.duplicateCount}건.
                  결측은 0으로 채우지 않고 차트에서 끊어 표시합니다.
                </p>
                <p>
                  <strong className="text-[var(--text)]">수정치</strong> {item.revisionNote}
                </p>
                {item.duplicateNote && (
                  <p>
                    <strong className="text-[var(--text)]">중복 의미 구분</strong> {item.duplicateNote}
                  </p>
                )}
                <p>
                  공식 출처:{" "}
                  <a href={item.sourceUrl} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline underline-offset-2">
                    {item.provider.toUpperCase()} 원본 페이지
                  </a>
                </p>
              </div>
            </details>
          </li>
        ))}
      </ul>
      {items.length === 0 && <EmptyState>조건에 맞는 시리즈가 없습니다.</EmptyState>}
    </>
  );
}

const API_RESEARCH: {
  name: string;
  free: string;
  limit: string;
  delay: string;
  data: string;
  terms: string;
  url: string;
  verdict: string;
}[] = [
  {
    name: "Congress.gov API v3",
    free: "무료 키 (api.data.gov 발급)",
    limit: "시간당 5,000회, 페이지 최대 250건",
    delay: "법안 정보 갱신 주기 따름",
    data: "법안·수정안·법률·의원·위원회·표결 등",
    terms: "공공 데이터, 키 필요",
    url: "https://github.com/LibraryOfCongress/api.congress.gov/blob/main/README.md",
    verdict: "연결 완료. Secure Vault 커넥터(custom.congress-gov)로 법안 상세·입법 활동·위원회·청문회 일정을 수집해 정치 및 정책 화면과 경제 일정에 표시합니다. User-Agent 헤더가 없으면 403이 반환되는 것을 실측했습니다.",
  },
  {
    name: "Muse finance 채널 (일봉 이력)",
    free: "추가 키·결제 없음",
    limit: "관리형 채널 한도 내",
    delay: "원본 표기(as-of·장 상태) 보존",
    data: "지수 ETF(SPY·QQQ·IWM), 업종 ETF 11종, 채권·달러·원유·변동성 ETF, 관심 종목, 일봉 이력",
    terms: "개인용 Space 표시",
    url: "https://finance.yahoo.com/",
    verdict: "일봉 이력 전용으로 사용 중입니다. 현재가는 Finnhub가 담당하고, 이 채널은 차트·기간 수익률용 종가 이력만 보완합니다. DIA는 이 채널에서 다른 종목으로 매칭돼 가격 범위로 차단되지만, Finnhub DIA 가격으로 카드가 채워집니다.",
  },
  {
    name: "Twelve Data",
    free: "Basic 무료, 카드 불필요",
    limit: "분당 8크레딧, 일 800크레딧",
    delay: "미국 주식·ETF 실시간 표기",
    data: "미국 주식·ETF·외환·암호화폐, 지수, 시계열, 실적 캘린더",
    terms: "무료는 내부 비표시(non-display) 용도 제한",
    url: "https://twelvedata.com/pricing",
    verdict: "무료 실시간 후보 1순위이나 표시 라이선스 확인이 필요합니다. 도입 시 Secure Vault 커넥터로 키를 보관합니다.",
  },
  {
    name: "Finnhub (연결됨)",
    free: "무료 키",
    limit: "분당 60회",
    delay: "미국 주식 실시간 표기",
    data: "시세·기업 뉴스·펀더멘털, 실적 캘린더(earnings calendar) 엔드포인트",
    terms: "개인용 라이선스, 재배포 금지",
    url: "https://finnhub.io/pricing",
    verdict: "연결 완료. Secure Vault 커넥터(custom.finnhub)로 ETF 대리지표·업종 ETF·개별 종목 현재가와 실적 캘린더(EPS 예상)를 수집합니다. 실호출 검증: SPY 705.29, QQQ 640.57, DIA 490.21, IWM 263.25. 과거 캔들은 무료 범위 밖이라 일봉 이력은 Muse finance 채널이 보완합니다.",
  },
  {
    name: "Massive (구 Polygon.io)",
    free: "자산군별 Basic 무료",
    limit: "분당 5회",
    delay: "무료는 장 마감(EOD), 유료 Starter 15분 지연",
    data: "주식 2년·지수 1년+ 이력. SPX·DJI·RUT 등 유명 지수는 유료 Indices 등급",
    terms: "개인용 등급, 상업 표시는 비즈니스 등급",
    url: "https://massive.com/indices",
    verdict: "실제 지수 이력에 강하지만 무료로는 핵심 지수가 제한됩니다. 승인 없는 유료 결제는 하지 않습니다.",
  },
  {
    name: "Alpha Vantage",
    free: "무료 키",
    limit: "일 25회",
    delay: "실시간·15분 지연 미국 데이터는 프리미엄 전용, 무료는 종가 중심",
    data: "주식·ETF·지수·펀더멘털·경제지표",
    terms: "개인·비상업 용도 중심",
    url: "https://www.alphavantage.co/premium/",
    verdict: "일 25회로는 지수+업종+관심 종목을 매일 갱신하기에 부족해 보조 후보입니다.",
  },
];

function ApiResearchPanel() {
  return (
    <>
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">2026-12-13 공식 가격·문서 페이지 확인</span>}
      >
        추가 API 조사: Congress.gov · 미국 주식시장
      </SectionTitle>
      <div className="grid gap-x-10 md:grid-cols-2">
        {API_RESEARCH.map((row) => (
          <article key={row.name} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <h3 className="text-sm font-black">{row.name}</h3>
              <a href={row.url} target="_blank" rel="noreferrer" className="ml-auto text-xs font-bold text-[var(--accent)] underline underline-offset-2">
                공식 문서·가격
              </a>
            </div>
            <dl className="mt-2 space-y-1 text-[13px] leading-relaxed">
              <div><dt className="inline font-bold">무료 범위 </dt><dd className="inline text-[var(--dim)]">{row.free}</dd></div>
              <div><dt className="inline font-bold">호출 제한 </dt><dd className="inline text-[var(--dim)]">{row.limit}</dd></div>
              <div><dt className="inline font-bold">데이터 지연 </dt><dd className="inline text-[var(--dim)]">{row.delay}</dd></div>
              <div><dt className="inline font-bold">제공 데이터 </dt><dd className="inline text-[var(--dim)]">{row.data}</dd></div>
              <div><dt className="inline font-bold">이용약관 </dt><dd className="inline text-[var(--dim)]">{row.terms}</dd></div>
            </dl>
            <p className="mt-2 bg-[var(--surface-alt)] px-3 py-2 text-[13px] leading-relaxed">{row.verdict}</p>
          </article>
        ))}
      </div>
      <div className="mt-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-sm leading-relaxed">
        <h3 className="font-black">보안 인증정보 입력 절차 (새 주식 API 도입 시)</h3>
        <ol className="mt-2 list-decimal space-y-1 pl-5 text-[var(--dim)]">
          <li>제공처를 고르면 Muse에게 사용자 정의 커넥터 생성을 요청합니다. 키는 채팅이나 이 Space에 붙여넣지 않습니다.</li>
          <li>전용 보안 입력 화면에서 키를 입력하면 Muse Secure Vault에만 저장되고, 공식 API 호스트로 가는 요청에만 서버 측에서 붙습니다.</li>
          <li>연결 후 실제 호출로 지수·종목 매칭과 지연 표기를 검증한 뒤 수집 모듈을 연결합니다. 키 교체·해제는 Muse 커넥터 설정에서 합니다.</li>
          <li>Congress.gov는 이미 같은 방식으로 연결됐습니다(custom.congress-gov). Space 안에 키를 입력하는 폼은 제거했습니다.</li>
        </ol>
        <p className="mt-2 text-[var(--dim)]">
          선정 결론: Finnhub 무료(분당 60회, 개인용 라이선스)를 Secure Vault 커넥터로 연결해 ETF 대리지표·
          업종 ETF·개별 종목 현재가와 실적 캘린더를 수집합니다. 지수 자체의 수준은 여전히 제공되지 않으므로
          ETF 가격임을 라벨에 명시하고, 일봉 이력은 Muse finance 채널, 금리·VIX·환율·WTI는 FRED가 담당합니다.
          Twelve Data는 무료 표시 라이선스 제한, Massive는 핵심 지수 유료가 걸림돌이라 도입하지 않았고,
          승인 없는 유료 결제는 하지 않습니다.
        </p>
      </div>
    </>
  );
}

function ImplementationStatusPanel({ data }: { data: Dashboard }) {
  const catalog = useQuery({ queryKey: ["data-catalog"], queryFn: () => api.getDataCatalog({}) });
  const fredStored = catalog.data?.items.filter((i) => i.provider === "fred" && i.count > 0).length ?? 0;
  const fredTotal = catalog.data?.items.filter((i) => i.provider === "fred").length ?? 0;
  const beaStored = catalog.data?.items.filter((i) => i.provider === "bea" && i.count > 0).length ?? 0;
  const beaTotal = catalog.data?.items.filter((i) => i.provider === "bea").length ?? 0;
  const groups: { title: string; tone: string; items: string[] }[] = [
    {
      title: "검증된 기능",
      tone: "var(--ok)",
      items: [
        `SEC EDGAR 공시 수집·저장·원문 링크·수동 새로고침 (AAPL·NVDA·MSFT)`,
        `FRED ${fredStored}/${fredTotal} · BEA ${beaStored}/${beaTotal} 시리즈 저장, Secure Vault 커넥터 경유 (키 비노출)`,
        "경제 분석 계산: GDP 기여도 합 검증, PCE 인플레이션, 명목·실질·손익분기 인플레이션 공통일 비교, 수익률곡선, 신용 스프레드 백분위",
        "시계열 인터페이스: 1개월~전체 기간, 수준/변화율 전환, 복수 지표 비교(정렬 기준 명시), CSV 다운로드, 원자료 열람",
        `뉴스 파이프라인 저장 ${data.newsTotal}건: 주장 단위 검증, 중복 제거, 변경 이력, 관련 지표·SEC 공시 연결`,
        "Finnhub 시세·실적 캘린더 연결 (custom.finnhub 커넥터, DIA 포함 실제 값 표시)",
        "장애 시 기존 데이터 유지 + 모의 HTTP 500 시험, 시도/성공 시각 분리",
      ],
    },
    {
      title: "부분 구현",
      tone: "var(--warn)",
      items: [
        "지수 시세는 실제 지수가 아닌 ETF 대리지표(SPY·QQQ·DIA·IWM)이며 라벨에 명시. 현재가는 Finnhub, 일봉 이력은 Muse finance 채널",
        "경제·정치 캘린더 연결: BEA·센서스·EIA·국채 입찰·FOMC·청문회 공식 일정 + BLS·실적은 에이전트 확인 수집. 예상치는 검증된 제공처가 없어 미제공으로 표시",
        "ALFRED 빈티지로 최초 발표값·수정 이력 추적 (출처·설정). BEA·BLS 원자료 자체의 빈티지는 API 미제공",
        "실적 일정은 Finnhub 벤더 일정(EPS 예상 포함)을 미확정으로 표시하고, 기업 IR 확정 공지가 확인되면 같은 날짜 행이 확정으로 교체됨",
        "Congress.gov 커넥터 연결: 법안 단계·위원회·청문회 일정 수집 (정치 및 정책·경제 일정 화면)",
      ],
    },
    {
      title: "미구현 (승인·키 필요)",
      tone: "var(--bad)",
      items: [
        "실제 지수 수준(SPX·DJI·RUT 자체) — 무료 제공처 없음, ETF 대리지표로 대체 중",
        "정기 자동 갱신 스케줄 — 별도 승인 전 등록하지 않음",
        "유료 데이터 구독 — 승인 없는 결제 없음",
      ],
    },
  ];
  return (
    <>
      <SectionTitle>구현 상태 구분</SectionTitle>
      <div className="grid gap-3 lg:grid-cols-3">
        {groups.map((group) => (
          <article key={group.title} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5">
            <h3 className="text-sm font-black" style={{ color: group.tone }}>
              ● {group.title}
            </h3>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-[var(--dim)]">
              {group.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </>
  );
}

function SourcesView({ data, setNotice }: { data: Dashboard; setNotice: (message: string) => void }) {
  const queryClient = useQueryClient();
  const sources = useQuery({ queryKey: ["sources"], queryFn: () => api.getSources({}) });
  const sec = useQuery({ queryKey: ["sec-state"], queryFn: () => api.getState({}) });
  const invalidate = () => queryClient.invalidateQueries();

  const refreshProvider = useMutation({
    mutationFn: (provider: "bls" | "fred" | "treasury" | "fedreg" | "fedrss" | "quotes" | "congress" | "bea" | "calendar" | "finnhub" | "nasdaq") =>
      api.refreshProvider({ provider, force: true }),
    onSuccess: (result) =>
      setNotice(
        result.result.ok
          ? (result.result.message ??
            `${result.result.provider} 수집을 완료했습니다 (${result.result.itemCount ?? 0}건 저장).`)
          : `${result.result.provider} 수집이 실패했습니다: ${result.result.error ?? "알 수 없는 오류"} 기존 데이터는 유지됩니다.`,
      ),
    onSettled: invalidate,
  });
  const drill = useMutation({
    mutationFn: (provider: "bls" | "fred" | "treasury" | "fedreg" | "fedrss" | "quotes" | "bea" | "congress" | "calendar") =>
      api.simulateFailure({ provider }),
    onSuccess: (result) =>
      setNotice(
        `장애 시험 완료: ${result.result.provider}에 모의 HTTP 500을 발생시켰고, 기존 저장 데이터는 그대로 유지됐습니다. 아래 상태와 호출 기록에서 실패 표시를 확인하세요.`,
      ),
    onSettled: invalidate,
  });

  const [drillProvider, setDrillProvider] = useState<"bls" | "fred" | "treasury" | "fedreg" | "fedrss" | "quotes" | "bea" | "congress" | "calendar">("bls");
  const providers = sources.data?.providers ?? data.providers;
  const countScope: Record<string, string> = {
    bls: "마지막 성공 실행의 저장 관측값",
    fred: "마지막 성공 실행의 저장 관측값",
    bea: "마지막 성공 실행의 저장 관측값",
    treasury: "마지막 성공 실행의 저장 관측값",
    fedreg: "마지막 성공 실행의 저장 문서",
    fedrss: "마지막 성공 실행의 저장 발표",
    quotes: "마지막 성공 실행의 종목 이력",
    finnhub: "마지막 성공 실행의 시세·실적 항목",
    congress: "마지막 성공 실행의 법안·청문회 항목",
    calendar: "마지막 성공 실행의 저장 일정",
    nasdaq: "마지막 성공 실행의 일봉 행",
  };
  return (
    <>
      <OperationsPanel setNotice={setNotice} />
      <CoveragePanel setNotice={setNotice} />
      <VintagePanel setNotice={setNotice} />
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">건수는 제공처별 단위가 달라 서로 합산하지 않음</span>}
      >
        제공처별 연결 상태
      </SectionTitle>
      <div className="border border-[var(--border)] bg-[var(--surface)]">
        <div className="hidden grid-cols-[1.35fr_0.9fr_1.1fr_1fr_auto] gap-3 border-b border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-2 text-[11px] font-black text-[var(--dim)] md:grid">
          <span>제공처</span><span>상태</span><span>마지막 성공</span><span>마지막 실행 저장 건수</span><span>작업</span>
        </div>
        <ul className="divide-y divide-[var(--border)]">
          {providers.map((p) => {
            const state = providerState(p);
            const toneColor =
              state.tone === "ok" ? "var(--ok)" : state.tone === "bad" ? "var(--bad)" : state.tone === "warn" ? "var(--warn)" : "var(--dim)";
            return (
              <li key={p.provider} className="px-3 py-2.5">
                <div className="grid items-center gap-x-3 gap-y-1.5 md:grid-cols-[1.35fr_0.9fr_1.1fr_1fr_auto]">
                  <h3 className="text-sm font-black leading-snug">{p.labelKo}</h3>
                  <span className="text-xs font-bold" style={{ color: toneColor }}>● {state.label}</span>
                  <span className="text-xs text-[var(--dim)]">
                    <span className="font-bold md:hidden">마지막 성공 </span>
                    {p.lastSuccessAt ? `${fmtKst(p.lastSuccessAt)} 한국 시간 · ${relativeTime(p.lastSuccessAt)}` : "없음"}
                  </span>
                  <span className="text-xs text-[var(--dim)]">
                    {p.itemCount !== null ? (
                      <><span className="tnum font-mono font-bold text-[var(--text)]">{p.itemCount.toLocaleString()}건</span> · {countScope[p.provider] ?? "마지막 성공 실행 기준"}</>
                    ) : (
                      "건수 없음"
                    )}
                  </span>
                  <button
                    type="button"
                    disabled={refreshProvider.isPending}
                    onClick={() =>
                      refreshProvider.mutate(
                        p.provider as "bls" | "fred" | "treasury" | "fedreg" | "fedrss" | "quotes" | "congress" | "bea" | "calendar" | "finnhub",
                      )
                    }
                    aria-label={`${p.labelKo} 새로고침`}
                    className="justify-self-start border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50 md:justify-self-end"
                  >
                    {refreshProvider.isPending && refreshProvider.variables === p.provider ? "수집 중…" : "새로고침"}
                  </button>
                </div>
                {p.lastError && (
                  <p className="mt-1.5 bg-[var(--bad-bg)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--bad)]">
                    최근 오류: {p.lastError} · 기존 저장 데이터는 유지됩니다.
                  </p>
                )}
                <details className="mt-1">
                  <summary className="text-xs font-bold text-[var(--accent)]">세부 API·인증 정보</summary>
                  <div className="space-y-1.5 py-2 text-xs leading-relaxed text-[var(--dim)]">
                    <p>{p.descriptionKo}</p>
                    <p>
                      마지막 시도 {p.lastAttemptAt ? `${fmtKst(p.lastAttemptAt)} 한국 시간` : "없음"} · HTTP 상태 {p.lastHttpStatus ?? "—"} ·{" "}
                      <a href={p.docsUrl} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline underline-offset-2">공식 문서</a>
                    </p>
                    {p.connector ? (
                      <p>
                        인증 방식: Muse Secure Vault 커넥터 <span className="font-mono font-semibold">{p.connector}</span>.
                        API 키는 이 Space의 코드·데이터베이스·로그·화면에 저장·표시되지 않고 공식 API 주소로만 전송됩니다.
                        키 교체와 연결 해제는 Muse 커넥터 설정에서 합니다.
                      </p>
                    ) : (
                      <p>인증 방식: 공개 API 또는 관리형 채널이며, 이 Space에 별도 API 키를 저장하지 않습니다.</p>
                    )}
                  </div>
                </details>
              </li>
            );
          })}
        </ul>
      </div>

      <details className="mt-4 border border-dashed border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">개발자 도구 · 장애 모의 시험</summary>
        <div className="flex flex-wrap items-end gap-2 py-3">
          <label className="text-xs font-bold text-[var(--dim)]">
            시험할 제공처
            <select
              aria-label="장애 시험 제공처"
              value={drillProvider}
              onChange={(event) => setDrillProvider(event.target.value as typeof drillProvider)}
              className="mt-1 block min-w-52 border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm text-[var(--text)]"
            >
              {providers
                .filter((provider) => provider.provider !== "finnhub")
                .map((provider) => (
                  <option key={provider.provider} value={provider.provider}>{provider.labelKo}</option>
                ))}
            </select>
          </label>
          <button
            type="button"
            disabled={drill.isPending}
            onClick={() => drill.mutate(drillProvider)}
            className="border border-dashed border-[var(--border-strong)] px-4 py-2 text-sm font-bold text-[var(--dim)] disabled:opacity-50"
          >
            {drill.isPending ? "시험 중…" : "모의 HTTP 500 발생"}
          </button>
          <p className="w-full text-xs leading-relaxed text-[var(--dim)]">
            일반 새로고침과 분리된 시험입니다. 실패 상태를 기록하지만 기존 저장 데이터는 삭제하거나 덮어쓰지 않습니다.
          </p>
        </div>
      </details>

      <details className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">라이브 인수 시험 결과</summary>
        <AcceptancePanel />
      </details>
      <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">자동 갱신 구조와 호출량 계획</summary>
        <AutoRefreshPlanPanel />
      </details>
      <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">데이터 품질 검증 · 전체 시리즈 목록</summary>
        <DataCatalogPanel />
      </details>
      <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">추가 API 조사와 보안 인증 절차</summary>
        <ApiResearchPanel />
      </details>
      <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">구현 상태 구분</summary>
        <ImplementationStatusPanel data={data} />
      </details>

      <SectionTitle>뉴스 처리 엔진</SectionTitle>
      <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-sm leading-relaxed">
        <p>
          뉴스 수집 버튼은 다섯 단계 파이프라인을 실행합니다: <strong>탐색</strong>(공식 발표·주요 언론·전문 검색의 세
          경로) → <strong>주장 단위 검증</strong>(공식 원자료 확인/독립 교차검증/단일 출처/충돌/미검증 구분) →{" "}
          <strong>사건 중복 제거</strong>(같은 사건은 기존 게시물에 변경 이력으로 통합) → <strong>한국어 편집</strong>
          (사실과 분석 분리, 시장 전망 강제 연결 금지) → <strong>품질 감사</strong>(누락·중복·편향 점검).
        </p>
        <p className="mt-2 text-[var(--dim)]">
          마지막 수집 {data.newsLastIngestAt ? `${fmtKstFull(data.newsLastIngestAt)} (한국 시간)` : "아직 없음"} · 전체 저장 사건 {data.newsTotal}건
          {data.newsLastRun
            ? ` · 마지막 실행 범위에서는 신규 ${data.newsLastRun.inserted}건, 기존 사건 갱신 ${data.newsLastRun.updated}건, 제외 ${data.newsLastRun.excluded}건, 실행 후 총 ${data.newsLastRun.totalAfter}건`
            : ""}
          {data.newsLastRunNote ? ` · 감사 메모: ${data.newsLastRunNote}` : ""}
        </p>
        <p className="mt-2 text-[var(--dim)]">
          등록된 사용자 정의 스킬 5종(2026-12-13 등록 확인):{" "}
          <span className="font-mono text-[13px]">
            financial_news_discovery · news_evidence_verification · event_deduplication ·
            financial_feed_editor · feed_quality_audit
          </span>
          . 뉴스 수집 버튼이 이 스킬 지침을 읽는 에이전트 작업을 시작하고, 결과는 중복 제거를 거쳐 이 Space에
          저장됩니다.
        </p>
        <p className="mt-2 text-[var(--dim)]">
          정기 자동 갱신은 위 운영 모니터링의 주기로 실행됩니다. 정기 실행만으로 기사를 만들지 않으며, 새 사실이 없으면
          실행 기록만 남기고 기존 게시물을 반복하지 않습니다.
        </p>
      </div>

      <SectionTitle>SEC 연락처 설정</SectionTitle>
      <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
        <p className="text-sm leading-relaxed text-[var(--dim)]">
          SEC 자동화 정책상 호출자는 연락 가능한 이메일을 User-Agent에 선언해야 합니다. 브라우저는 이 헤더를 설정할 수
          없어 Space 서버가 대신 호출합니다. 호출 한도는 SEC 최대 초당 10회이며, 이 Space는 요청 간격을 띄워 호출합니다.
        </p>
        {sec.data && <ContactEmailForm initialEmail={sec.data.contactEmail} setNotice={setNotice} />}
      </div>

      <details className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-sm font-bold">개발자 세부 정보 · 제공처 호출 기록</summary>
        <div className="py-3">
      {!sources.data || sources.data.logs.length === 0 ? (
        <p className="text-sm text-[var(--dim)]">아직 호출 기록이 없습니다.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          {sources.data.logs.map((log) => (
            <li key={log.id} className="px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs">
                <span
                  className="px-1.5 py-0.5 font-semibold"
                  style={{
                    background: log.ok ? "var(--ok-bg)" : "var(--bad-bg)",
                    color: log.ok ? "var(--ok)" : "var(--bad)",
                  }}
                >
                  {log.httpStatus ? `HTTP ${log.httpStatus}` : "응답 없음"}
                </span>
                <span className="font-semibold">{log.provider}</span>
                <span className="text-[var(--dim)]">{fmtKst(log.calledAt)} (한국 시간)</span>
                <span className="text-[var(--dim)]">{log.durationMs.toLocaleString()}ms</span>
                {log.ok && log.itemCount !== null && <span className="text-[var(--dim)]">{log.itemCount}건 저장</span>}
              </div>
              <p className="mt-1 break-all font-mono text-[11px] leading-relaxed text-[var(--dim)]">{log.endpoint}</p>
              {log.error && <p className="mt-1 text-xs leading-relaxed text-[var(--bad)]">{log.error}</p>}
            </li>
          ))}
        </ul>
      )}
        </div>
      </details>
    </>
  );
}

function ContactEmailForm({ initialEmail, setNotice }: { initialEmail: string; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState(initialEmail);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!dirty) setEmail(initialEmail);
  }, [initialEmail, dirty]);
  const save = useMutation({
    mutationFn: (value: string) => api.setContactEmail({ email: value }),
    onSuccess: () => setNotice("SEC 선언용 연락 이메일을 저장했습니다. 다음 SEC 호출부터 적용됩니다."),
    onError: () => setError("저장하지 못했습니다. 이메일 형식을 확인하세요."),
    onSettled: () => queryClient.invalidateQueries(),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim()) {
      setError("연락 이메일을 입력하세요.");
      return;
    }
    setError("");
    save.mutate(email.trim());
  };
  return (
    <form onSubmit={submit} className="mt-3">
      <label htmlFor="sec-contact-email" className="text-sm font-bold">
        SEC 선언용 연락 이메일
      </label>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        현재 값 <span className="font-mono">{initialEmail}</span>
        {initialEmail === "contact@example.com" ? " (임시값)입니다. 실제 연락처로 바꿔두세요." : "입니다."}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input
          {...FIELDS.setContactEmail.email}
          id="sec-contact-email"
          aria-label="SEC 선언용 연락 이메일"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setDirty(true);
          }}
          className="min-w-0 flex-1 border border-[var(--border)] bg-[var(--bg)] px-4 py-2 font-mono text-sm"
          autoComplete="email"
        />
        <button
          type="submit"
          disabled={save.isPending}
          className="bg-[var(--text)] px-5 py-2 text-sm font-bold text-[var(--bg)] disabled:opacity-50"
        >
          {save.isPending ? "저장 중…" : "연락 이메일 저장"}
        </button>
      </div>
      {error && <p className="mt-1 text-xs text-[var(--bad)]">{error}</p>}
    </form>
  );
}

function NewsDetailOverlay({
  id,
  onClose,
  onOpenNews,
  onToggleBookmark,
}: {
  id: number;
  onClose: () => void;
  onOpenNews: (item: NewsItem) => void;
  onToggleBookmark: (item: NewsItem) => void;
}) {
  const detail = useQuery({
    queryKey: ["news-detail", id],
    queryFn: () => api.getNewsDetail({ id }),
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const event = detail.data?.event;
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/50 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="뉴스 상세">
      <div className="max-h-[94dvh] w-full max-w-3xl overflow-y-auto overscroll-contain bg-[var(--bg)] px-4 pb-safe sm:max-h-[92dvh] sm:px-6">
        <div className="sticky top-0 z-10 -mx-4 flex items-center gap-2 border-b border-[var(--border)] bg-[var(--bg)]/97 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
          <button
            type="button"
            onClick={onClose}
            aria-label="뉴스 상세 닫기"
            className="border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm font-bold"
          >
            ← 닫기
          </button>
          {event && (
            <button
              type="button"
              onClick={() => onToggleBookmark(event)}
              aria-pressed={event.bookmarked}
              className="ml-auto border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-sm font-bold"
              style={event.bookmarked ? { background: "var(--accent)", color: "var(--on-accent)", borderColor: "var(--accent)" } : undefined}
            >
              {event.bookmarked ? "저장됨" : "저장"}
            </button>
          )}
        </div>

        {detail.isPending && <p className="py-10 text-sm text-[var(--dim)]">뉴스 상세를 불러오는 중입니다…</p>}
        {detail.error && <p className="py-10 text-sm text-[var(--bad)]">뉴스 상세를 불러오지 못했습니다.</p>}
        {detail.data && event && (
          <article className="pb-8">
            <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--dim)]">
              <span className="font-bold text-[var(--accent)]">{CATEGORY_LABELS[event.category] ?? event.category}</span>
              <VerificationBadge level={event.verificationLevel} />
              <ImportanceDots value={event.importance} />
            </div>
            <h2 className="headline mt-3 text-[24px] font-black leading-[1.3] sm:text-[30px]">{event.titleKo}</h2>
            <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
              사건 발생 <span className="nowrap">{event.eventTime ? fmtEventTime(event.eventTime) : "시각 미확인"}</span> · 최초 게시{" "}
              <span className="nowrap">{fmtKst(event.firstSeenAt)}</span> · 최근 갱신 <span className="nowrap">{fmtKst(event.updatedAt)}</span> (한국 시간)
            </p>

            <DetailSection title="무슨 일이 일어났는가" body={event.summaryKo} />
            {event.whatChanged && <DetailSection title="기존 상황에서 달라진 점" body={event.whatChanged} />}
            {event.whyItMatters && <DetailSection title="왜 중요한가 (분석)" body={event.whyItMatters} />}
            {event.marketReaction && <DetailSection title="확인된 시장 반응" body={event.marketReaction} />}
            {event.watchNext && <DetailSection title="향후 확인할 사항" body={event.watchNext} />}

            <h3 className="mt-6 text-sm font-black">공식 데이터 대조</h3>
            <div className="mt-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm leading-relaxed">
              {event.dataCheck ? (
                <p>{event.dataCheck}</p>
              ) : (
                <p className="text-[var(--dim)]">
                  이 게시물에는 수집 시점의 명시적 데이터 대조 기록이 없습니다. 아래 관련 지표의 최신 공식값과
                  주장 단위 검증을 함께 확인하세요. 다음 수집부터는 기사 수치와 Space 저장 공식 지표의 대조 결과가
                  여기에 기록되며, 불일치는 충돌로 표시됩니다.
                </p>
              )}
              {event.verificationLevel === "CONFLICT" && (
                <p className="mt-2 font-bold text-[var(--bad)]">
                  출처 간 충돌이 있는 사건입니다. 아래 주장별 검증 수준과 원문을 확인하세요.
                </p>
              )}
            </div>

            {detail.data.vintageChecks.length > 0 && (
              <>
                <h3 className="mt-6 text-sm font-black">당시 알려진 값 vs 최신 수정값 (ALFRED 빈티지)</h3>
                <ul className="mt-2 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                  {detail.data.vintageChecks.map((check) => (
                    <li key={check.seriesId} className="px-4 py-3 text-sm leading-relaxed">
                      <span className="font-bold">{check.titleKo}</span>{" "}
                      <span className="font-mono text-xs text-[var(--dim)]">기준 {check.periodDate}</span>
                      <span className="mt-1 block text-[13px]">
                        기사 시점 값:{" "}
                        <strong className="font-mono">
                          {check.valueAtEvent !== null ? fmtNumber(check.valueAtEvent, 3) : "미확보"}
                        </strong>{" "}
                        · 최신 수정값:{" "}
                        <strong className="font-mono">
                          {check.latestValue !== null ? fmtNumber(check.latestValue, 3) : "—"}
                        </strong>{" "}
                        ({check.unit})
                      </span>
                      <span className="block text-xs text-[var(--dim)]">{check.valueAtEventNote}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}

            {detail.data.relatedIndicators.length > 0 && (
              <>
                <h3 className="mt-6 text-sm font-black">관련 지표 (FRED·BEA·BLS 원자료)</h3>
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {detail.data.relatedIndicators.map((ind) => (
                    <IndicatorCard key={ind.id} ind={ind} />
                  ))}
                </div>
                {detail.data.relatedIndicators[0] && (
                  <div className="mt-3">
                    <IndicatorChartPanel
                      indicatorId={detail.data.relatedIndicators[0].id}
                      compareOptions={detail.data.relatedIndicators}
                    />
                  </div>
                )}
              </>
            )}

            {detail.data.relatedFilings.length > 0 && (
              <>
                <h3 className="mt-6 text-sm font-black">관련 SEC 공시</h3>
                <ul className="mt-2 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                  {detail.data.relatedFilings.map((filing) => (
                    <li key={filing.accessionNumber} className="px-4 py-2.5">
                      <div className="flex flex-wrap gap-x-2 text-xs text-[var(--dim)]">
                        <span className="bg-[var(--surface-alt)] px-1.5 py-0.5 font-bold text-[var(--text)]">
                          {filing.form}
                        </span>
                        <span className="font-mono font-semibold">{filing.ticker}</span>
                        <span className="font-mono">{filing.filingDate}</span>
                        <span className="font-mono">{filing.accessionNumber}</span>
                      </div>
                      {filing.documentUrl ? (
                        <a href={filing.documentUrl} target="_blank" rel="noreferrer" className="mt-1 block text-sm font-bold text-[var(--accent)] underline underline-offset-2">
                          {filing.primaryDocDescription ?? `${filing.ticker} ${filing.form} 공시 원문`}
                        </a>
                      ) : (
                        <p className="mt-1 text-sm font-bold">{filing.primaryDocDescription ?? `${filing.ticker} ${filing.form} 공시`}</p>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}

            {detail.data.claims.length > 0 && (
              <>
                <h3 className="mt-6 text-sm font-black">주장 단위 검증</h3>
                <ul className="mt-2 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
                  {detail.data.claims.map((claim, i) => (
                    <li key={i} className="px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <VerificationBadge level={claim.verificationLevel} />
                        <span className="text-[11px] text-[var(--dim)]">
                          {VERIFICATION_LABELS[claim.verificationLevel]?.description ?? ""}
                        </span>
                      </div>
                      <p className="mt-1 text-sm leading-relaxed">{claim.claim}</p>
                      {claim.sourceName && (
                        <p className="mt-0.5 text-xs text-[var(--dim)]">
                          근거:{" "}
                          {claim.sourceUrl ? (
                            <a href={claim.sourceUrl} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline underline-offset-2">
                              {claim.sourceName}
                            </a>
                          ) : (
                            claim.sourceName
                          )}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}

            <h3 className="mt-6 text-sm font-black">원문 출처</h3>
            <ul className="mt-2 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
              {detail.data.sources.map((source, i) => (
                <li key={i} className="px-4 py-2.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--dim)]">
                    <span className="font-bold text-[var(--text)]">{source.sourceName}</span>
                    <span>{source.sourceType === "official" ? "공식 자료" : source.sourceType === "specialist" ? "전문 자료" : "언론 보도"}</span>
                    <VerificationBadge level={source.verificationLevel} />
                    {source.publishedAt && <span>발행 {fmtDateOnly(source.publishedAt)}</span>}
                  </div>
                  <a href={source.url} target="_blank" rel="noreferrer" className="mt-1 block break-all text-sm font-semibold leading-snug text-[var(--accent)] underline underline-offset-2">
                    {source.title ?? source.url}
                  </a>
                </li>
              ))}
            </ul>

            <h3 className="mt-6 text-sm font-black">사건 변경 이력</h3>
            <ul className="mt-2 space-y-1.5">
              {detail.data.updates.map((update, i) => (
                <li key={i} className="rounded-[var(--radius)] bg-[var(--surface-alt)] px-3.5 py-2 text-sm leading-relaxed">
                  <span className="font-mono text-xs text-[var(--dim)]">{fmtKst(update.changedAt)} (한국 시간)</span>
                  <br />
                  {update.note}
                </li>
              ))}
            </ul>

            {detail.data.relatedEvents.length > 0 && (
              <>
                <h3 className="mt-6 text-sm font-black">관련 사건</h3>
                <div className="mt-2 grid gap-3">
                  {detail.data.relatedEvents.map((item) => (
                    <NewsCard key={item.id} item={item} onOpen={onOpenNews} onToggleBookmark={onToggleBookmark} />
                  ))}
                </div>
              </>
            )}
          </article>
        )}
      </div>
    </div>
  );
}

function DetailSection({ title, body }: { title: string; body: string }) {
  return (
    <section className="mt-5">
      <h3 className="border-t border-[var(--border-strong)] pt-2 text-[13px] font-bold tracking-wide">{title}</h3>
      {body.split(/\n{2,}/).map((paragraph, i) => (
        <p key={i} className="mt-2 text-[15px] leading-[1.85]">
          {paragraph}
        </p>
      ))}
    </section>
  );
}
