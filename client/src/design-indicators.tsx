// Indicators + regimes screens (P2-1 split from design.tsx).
// Long-run series exploration and historical-regime comparison;
// stored values with observation dates and limits only.

import { useMemo, useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { fmtNumber, fmtSigned, indicatorHeadline, type Dashboard } from "./lib";
import { Chip, EmptyState, MultiSeriesChart, fmtAxisValue, niceScale } from "./components";
import { RangeChips, SERIES_COLORS, ScreenHead, byId } from "./design-shared";
import { MarketImpact, has, indicatorImpact, percentilePhrase } from "./impact";
import { HistoricalEventsPanel } from "./history";
import { useRecessionBands } from "./recession";

// ---------------------------------------------------------------- Indicators

const PROVIDER_LABEL: Record<string, string> = {
  fred: "FRED",
  bea: "BEA",
  bls: "BLS",
  treasury: "재무부",
};
const FREQ_LABEL: Record<string, string> = {
  daily: "일별",
  weekly: "주간",
  monthly: "월간",
  quarterly: "분기",
  annual: "연간",
};
const FREQ_RANK: Record<string, number> = { daily: 0, weekly: 1, monthly: 2, quarterly: 3, annual: 4 };

/* Calendar subtraction with month-end clamping: Mar 31 minus one month
   is Feb 28/29, never Mar 3. All arithmetic is UTC on YYYY-MM-DD
   observation dates, so the viewer's timezone cannot shift a period. */
function subtractMonths(date: string, months: number): string {
  const [year = 1970, month = 1, day = 1] = date.split("-").map(Number);
  const total = year * 12 + (month - 1) - months;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

function subtractDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/* Observation-period bucket at a given frequency. Weekly buckets start
   Monday; monthly/quarterly/annual buckets are the calendar period
   itself, so an x label names the period the value belongs to. */
function bucketKey(date: string, frequency: string): string {
  if (frequency === "monthly") return date.slice(0, 7);
  if (frequency === "quarterly") {
    const month = Number(date.slice(5, 7));
    return `${date.slice(0, 4)}Q${Math.floor((month - 1) / 3) + 1}`;
  }
  if (frequency === "annual") return date.slice(0, 4);
  if (frequency === "weekly") {
    const d = new Date(`${date}T00:00:00Z`);
    const day = (d.getUTCDay() + 6) % 7; // Monday = 0
    d.setUTCDate(d.getUTCDate() - day);
    return d.toISOString().slice(0, 10);
  }
  return date;
}

const RANGE_MONTHS: Record<string, number | null> = {
  "1개월": 1,
  "3개월": 3,
  "6개월": 6,
  "1년": 12,
  "3년": 36,
  "5년": 60,
  "10년": 120,
  "전체": null,
};

export function IndicatorsScreen({
  data,
  initialId,
  extras,
  onPrimaryChange,
}: {
  data: Dashboard;
  initialId: string | null;
  extras: (indicatorId: string | null) => ReactNode;
  onPrimaryChange?: (indicatorId: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("all");
  const [category, setCategory] = useState("all");
  const [range, setRange] = useState("10년");
  const [mode, setMode] = useState<"level" | "index" | "yoy">("level");
  const [showBands, setShowBands] = useState(true);
  const [selected, setSelected] = useState<string[]>(
    initialId ? [initialId] : ["bea:PCE_PRICE_M", "bls:CUSR0000SA0"],
  );
  // Shading USREC against itself would duplicate the line; skip then.
  const recessionBands = useRecessionBands(showBands && !selected.includes("fred:USREC"));
  const fredCount = data.indicators.filter((i) => i.provider === "fred").length;
  const categories = [...new Set(data.indicators.map((i) => i.category))].sort();
  const visible = data.indicators.filter(
    (i) =>
      (provider === "all" || i.provider === provider) &&
      (category === "all" || i.category === category) &&
      (query.trim() === "" ||
        i.titleKo.includes(query.trim()) ||
        i.seriesId.toLowerCase().includes(query.trim().toLowerCase())),
  );
  const toggle = (id: string) => {
    const next = selected.includes(id)
      ? selected.filter((x) => x !== id)
      : selected.length >= 4 ? selected : [...selected, id];
    setSelected(next);
    // P1-4: the primary (first) selected indicator is the deep-link
    // param; the full multi-selection stays screen-local.
    onPrimaryChange?.(next[0] ?? null);
  };

  const seriesQueries = useQueries({
    queries: selected.map((id) => ({
      queryKey: ["indicatorSeries", id],
      queryFn: () => api.getIndicatorSeries({ id }),
    })),
  });
  /* Points are sorted by observation date and deduplicated here rather
     than trusting transport order: latest/first/range logic below all
     read positions in this array. */
  const basePrepared = selected.map((id, idx) => {
    const result = seriesQueries[idx]?.data;
    const summary = result?.summary ?? byId(data, id);
    /* Null points are kept: the server fills missing months with null
       so the chart line breaks across a data hole instead of drawing
       a straight segment that looks like observations. Statistics and
       "latest" read only the observed (non-null) points. */
    const raw = (result?.points ?? []) as {
      date: string;
      label: string;
      value: number | null;
      releaseDate: string | null;
    }[];
    const byDate = new Map<string, (typeof raw)[number]>();
    for (const point of [...raw].sort((a, b) => a.date.localeCompare(b.date))) {
      byDate.set(point.date, point);
    }
    const allPoints = [...byDate.values()];
    const observedPoints = allPoints.filter(
      (p): p is typeof p & { value: number } => p.value !== null,
    );
    return {
      id,
      summary,
      allPoints,
      observedPoints,
      latest: observedPoints[observedPoints.length - 1] ?? null,
      loading: seriesQueries[idx]?.isPending ?? false,
    };
  });

  /* The selected range is anchored to the newest observation among the
     selected series, not to today: a monthly series whose latest
     observation is two months old would otherwise show an empty
     "1개월" window, and the window would drift daily without new data.
     Lengths are calendar months/years, not fixed day counts. */
  const anchorDate =
    basePrepared.map((p) => p.latest?.date).filter((d): d is string => Boolean(d)).sort().pop() ?? null;
  const cutoff = (() => {
    if (!anchorDate || range === "전체") return null;
    if (range === "1주") return subtractDays(anchorDate, 7);
    const months = RANGE_MONTHS[range];
    return months ? subtractMonths(anchorDate, months) : null;
  })();

  const prepared = basePrepared.map((p) => {
    const inRange = cutoff ? p.observedPoints.filter((point) => point.date >= cutoff) : p.observedPoints;
    const chartPoints = cutoff ? p.allPoints.filter((point) => point.date >= cutoff) : p.allPoints;
    const values = inRange.map((point) => point.value);
    const mean = values.length ? values.reduce((s, v) => s + v, 0) / values.length : null;
    const percentile =
      p.latest && values.length
        ? (values.filter((v) => v <= (p.latest?.value ?? 0)).length / values.length) * 100
        : null;
    return { ...p, inRange, chartPoints, firstInRange: inRange[0] ?? null, mean, percentile };
  });

  const { chartRows, alignFrequency, mixedFrequency, indexBaseNote } = useMemo(() => {
    /* Align every series to the coarsest selected frequency, taking
       each period's last observation. Unioning raw dates instead would
       leave a monthly series null on every daily row (its line would
       vanish) and stretch the axis by row count, not elapsed time. */
    const frequencies = prepared
      .filter((p) => p.inRange.length > 0)
      .map((p) => p.summary?.frequency ?? "monthly");
    const alignFrequency =
      frequencies.sort((a, b) => (FREQ_RANK[b] ?? 2) - (FREQ_RANK[a] ?? 2))[0] ?? "monthly";
    const mixedFrequency = new Set(frequencies).size > 1;

    /* Index mode rebases every series to a COMMON start: the latest
       first-observation date among the selected series. Rebasing each
       series to its own first observation (the old behaviour) silently
       compared growth over different spans whenever histories started
       on different dates. Points before the common start are not
       plotted in index mode; each series' actual base observation
       date is disclosed when it differs from the common start. */
    const commonBaseDate =
      mode === "index"
        ? prepared
            .map((p) => p.inRange[0]?.date)
            .filter((d): d is string => Boolean(d))
            .sort()
            .pop() ?? null
        : null;
    const baseDates: { label: string; date: string }[] = [];
    const bucketMaps = prepared.map((p) => {
      const map = new Map<string, number | null>();
      const basePoint = commonBaseDate
        ? p.inRange.find((point) => point.date >= commonBaseDate)
        : p.inRange[0];
      if (mode === "index" && basePoint) {
        baseDates.push({ label: p.summary?.seriesId ?? p.id, date: basePoint.date });
      }
      const indexBase = basePoint?.value;
      const points =
        mode === "index" && commonBaseDate
          ? p.chartPoints.filter((point) => point.date >= commonBaseDate)
          : p.chartPoints;
      for (const point of points) {
        let value: number | null;
        if (point.value === null) {
          value = null;
        } else if (mode === "index") {
          value = indexBase ? (point.value / indexBase) * 100 : null;
        } else if (mode === "yoy") {
          const baseKey = subtractMonths(point.date, 12);
          let base: (typeof p.observedPoints)[number] | undefined;
          for (const candidate of p.observedPoints) {
            if (candidate.date <= baseKey) base = candidate;
            else break;
          }
          /* The base must actually be about a year earlier. With a long
             gap the nearest earlier observation can be years stale, and
             calling that "전년 대비" would misstate the comparison. */
          const baseAgeDays = base
            ? (new Date(`${baseKey}T00:00:00Z`).getTime() - new Date(`${base.date}T00:00:00Z`).getTime()) / 86_400_000
            : Infinity;
          value =
            base && base.value !== 0 && base.date < point.date && baseAgeDays <= 45
              ? ((point.value - base.value) / Math.abs(base.value)) * 100
              : null;
        } else {
          value = point.value;
        }
        map.set(bucketKey(point.date, alignFrequency), value);
      }
      return map;
    });

    const keys = [...new Set(bucketMaps.flatMap((map) => [...map.keys()]))].sort();
    // Downsample for transport to the chart only; stats use full points.
    const step = Math.max(1, Math.ceil(keys.length / 700));
    const sampled = keys.filter((_, i) => i % step === 0);
    const lastKey = keys[keys.length - 1];
    if (lastKey && sampled[sampled.length - 1] !== lastKey) sampled.push(lastKey);
    const chartRows = sampled.map((key) => {
      const row: Record<string, string | number | null> = { x: key, period: key };
      prepared.forEach((p, i) => {
        row[p.id] = bucketMaps[i]?.get(key) ?? null;
      });
      return row;
    });
    const indexBaseNote =
      mode === "index" && commonBaseDate
        ? `지수화 기준: 공통 시작일 ${commonBaseDate} 이후 각 지표의 첫 관측을 100으로 맞췄고, 그 이전 구간은 그리지 않습니다.` +
          (baseDates.some((b) => b.date !== commonBaseDate)
            ? ` 지표별 기준 관측일: ${baseDates.map((b) => `${b.label} ${b.date}`).join(" · ")}.`
            : "")
        : "";
    return { chartRows, alignFrequency, mixedFrequency, indexBaseNote };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seriesQueries.map((q) => q.dataUpdatedAt).join(","), range, mode, selected.join(",")]);

  const units = [...new Set(prepared.map((p) => p.summary?.unit).filter(Boolean))];

  return (
    <div>
      <ScreenHead
        eyebrow="EXPLORE · 장기 경제지표 탐색"
        title="경제 데이터 탐색기"
        sub={`FRED ${fredCount}개 시리즈와 BEA·BLS·재무부 장기 데이터를 검색해 최대 4개까지 비교합니다. 지표와 기간을 바꾸면 차트와 통계가 실제 저장 관측으로 다시 계산됩니다.`}
      />
      <div className="mt-4 grid items-start gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="min-w-0">
          <input
            aria-label="지표 검색"
            placeholder="지표 이름·시리즈 ID 검색 (예: DGS10, 실업률)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm"
          />
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="제공처 필터">
            <Chip label={`전체 ${data.indicators.length}`} active={provider === "all"} onClick={() => setProvider("all")} />
            {Object.entries(PROVIDER_LABEL).map(([id, label]) => (
              <Chip
                key={id}
                label={`${label} ${data.indicators.filter((i) => i.provider === id).length}`}
                active={provider === id}
                onClick={() => setProvider(id)}
              />
            ))}
          </div>
          <label className="mt-2 flex items-center gap-2 text-[13px] font-bold">
            분야
            <select
              aria-label="지표 분야"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              className="min-w-0 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
            >
              <option value="all">전체 분야</option>
              {categories.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </label>
          <p className="mt-2 text-[12px] text-[var(--dim)]">
            조건 {visible.length}개 · 선택 {selected.length}/4 (누르면 비교에 추가·제거)
          </p>
          <ul className="mt-1 max-h-[560px] overflow-y-auto border border-[var(--border)]" aria-label="지표 목록">
            {visible.map((ind) => {
              const active = selected.includes(ind.id);
              const headline = indicatorHeadline(ind);
              return (
                <li key={ind.id} className="border-b border-[var(--border)] last:border-b-0">
                  <button
                    type="button"
                    onClick={() => toggle(ind.id)}
                    aria-pressed={active}
                    aria-label={`${ind.titleKo} ${active ? "비교에서 제거" : "비교에 추가"}`}
                    className={`block w-full px-3 py-2 text-left ${active ? "bg-[var(--surface-alt)] shadow-[inset_3px_0_0_var(--bronze)]" : "bg-[var(--surface)]"}`}
                  >
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 text-[13px] font-bold leading-snug">{ind.titleKo}</span>
                      <span className="tnum shrink-0 font-mono text-[12px] font-semibold">{headline.main}</span>
                    </span>
                    <span className="mt-0.5 block text-[11px] text-[var(--dim)]">
                      {PROVIDER_LABEL[ind.provider] ?? ind.provider} · <span className="font-mono">{ind.seriesId}</span> ·{" "}
                      {FREQ_LABEL[ind.frequency] ?? ind.frequency} · {ind.seasonal} · 관측 {ind.latestPeriod ?? "없음"}
                      {active ? " · 선택됨" : ""}
                    </span>
                  </button>
                </li>
              );
            })}
            {visible.length === 0 && <li className="px-3 py-4 text-sm text-[var(--dim)]">조건에 맞는 지표가 없습니다.</li>}
          </ul>
        </div>

        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <RangeChips value={range} onChange={setRange} label="지표 분석 기간" />
            <div className="flex gap-1.5" role="group" aria-label="차트 변환 방식">
              <Chip label="수준" active={mode === "level"} onClick={() => setMode("level")} />
              <Chip label="지수화 (시작=100)" active={mode === "index"} onClick={() => setMode("index")} />
              <Chip label="전년 대비 %" active={mode === "yoy"} onClick={() => setMode("yoy")} />
            </div>
            <Chip
              label="경기침체 음영"
              active={showBands}
              onClick={() => setShowBands((v) => !v)}
            />
          </div>
          {anchorDate && (
            <p className="mt-2 text-[12px] text-[var(--dim)]">
              기간 기준: 선택 지표의 최신 관측일 <span className="nowrap font-mono">{anchorDate}</span>
              {cutoff ? (
                <>
                  {" "}· 표시 구간 <span className="nowrap font-mono">{cutoff} ~ {anchorDate}</span> (관측일 기준, 발표일 아님)
                </>
              ) : (
                <> · 저장된 전체 관측 구간</>
              )}
            </p>
          )}
          {mode === "level" && units.length > 1 && (
            <p className="mt-2 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-[12px] leading-relaxed" role="status">
              선택 지표의 단위가 서로 다릅니다 ({units.join(" · ")}). 수준 차트에서 크기를 직접 비교하지 마세요.
              지수화나 전년 대비로 바꾸면 같은 척도로 비교할 수 있습니다.
            </p>
          )}
          {selected.length === 0 ? (
            <div className="mt-3">
              <EmptyState>왼쪽 목록에서 지표를 선택하세요. FRED 86개 시리즈를 포함해 전체 카탈로그를 탐색할 수 있습니다.</EmptyState>
            </div>
          ) : (
            <>
              <div className="mt-3">
                <MultiSeriesChart
                  title={prepared.map((p) => p.summary?.titleKo ?? p.id).join(" · ")}
                  unitLabel={mode === "index" ? "지수 (공통 시작=100)" : mode === "yoy" ? "전년 대비 %" : units.join(" · ")}
                  rows={chartRows}
                  height={300}
                  bands={recessionBands}
                  referenceLines={
                    mode === "index" ? [{ value: 100, label: "기준 100" }] : undefined
                  }
                  series={prepared.map((p, i) => ({
                    key: p.id,
                    label: `${p.summary?.titleKo ?? p.id} (${p.summary?.seriesId ?? ""})`,
                    color: SERIES_COLORS[i] ?? "var(--accent)",
                    axis: "left" as const,
                    signed: mode !== "level",
                  }))}
                  note={
                    (mode === "yoy"
                      ? "각 관측을 12개월 전 관측과 비교한 변화율입니다(기준 관측이 없거나 오래된 구간은 비웁니다). 금리·스프레드는 % 변화보다 %p 변화가 적절하므로 수준 보기를 함께 확인하세요."
                      : "점은 실제 관측값이며 결측 구간에서는 선이 끊깁니다. 보간값은 만들지 않습니다.") +
                    (mixedFrequency
                      ? ` 관측 빈도가 달라 ${FREQ_LABEL[alignFrequency] ?? alignFrequency} 기간으로 맞추고 각 기간의 마지막 관측값을 표시합니다.`
                      : "") +
                    (indexBaseNote ? ` ${indexBaseNote}` : "")
                  }
                />
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full border-collapse text-sm sm:min-w-[980px]">
                  <thead>
                    <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                      <th className="px-2 py-1.5">지표</th>
                      <th className="px-2 py-1.5 text-right">최신값</th>
                      <th className="px-2 py-1.5">관측 기간</th>
                      <th className="hidden px-2 py-1.5 md:table-cell">발표일</th>
                      <th className="px-2 py-1.5 text-right">{range} 변화</th>
                      <th className="px-2 py-1.5 text-right">{range} 평균</th>
                      <th className="px-2 py-1.5 text-right">백분위</th>
                      <th className="px-2 py-1.5 text-left">시장 영향 해석</th>
                      <th className="hidden px-2 py-1.5 text-right md:table-cell">표본</th>
                    </tr>
                  </thead>
                  <tbody>
                    {prepared.map((p) => {
                      const change =
                        p.latest && p.firstInRange && p.latest.date > p.firstInRange.date
                          ? p.latest.value - p.firstInRange.value
                          : null;
                      const changePct =
                        change !== null && p.firstInRange && p.firstInRange.value !== 0
                          ? (change / Math.abs(p.firstInRange.value)) * 100
                          : null;
                      return (
                        <tr key={p.id} className="border-b border-[var(--border)] align-top">
                          <td className="px-2 py-2">
                            <span className="font-bold leading-snug">{p.summary?.titleKo ?? p.id}</span>
                            <span className="block text-[11px] text-[var(--dim)]">
                              {PROVIDER_LABEL[p.summary?.provider ?? ""] ?? p.summary?.provider} ·{" "}
                              <span className="font-mono">{p.summary?.seriesId}</span> · {p.summary?.unit} ·{" "}
                              {FREQ_LABEL[p.summary?.frequency ?? ""] ?? p.summary?.frequency} · {p.summary?.seasonal}
                            </span>
                            {p.summary?.sourceUrl && (
                              <a href={p.summary.sourceUrl} target="_blank" rel="noreferrer" className="text-[11px] font-bold text-[var(--accent)] underline underline-offset-2">
                                원자료
                              </a>
                            )}
                          </td>
                          <td className="tnum px-2 py-2 text-right font-mono font-semibold">
                            {p.loading ? "…" : p.latest ? fmtNumber(p.latest.value, Math.abs(p.latest.value) >= 1000 ? 0 : 2) : "없음"}
                          </td>
                          <td className="nowrap px-2 py-2 font-mono text-[12px]">{p.latest?.label ?? "—"}</td>
                          <td className="nowrap hidden px-2 py-2 font-mono text-[12px] md:table-cell">
                            {p.latest?.releaseDate ?? "미기록"}
                          </td>
                          <td className="tnum px-2 py-2 text-right font-mono">
                            {change !== null ? (
                              <>
                                {fmtSigned(change, 2)}
                                <span className="block text-[11px] text-[var(--dim)]">
                                  {changePct !== null ? fmtSigned(changePct, 1, "%") : ""}
                                </span>
                              </>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="tnum px-2 py-2 text-right font-mono">
                            {p.mean !== null ? fmtNumber(p.mean, Math.abs(p.mean) >= 1000 ? 0 : 2) : "—"}
                          </td>
                          <td className="tnum px-2 py-2 text-right font-mono">
                            {p.percentile !== null ? `${fmtNumber(p.percentile, 0)}%` : "—"}
                          </td>
                          <td className="min-w-72 px-2 py-2 text-[12px] leading-relaxed text-[var(--dim)]">
                            {indicatorImpact({
                              titleKo: p.summary?.titleKo ?? p.id,
                              latest: p.latest?.value ?? null,
                              mean: p.mean,
                              percentile: p.percentile,
                              change,
                              rangeLabel: range,
                            })}
                          </td>
                          <td className="tnum hidden px-2 py-2 text-right font-mono text-[12px] text-[var(--dim)] md:table-cell">
                            {fmtNumber(p.inRange.length, 0)}개
                            <span className="block">{p.inRange[0]?.date ?? ""}~</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                <summary className="text-[13px] font-bold">정의 · 방법론 · 한계</summary>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-[var(--dim)]">
                  <li>관측 기간은 지표가 측정하는 시점, 발표일은 그 값이 공개된 날짜입니다. 발표일이 미기록인 시리즈는 수집 시각으로 대체하지 않습니다.</li>
                  <li>백분위는 선택 기간 관측 중 현재값 이하인 비율입니다. 평균·백분위는 결측을 보간하지 않고 저장 관측만으로 계산합니다.</li>
                  <li>가격지수 수준과 물가 상승률은 다른 지표입니다. 상승률은 전년 대비 보기에서 지수로부터 계산합니다.</li>
                  <li>ICE BofA 스프레드는 FRED 공개 범위가 약 3년, SP500·DJIA 지수 수준은 2016년 이후만 제공됩니다. 짧은 표본의 백분위는 그 범위 기준입니다.</li>
                  <li>수정치는 최신값 기준입니다. 당시 공개값은 출처·설정의 빈티지 이력에서 확인합니다.</li>
                </ul>
              </details>
              <button
                type="button"
                className="mt-3 border border-[var(--border-strong)] px-3 py-2 text-sm font-bold"
                onClick={() => {
                  const byDate = prepared.map((p) => new Map(p.inRange.map((point) => [point.date, point.value])));
                  const dates = [...new Set(prepared.flatMap((p) => p.inRange.map((point) => point.date)))].sort();
                  const header = ["date", ...prepared.map((p) => p.id)].join(",");
                  const rows = dates.map((date) =>
                    [date, ...byDate.map((values) => values.get(date) ?? "")].join(","),
                  );
                  const blob = new Blob([[header, ...rows].join("\n")], { type: "text/csv;charset=utf-8" });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = `indicators-${range}.csv`;
                  link.click();
                  URL.revokeObjectURL(url);
                }}
              >
                선택 지표 CSV 다운로드 ({range})
              </button>
            </>
          )}
        </div>
      </div>
      {extras(selected[0] ?? null)}
    </div>
  );
}

// ---------------------------------------------------------------- Regimes

export function RegimesScreen({ extras }: { extras: () => ReactNode }) {
  const query = useQuery({ queryKey: ["regimes"], queryFn: () => api.getRegimeComparison({}) });
  const [metricKey, setMetricKey] = useState("dgs10");
  const data = query.data;
  const metric = data?.metrics.find((m) => m.key === metricKey) ?? data?.metrics[0];
  const currentValue = metric ? data?.current.values[metric.key] : null;
  const rows = data && metric
    ? [
        ...data.regimes.map((r) => ({
          id: r.id,
          label: r.labelKo,
          period: `${r.from} ~ ${r.to}`,
          rationale: r.rationaleKo,
          value: r.values[metric.key] ?? null,
          n: r.sampleCounts[metric.key] ?? 0,
          current: false,
        })),
        {
          id: "current",
          label: "현재 (최신 관측)",
          period: data.current.asOf[metric.key] ?? "—",
          rationale: `전체 표본 ${data.current.sampleFrom[metric.key] ?? "—"} ~ ${data.current.sampleTo[metric.key] ?? "—"} 중 백분위 ${
            data.current.percentiles[metric.key] != null
              ? `${fmtNumber(data.current.percentiles[metric.key], 0)}%`
              : "계산 불가"
          }`,
          value: currentValue ?? null,
          n: data.current.sampleCounts[metric.key] ?? 0,
          current: true,
        },
      ]
    : [];
  const regimeValues = rows.map((r) => r.value).filter((v): v is number => v !== null);
  const regimeScale = niceScale(
    Math.min(0, ...regimeValues),
    Math.max(0, ...regimeValues),
    5,
    true,
  );
  const regimeSpan = regimeScale.domain[1] - regimeScale.domain[0] || 1;
  const regimePct = (value: number) => ((value - regimeScale.domain[0]) / regimeSpan) * 100;

  return (
    <div>
      <ScreenHead
        eyebrow="EXPLORE · 역사적 국면 비교"
        title="과거 국면과 현재의 정량 비교"
        sub="국면 값은 해당 기간 저장 관측의 단순평균이며 표본 수와 관측 기간을 함께 표시합니다. 현재값의 백분위는 전체 저장 표본 기준입니다. 유사성만으로 미래를 단정하지 않습니다."
      />
      {query.isPending ? (
        <p className="py-10 text-sm text-[var(--dim)]">국면별 평균을 계산 중입니다…</p>
      ) : !data || !metric ? (
        <div className="mt-4"><EmptyState>국면 비교 데이터를 불러오지 못했습니다.</EmptyState></div>
      ) : (
        <>
          <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label="국면 비교 지표">
            {data.metrics.map((m) => (
              <Chip key={m.key} label={m.labelKo.replace(/\s*\(.*\)\s*$/, "")} active={metric.key === m.key} onClick={() => setMetricKey(m.key)} />
            ))}
          </div>
          <h3 className="headline mt-4 text-[20px] font-black">
            {metric.labelKo} <span className="text-[13px] font-bold text-[var(--dim)]">단위 {metric.unit} · {metric.note}</span>
          </h3>
          <p className="mt-1.5 flex flex-wrap gap-x-3 text-[11px] text-[var(--dim)]">
            <span className="inline-flex items-center gap-1">
              <span aria-hidden className="inline-block h-2.5 w-2.5" style={{ background: "var(--text)" }} />
              현재 (최신 관측)
            </span>
            <span className="inline-flex items-center gap-1">
              <span aria-hidden className="inline-block h-2.5 w-2.5" style={{ background: "var(--series-1)" }} />
              과거 국면 평균
            </span>
            <span>막대는 0을 기준으로 그린 값의 크기입니다</span>
          </p>
          <div className="mt-2 grid gap-x-4 sm:grid-cols-[220px_minmax(0,1fr)_130px]" aria-hidden>
            <span className="max-sm:hidden" />
            <span className="tnum relative block h-4 font-mono text-[10px] text-[var(--dim)]">
              {regimeScale.ticks.map((tick) => (
                <span
                  key={tick}
                  className="absolute top-0 -translate-x-1/2 first:translate-x-0 last:-translate-x-full"
                  style={{ left: `${regimePct(tick)}%` }}
                >
                  {fmtAxisValue(tick, regimeScale)}
                </span>
              ))}
            </span>
            <span className="max-sm:hidden" />
          </div>
          <div>
            {rows.map((row) => (
              <div
                key={row.id}
                className={`grid gap-x-4 gap-y-1 border-b border-[var(--border)] py-3 sm:grid-cols-[220px_minmax(0,1fr)_130px] ${row.current ? "bg-[var(--surface-alt)] shadow-[inset_3px_0_0_var(--bronze)]" : ""}`}
              >
                <div>
                  <p className="font-bold leading-snug">{row.label}</p>
                  <p className="nowrap font-mono text-[11px] text-[var(--dim)]">{row.period}</p>
                  <p className="mt-0.5 text-[11px] leading-snug text-[var(--dim)]">{row.rationale}</p>
                </div>
                <div className="flex items-center" aria-hidden>
                  {row.value !== null ? (
                    <div className="relative h-5 w-full bg-[var(--surface-alt)]/60">
                      {regimeScale.ticks.map((tick) => (
                        <span
                          key={tick}
                          className="absolute top-0 h-full w-px"
                          style={{
                            left: `${regimePct(tick)}%`,
                            background: tick === 0 ? "var(--chart-zero)" : "var(--chart-grid)",
                          }}
                        />
                      ))}
                      <span
                        className="absolute top-[3px] h-[14px]"
                        style={{
                          left: `${regimePct(Math.min(0, row.value))}%`,
                          width: `max(2px, ${Math.abs(regimePct(row.value) - regimePct(0))}%)`,
                          background: row.current
                            ? "var(--text)"
                            : row.value < 0
                              ? "var(--series-3)"
                              : "var(--series-1)",
                        }}
                      />
                    </div>
                  ) : (
                    <span className="text-sm text-[var(--dim)]">이 국면의 관측 없음 (결측을 채우지 않음)</span>
                  )}
                </div>
                <div className="tnum text-right font-mono">
                  <span className="text-[17px] font-semibold">
                    {row.value !== null ? fmtNumber(row.value, Math.abs(row.value) >= 1000 ? 0 : 2) : "결측"}
                  </span>
                  <span className="block text-[11px] text-[var(--dim)]">
                    {row.current ? `백분위 표본 ${fmtNumber(row.n, 0)}개` : `평균 표본 ${fmtNumber(row.n, 0)}개`}
                  </span>
                  {row.current && data.current.percentiles[metric.key] != null && (
                    <span className="block text-[11px] font-bold text-[var(--accent)]">
                      백분위 {fmtNumber(data.current.percentiles[metric.key], 0)}%
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
          {(() => {
            const pct = data.current.percentiles[metric.key];
            const regimeRows = rows.filter((r) => !r.current && has(r.value));
            const nearest = has(currentValue) && regimeRows.length > 0
              ? [...regimeRows].sort(
                  (a, b) => Math.abs((a.value ?? 0) - currentValue) - Math.abs((b.value ?? 0) - currentValue))[0]
              : null;
            return (
              <MarketImpact
                title={`${metric.labelKo} 국면 비교의 시장 영향`}
                items={[
                  has(currentValue) ? {
                    label: `현재 ${fmtNumber(currentValue, Math.abs(currentValue) >= 1000 ? 0 : 2)}${metric.unit} · ${percentilePhrase(pct)}`,
                    text: indicatorImpact({
                      titleKo: metric.labelKo,
                      latest: currentValue,
                      mean: regimeRows.length > 0
                        ? regimeRows.reduce((sum, r) => sum + (r.value ?? 0), 0) / regimeRows.length
                        : null,
                      percentile: pct ?? null,
                      change: nearest && has(nearest.value) ? currentValue - nearest.value : null,
                      rangeLabel: "가장 가까운 과거 국면 평균 대비",
                    }),
                  } : null,
                  nearest ? {
                    label: `가장 가까운 국면: ${nearest.label}`,
                    text: `현재값이 이 국면의 평균(${has(nearest.value) ? fmtNumber(nearest.value, 2) : "—"}${metric.unit})에 가장 가깝습니다. 다만 한 지표의 유사성이 국면 전체의 재현을 뜻하지는 않습니다. 당시와 지금은 정책 여력, 부채 수준, 밸류에이션이 달라 같은 지표값이라도 시장 반응이 다를 수 있습니다. 유사성은 시나리오 점검의 출발점이지 전망이 아닙니다.`,
                  } : null,
                ]}
                caution="국면 평균은 해당 기간 관측의 단순평균이라 국면 내부의 경로(급등·급락 순서)를 담지 못합니다. 현재값이 어느 국면에 가깝다는 사실만으로 자산 가격 방향을 단정할 수 없습니다."
              />
            );
          })()}
          <p className="mt-3 text-[12px] leading-relaxed text-[var(--dim)]">{data.note}</p>
          <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <summary className="text-[13px] font-bold">전체 지표 표 보기</summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5">국면</th>
                    {data.metrics.map((m) => (
                      <th key={m.key} className="px-2 py-1.5 text-right">{m.labelKo}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.regimes.map((r) => (
                    <tr key={r.id} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-bold">
                        {r.labelKo}
                        <span className="block font-mono text-[10px] font-normal text-[var(--dim)]">{r.from} ~ {r.to}</span>
                      </td>
                      {data.metrics.map((m) => (
                        <td key={m.key} className="tnum px-2 py-1.5 text-right font-mono">
                          {r.values[m.key] != null ? fmtNumber(r.values[m.key], Math.abs(r.values[m.key] ?? 0) >= 1000 ? 0 : 2) : "결측"}
                          <span className="block text-[10px] text-[var(--dim)]">n={r.sampleCounts[m.key] ?? 0}</span>
                        </td>
                      ))}
                    </tr>
                  ))}
                  <tr className="bg-[var(--surface-alt)] font-bold">
                    <td className="px-2 py-1.5">현재</td>
                    {data.metrics.map((m) => (
                      <td key={m.key} className="tnum px-2 py-1.5 text-right font-mono">
                        {data.current.values[m.key] != null ? fmtNumber(data.current.values[m.key], Math.abs(data.current.values[m.key] ?? 0) >= 1000 ? 0 : 2) : "—"}
                        <span className="block text-[10px] font-normal text-[var(--dim)]">
                          {data.current.asOf[m.key] ?? ""} · 백분위{" "}
                          {data.current.percentiles[m.key] != null ? `${fmtNumber(data.current.percentiles[m.key], 0)}%` : "—"}
                        </span>
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
          <div className="mt-6">
            <HistoricalEventsPanel />
          </div>
        </>
      )}
      {extras()}
    </div>
  );
}
