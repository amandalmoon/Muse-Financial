// Dedicated professional price chart (chart-expression stage 1):
// candlesticks + volume pane + 20/50/200-day moving averages on a
// trading-day axis (weekends/holidays take no space), linear/log
// price scale, crosshair OHLC readout, dividend/split markers and an
// optional stored adjusted-close overlay. Long windows aggregate to
// weekly/monthly bars with standard OHLCV aggregation (first open,
// max high, min low, last close, summed volume) and say so; moving
// averages are always daily closes sampled at each period's last
// trading day, computed over warmup bars too so the window edge is
// not blank. Prices are unadjusted vendor values (dividend-excluded);
// the adjusted overlay is a separate stored series, never synthesized.

import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { fmtAxisValue, niceScale, scaleOf, useElementWidth, type ChartScale } from "./components";
import { fmtNumber, fmtSigned } from "./lib";

export interface PriceBar {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  volume: number | null;
  source: string;
  adjClose: number | null;
  inWindow: boolean;
}

export interface PriceEvent {
  eventDate: string;
  actionType: string;
  amount: number | null;
  ratio: number | null;
  source: string;
}

interface Period {
  startDate: string;
  endDate: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number;
  prevClose: number | null;
  volume: number | null;
  adjClose: number | null;
  ma20: number | null;
  ma50: number | null;
  ma200: number | null;
  sources: string[];
  events: PriceEvent[];
  tradingDays: number;
}

const MA_DEFS = [
  { key: "ma20", label: "20일선", color: "var(--series-3)" },
  { key: "ma50", label: "50일선", color: "var(--series-4)" },
  { key: "ma200", label: "200일선", color: "var(--series-1)" },
] as const;

const RANGE_OPTIONS: { label: string; days: number | null }[] = [
  { label: "1개월", days: 30 },
  { label: "3개월", days: 91 },
  { label: "6개월", days: 182 },
  { label: "1년", days: 365 },
  { label: "3년", days: 1096 },
  { label: "5년", days: 1826 },
  { label: "전체", days: null },
];

function sourceKo(source: string): string {
  return source === "nasdaq" ? "Nasdaq 공식"
    : source === "yahoo" ? "Yahoo 보완"
    : source === "finance" ? "finance 보완"
    : source;
}

function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return fmtNumber(value, Math.abs(value) >= 10000 ? 0 : 2);
}

function fmtVolume(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1e8) return `${fmtNumber(value / 1e8, 2)}억주`;
  if (value >= 1e4) return `${fmtNumber(value / 1e4, 1)}만주`;
  return `${fmtNumber(value, 0)}주`;
}

/** Monday of the bar's week (UTC), the weekly aggregation key. */
function weekKey(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

export function PriceChart({
  title,
  bars,
  events,
  sourceLabel,
  adjustedLabel,
  showRangeControls = false,
}: {
  title: string;
  bars: PriceBar[];
  events: PriceEvent[];
  sourceLabel: string;
  /** e.g. "조정종가 1,234거래일 보유" — shown beside the toggle. */
  adjustedLabel?: string;
  showRangeControls?: boolean;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(360);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [mode, setMode] = useState<"candle" | "line">("candle");
  const [logScale, setLogScale] = useState(false);
  const [showMa, setShowMa] = useState(true);
  const [showAdjusted, setShowAdjusted] = useState(false);
  const [rangeLabel, setRangeLabel] = useState("1년");
  const [active, setActive] = useState<number | null>(null);

  const sorted = useMemo(
    () => [...bars].sort((a, b) => a.date.localeCompare(b.date)),
    [bars],
  );
  const hasAdjusted = sorted.some((b) => b.adjClose !== null);

  const { periods, granularityKo, visibleCount } = useMemo(() => {
    // Daily moving averages over every bar (warmup included).
    const prefix: number[] = [0];
    for (const bar of sorted) prefix.push((prefix[prefix.length - 1] ?? 0) + bar.close);
    const maAt = (index: number, window: number): number | null => {
      if (index + 1 < window) return null;
      const sum = (prefix[index + 1] ?? 0) - (prefix[index + 1 - window] ?? 0);
      return sum / window;
    };

    let startIdx = sorted.findIndex((b) => b.inWindow);
    if (startIdx < 0) startIdx = 0;
    if (showRangeControls) {
      const days = RANGE_OPTIONS.find((r) => r.label === rangeLabel)?.days ?? null;
      const last = sorted[sorted.length - 1];
      if (days !== null && last) {
        const cutoff = new Date(`${last.date}T00:00:00Z`);
        cutoff.setUTCDate(cutoff.getUTCDate() - days);
        const cutoffKey = cutoff.toISOString().slice(0, 10);
        const found = sorted.findIndex((b) => b.date > cutoffKey);
        startIdx = found < 0 ? Math.max(0, sorted.length - 2) : found;
      } else {
        startIdx = 0;
      }
    }
    const visible = sorted.slice(startIdx);
    const granularity: "day" | "week" | "month" =
      visible.length <= 320 ? "day" : visible.length <= 1300 ? "week" : "month";
    const keyOf = (date: string) =>
      granularity === "day" ? date : granularity === "week" ? weekKey(date) : date.slice(0, 7);

    const groups: { key: string; from: number; to: number }[] = [];
    visible.forEach((bar, i) => {
      const key = keyOf(bar.date);
      const lastGroup = groups[groups.length - 1];
      if (lastGroup && lastGroup.key === key) lastGroup.to = i;
      else groups.push({ key, from: i, to: i });
    });

    const sortedEvents = [...events].sort((a, b) => a.eventDate.localeCompare(b.eventDate));
    const built: Period[] = groups.map((group) => {
      const slice = visible.slice(group.from, group.to + 1);
      const first = slice[0];
      const lastBar = slice[slice.length - 1];
      const globalLastIdx = startIdx + group.to;
      const opens = slice.map((b) => b.open).filter((v): v is number => v !== null);
      const highs = slice.map((b) => b.high).filter((v): v is number => v !== null);
      const lows = slice.map((b) => b.low).filter((v): v is number => v !== null);
      const volumes = slice.map((b) => b.volume).filter((v): v is number => v !== null);
      const adj = [...slice].reverse().find((b) => b.adjClose !== null)?.adjClose ?? null;
      return {
        startDate: first?.date ?? "",
        endDate: lastBar?.date ?? "",
        open: opens[0] ?? null,
        high: highs.length ? Math.max(...highs) : null,
        low: lows.length ? Math.min(...lows) : null,
        close: lastBar?.close ?? 0,
        prevClose: sorted[startIdx + group.from - 1]?.close ?? null,
        volume: volumes.length ? volumes.reduce((s, v) => s + v, 0) : null,
        adjClose: adj,
        ma20: maAt(globalLastIdx, 20),
        ma50: maAt(globalLastIdx, 50),
        ma200: maAt(globalLastIdx, 200),
        sources: [...new Set(slice.map((b) => b.source))],
        events: sortedEvents.filter(
          (e) => first && lastBar && e.eventDate >= first.date && e.eventDate <= lastBar.date,
        ),
        tradingDays: slice.length,
      };
    });
    return {
      periods: built,
      granularityKo: granularity === "day" ? "일봉" : granularity === "week" ? "주봉 집계" : "월봉 집계",
      visibleCount: visible.length,
    };
  }, [sorted, events, showRangeControls, rangeLabel]);

  if (periods.length < 2) {
    return (
      <div className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-sm text-[var(--dim)]">
        {title}: 차트를 그릴 일봉이 아직 없습니다.
      </div>
    );
  }

  const height = width < 480 ? 360 : 400;
  const marginLeft = 6;
  const marginRight = 66;
  const marginTop = 12;
  const volumeH = 54;
  const paneGap = 20;
  const xLabelH = 22;
  const priceH = height - marginTop - volumeH - paneGap - xLabelH;
  const priceBottom = marginTop + priceH;
  const volumeTop = priceBottom + paneGap;
  const volumeBottom = volumeTop + volumeH;
  const plotW = Math.max(60, width - marginLeft - marginRight);
  const step = plotW / periods.length;
  const x = (i: number) => marginLeft + step * (i + 0.5);
  const candleW = Math.min(14, Math.max(1, step * 0.68));

  const priceValues: number[] = [];
  for (const p of periods) {
    for (const v of [p.open, p.high, p.low, p.close]) {
      if (v !== null && v > 0) priceValues.push(v);
    }
    if (showMa) {
      for (const v of [p.ma20, p.ma50, p.ma200]) if (v !== null && v > 0) priceValues.push(v);
    }
    if (showAdjusted && p.adjClose !== null && p.adjClose > 0) priceValues.push(p.adjClose);
  }
  const linearScale: ChartScale = scaleOf(priceValues, 6);
  const logDomain = niceScale(
    Math.log10(Math.max(Math.min(...priceValues), 1e-9)),
    Math.log10(Math.max(...priceValues)),
    6,
  );
  const y = (value: number) => {
    if (logScale) {
      const [lo, hi] = logDomain.domain;
      return marginTop + (1 - (Math.log10(Math.max(value, 1e-9)) - lo) / (hi - lo)) * priceH;
    }
    const [lo, hi] = linearScale.domain;
    return marginTop + (1 - (value - lo) / (hi - lo)) * priceH;
  };
  const axisTicks: { value: number; label: string }[] = logScale
    ? logDomain.ticks.map((t) => ({ value: 10 ** t, label: fmtPrice(10 ** t) }))
    : linearScale.ticks.map((t) => ({ value: t, label: fmtAxisValue(t, linearScale) }));

  const maxVolume = Math.max(...periods.map((p) => p.volume ?? 0), 0);
  const volumeY = (value: number) =>
    maxVolume > 0 ? volumeBottom - (value / maxVolume) * volumeH : volumeBottom;

  const lastPeriod = periods[periods.length - 1];
  const readout = (active !== null ? periods[active] : lastPeriod) ?? lastPeriod;
  const readoutChange =
    readout && readout.prevClose !== null && readout.prevClose > 0
      ? ((readout.close - readout.prevClose) / readout.prevClose) * 100
      : null;
  const readoutUp = readoutChange === null ? null : readoutChange >= 0;

  const highIdx = periods.reduce(
    (best, p, i) => ((p.high ?? p.close) > ((periods[best]?.high ?? periods[best]?.close) ?? -Infinity) ? i : best),
    0,
  );
  const lowIdx = periods.reduce(
    (best, p, i) => ((p.low ?? p.close) < ((periods[best]?.low ?? periods[best]?.close) ?? Infinity) ? i : best),
    0,
  );

  // About six date ticks on the trading-day axis; format follows span.
  const spanDays =
    (Date.parse(periods[periods.length - 1]?.endDate ?? "") - Date.parse(periods[0]?.startDate ?? "")) / 86_400_000;
  const tickIdx = [...new Set(
    Array.from({ length: 6 }, (_, i) => Math.round((i * (periods.length - 1)) / 5)),
  )];
  const tickLabel = (date: string) =>
    spanDays > 3 * 365 ? date.slice(0, 4)
    : spanDays > 180 ? date.slice(0, 7)
    : date.slice(5);

  const onPointer = (event: ReactPointerEvent) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const px = ((event.clientX - rect.left) / rect.width) * width;
    const index = Math.floor((px - marginLeft) / step);
    setActive(Math.min(Math.max(index, 0), periods.length - 1));
  };

  const lineSegments = (values: (number | null)[]) => {
    const segments: { x: number; y: number }[][] = [];
    let run: { x: number; y: number }[] = [];
    values.forEach((value, i) => {
      if (value === null || value <= 0) {
        if (run.length > 1) segments.push(run);
        run = [];
        return;
      }
      run.push({ x: x(i), y: y(value) });
    });
    if (run.length > 1) segments.push(run);
    return segments;
  };

  const controlBtn = (pressed: boolean) =>
    `border px-2.5 py-1 text-[12px] font-bold ${
      pressed
        ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]"
        : "border-[var(--border-strong)] bg-transparent text-[var(--dim)] hover:text-[var(--text)]"
    }`;

  return (
    <figure className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <figcaption className="px-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="text-sm font-bold">
            {title}{" "}
            <span className="font-normal text-[var(--dim)]">
              ({granularityKo} · 비조정 OHLC · 배당 제외 · 달러)
            </span>
          </span>
          <span className="tnum text-[11px] text-[var(--dim)]">
            <span className="nowrap font-mono">
              {periods[0]?.startDate} ~ {lastPeriod?.endDate}
            </span>{" "}
            · {fmtNumber(visibleCount, 0)}거래일
          </span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {showRangeControls && (
            <span className="flex flex-wrap gap-1.5" role="group" aria-label="가격 차트 기간">
              {RANGE_OPTIONS.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={rangeLabel === option.label}
                  className={controlBtn(rangeLabel === option.label)}
                  onClick={() => { setRangeLabel(option.label); setActive(null); }}
                >
                  {option.label}
                </button>
              ))}
            </span>
          )}
          <span className="flex flex-wrap gap-1.5" role="group" aria-label="가격 차트 표시 방식">
            <button type="button" aria-pressed={mode === "candle"} className={controlBtn(mode === "candle")} onClick={() => setMode("candle")}>
              캔들
            </button>
            <button type="button" aria-pressed={mode === "line"} className={controlBtn(mode === "line")} onClick={() => setMode("line")}>
              종가선
            </button>
            <button type="button" aria-pressed={!logScale} className={controlBtn(!logScale)} onClick={() => setLogScale(false)}>
              선형축
            </button>
            <button type="button" aria-pressed={logScale} className={controlBtn(logScale)} onClick={() => setLogScale(true)}>
              로그축
            </button>
            <button type="button" aria-pressed={showMa} className={controlBtn(showMa)} onClick={() => setShowMa((v) => !v)}>
              이동평균
            </button>
            <button
              type="button"
              aria-pressed={showAdjusted}
              disabled={!hasAdjusted}
              className={`${controlBtn(showAdjusted)} disabled:cursor-not-allowed disabled:opacity-45`}
              onClick={() => setShowAdjusted((v) => !v)}
            >
              조정종가{hasAdjusted ? "" : " 없음"}
            </button>
          </span>
        </div>
        {readout && (
          <p className="tnum mt-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[12px] leading-relaxed" aria-live="polite">
            <span className="font-bold">
              {readout.startDate === readout.endDate
                ? readout.endDate
                : `${readout.startDate}~${readout.endDate}`}
            </span>
            <span>시 {fmtPrice(readout.open)}</span>
            <span>고 {fmtPrice(readout.high)}</span>
            <span>저 {fmtPrice(readout.low)}</span>
            <span className="font-bold">종 {fmtPrice(readout.close)}</span>
            {readoutChange !== null && (
              <span style={{ color: readoutUp ? "var(--up)" : "var(--down)" }} className="font-bold">
                {readoutUp ? "▲" : "▼"} {fmtSigned(readoutChange, 2, "%")}
              </span>
            )}
            <span className="text-[var(--dim)]">거래량 {fmtVolume(readout.volume)}</span>
            {showMa && MA_DEFS.map((def) => (
              <span key={def.key} style={{ color: def.color }}>
                {def.label} {fmtPrice(readout[def.key])}
              </span>
            ))}
            {showAdjusted && (
              <span className="text-[var(--dim)]">조정종가 {fmtPrice(readout.adjClose)}</span>
            )}
            <span className="text-[var(--dim)]">{readout.sources.map(sourceKo).join(" · ")}</span>
          </p>
        )}
      </figcaption>

      <div ref={ref} className="relative mt-1 w-full" style={{ height }}>
        <svg
          ref={svgRef}
          width={width}
          height={height}
          role="img"
          aria-label={`${title} ${granularityKo} 가격 차트, ${periods[0]?.startDate}부터 ${lastPeriod?.endDate}까지 ${visibleCount}거래일, 최신 종가 ${fmtPrice(lastPeriod?.close ?? null)}달러. 방향키로 봉을 이동해 OHLC를 읽을 수 있습니다.`}
          tabIndex={0}
          className="block touch-pan-y outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          onPointerMove={onPointer}
          onPointerDown={onPointer}
          onPointerLeave={() => setActive(null)}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            setActive((prev) => {
              if (event.key === "Home") return 0;
              if (event.key === "End") return periods.length - 1;
              const next = (prev ?? periods.length - 1) + (event.key === "ArrowRight" ? 1 : -1);
              return Math.min(Math.max(next, 0), periods.length - 1);
            });
          }}
          onBlur={() => setActive(null)}
        >
          {/* Price gridlines + right axis (terminal convention) */}
          {axisTicks.map((tick) => (
            <g key={tick.value}>
              <line
                x1={marginLeft} x2={marginLeft + plotW}
                y1={y(tick.value)} y2={y(tick.value)}
                stroke="var(--chart-grid)" strokeWidth={1}
              />
              <text
                x={marginLeft + plotW + 6} y={y(tick.value)}
                dominantBaseline="middle" fontSize={11}
                fill="var(--dim)" fontFamily="var(--font-mono)"
              >
                {tick.label}
              </text>
            </g>
          ))}
          {/* Last close line + tag */}
          {lastPeriod && (
            <g>
              <line
                x1={marginLeft} x2={marginLeft + plotW}
                y1={y(lastPeriod.close)} y2={y(lastPeriod.close)}
                stroke="var(--chart-zero)" strokeWidth={1} strokeDasharray="4 3"
              />
              <rect
                x={marginLeft + plotW + 2} y={y(lastPeriod.close) - 9}
                width={marginRight - 4} height={18}
                fill="var(--text)"
              />
              <text
                x={marginLeft + plotW + marginRight / 2} y={y(lastPeriod.close)}
                textAnchor="middle" dominantBaseline="middle" fontSize={11} fontWeight={700}
                fill="var(--bg)" fontFamily="var(--font-mono)"
              >
                {fmtPrice(lastPeriod.close)}
              </text>
            </g>
          )}
          {/* Crosshair */}
          {active !== null && periods[active] && (
            <g>
              <line
                x1={x(active)} x2={x(active)} y1={marginTop} y2={volumeBottom}
                stroke="var(--chart-zero)" strokeWidth={1} strokeDasharray="3 3"
              />
              <line
                x1={marginLeft} x2={marginLeft + plotW}
                y1={y(periods[active].close)} y2={y(periods[active].close)}
                stroke="var(--chart-zero)" strokeWidth={1} strokeDasharray="3 3"
              />
            </g>
          )}
          {/* Volume pane */}
          <text x={marginLeft} y={volumeTop - 5} fontSize={11} fill="var(--dim)">
            거래량{maxVolume > 0 ? ` (최대 ${fmtVolume(maxVolume)})` : " 없음"}
          </text>
          {periods.map((p, i) => {
            if (p.volume === null || maxVolume <= 0) return null;
            const up = p.prevClose === null ? p.close >= (p.open ?? p.close) : p.close >= p.prevClose;
            return (
              <rect
                key={`v-${p.endDate}`}
                x={x(i) - candleW / 2} width={candleW}
                y={volumeY(p.volume)} height={Math.max(1, volumeBottom - volumeY(p.volume))}
                fill={up ? "var(--up)" : "var(--down)"} opacity={0.45}
              />
            );
          })}
          <line
            x1={marginLeft} x2={marginLeft + plotW} y1={volumeBottom} y2={volumeBottom}
            stroke="var(--border-strong)" strokeWidth={1}
          />
          {/* Price series */}
          {mode === "candle" ? (
            periods.map((p, i) => {
              const complete = p.open !== null && p.high !== null && p.low !== null;
              if (!complete) {
                // Close-only gap-fill bar: a tick, never an invented body.
                return (
                  <g key={p.endDate} stroke="var(--dim)" strokeWidth={1.4}>
                    <line x1={x(i) - Math.max(2, candleW / 2)} x2={x(i) + Math.max(2, candleW / 2)} y1={y(p.close)} y2={y(p.close)} />
                  </g>
                );
              }
              const up = p.close >= (p.open ?? p.close);
              const color = up ? "var(--up)" : "var(--down)";
              const bodyTop = y(Math.max(p.open ?? p.close, p.close));
              const bodyBottom = y(Math.min(p.open ?? p.close, p.close));
              return (
                <g key={p.endDate}>
                  <line
                    x1={x(i)} x2={x(i)} y1={y(p.high ?? p.close)} y2={y(p.low ?? p.close)}
                    stroke={color} strokeWidth={1}
                  />
                  <rect
                    x={x(i) - candleW / 2} width={candleW}
                    y={bodyTop} height={Math.max(1, bodyBottom - bodyTop)}
                    fill={color}
                  />
                </g>
              );
            })
          ) : (
            lineSegments(periods.map((p) => p.close)).map((segment, i) => (
              <polyline
                key={i}
                points={segment.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ")}
                fill="none" stroke="var(--series-1)" strokeWidth={2}
                strokeLinejoin="round" strokeLinecap="round"
              />
            ))
          )}
          {/* Moving averages (daily closes at period end) */}
          {showMa && MA_DEFS.map((def) =>
            lineSegments(periods.map((p) => p[def.key])).map((segment, i) => (
              <polyline
                key={`${def.key}-${i}`}
                points={segment.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ")}
                fill="none" stroke={def.color} strokeWidth={1.4}
                strokeLinejoin="round" strokeLinecap="round" opacity={0.9}
              />
            )),
          )}
          {/* Stored adjusted close overlay */}
          {showAdjusted && lineSegments(periods.map((p) => p.adjClose)).map((segment, i) => (
            <polyline
              key={`adj-${i}`}
              points={segment.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ")}
              fill="none" stroke="var(--dim)" strokeWidth={1.4} strokeDasharray="5 4"
              strokeLinejoin="round" strokeLinecap="round"
            />
          ))}
          {/* Period high / low labels */}
          {periods[highIdx] && (
            <text
              x={x(highIdx)} y={Math.max(marginTop + 4, y(periods[highIdx].high ?? periods[highIdx].close) - 5)}
              textAnchor="middle" fontSize={11} fill="var(--dim)" fontFamily="var(--font-mono)"
            >
              {fmtPrice(periods[highIdx].high ?? periods[highIdx].close)}
            </text>
          )}
          {periods[lowIdx] && lowIdx !== highIdx && (
            <text
              x={x(lowIdx)} y={Math.min(priceBottom - 2, y(periods[lowIdx].low ?? periods[lowIdx].close) + 14)}
              textAnchor="middle" fontSize={11} fill="var(--dim)" fontFamily="var(--font-mono)"
            >
              {fmtPrice(periods[lowIdx].low ?? periods[lowIdx].close)}
            </text>
          )}
          {/* Dividend / split markers */}
          {periods.map((p, i) =>
            p.events.map((event, eventIdx) => (
              <g key={`${p.endDate}-${event.actionType}-${eventIdx}`}>
                <circle
                  cx={x(i)} cy={priceBottom - 9} r={7}
                  fill="var(--surface)" stroke="var(--accent)" strokeWidth={1.2}
                >
                  <title>
                    {event.eventDate} {event.actionType === "dividend"
                      ? `배당 ${event.amount !== null ? `$${fmtPrice(event.amount)}` : ""}`
                      : `분할 ${event.ratio !== null ? `${fmtNumber(event.ratio, 2)}배` : ""}`}
                    {` (${event.source})`}
                  </title>
                </circle>
                <text
                  x={x(i)} y={priceBottom - 9}
                  textAnchor="middle" dominantBaseline="middle"
                  fontSize={9} fontWeight={800} fill="var(--accent)"
                >
                  {event.actionType === "dividend" ? "D" : "S"}
                </text>
              </g>
            )),
          )}
          {/* Trading-day axis labels */}
          {tickIdx.map((i, tickOrder) => {
            const p = periods[i];
            if (!p) return null;
            return (
              <text
                key={p.endDate}
                x={x(i)} y={volumeBottom + 16}
                textAnchor={tickOrder === 0 ? "start" : tickOrder === tickIdx.length - 1 ? "end" : "middle"}
                fontSize={11} fill="var(--dim)" fontFamily="var(--font-mono)"
              >
                {tickLabel(p.endDate)}
              </text>
            );
          })}
        </svg>
      </div>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        가로축은 거래일 축이라 주말·휴장일은 간격을 차지하지 않습니다.
        {granularityKo !== "일봉"
          ? ` 긴 기간이라 ${granularityKo}으로 표시합니다(시가=첫 거래일 시가, 고가=최고가, 저가=최저가, 종가=마지막 종가, 거래량=합계).`
          : ""}
        {" "}이동평균은 일봉 종가 기준 20·50·200일 단순평균이며, 기간 시작 전 봉까지 포함해 계산합니다.
        캔들은 비조정 공표값(배당 제외)이고 출처는 {sourceLabel}입니다.
        {hasAdjusted
          ? ` 조정종가 점선은 저장된 Yahoo 조정종가${adjustedLabel ? `(${adjustedLabel})` : ""}로, 배당·분할 조정 수준이라 비조정 가격과 수준이 다를 수 있습니다.`
          : " 조정종가는 아직 수집되지 않아 표시하지 않습니다."}
        {" "}D는 배당, S는 분할 이벤트이며, 시가·고가·저가가 없는 보완 봉은 종가 눈금으로만 표시합니다.
      </p>
    </figure>
  );
}
