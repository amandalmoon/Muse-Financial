// Line charts rendered as hand-built SVG instead of recharts.
// recharts (with its d3 dependency tree) was roughly a third of the
// single 1.39MB client bundle every first load had to download and
// parse; these three charts only need straight segments between real
// observations, calendar/log/category x ticks, dual y axes, gap breaks
// at nulls, and a nearest-point tooltip — all of which the shared
// scale/tick helpers in components.tsx already compute. Values,
// domains, tick placement and gap rules are unchanged from the
// recharts version; only the renderer differs.
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  LegendSwatch,
  axisWidth,
  calendarTicks,
  fmtAxisValue,
  fmtValue,
  periodTime,
  pickTickLabels,
  scaleOf,
  seriesColor,
  useElementWidth,
  type ChartScale,
} from "./components";
import { fmtSigned } from "./lib";

interface PlotSeries {
  color: string;
  dashed?: boolean;
  width: number;
  axis: "left" | "right";
  /** One entry per row; y is the stored value, null breaks the line. */
  values: (number | null)[];
  dotRadius: number | null;
}

interface TooltipContent {
  title: string;
  rows: { label: string; value: string; color: string }[];
}

/** Date interval shaded behind a macro time series (NBER recession
 * months). `to` is exclusive: a recession whose last USREC=1 month is
 * 2020-04 shades through the end of April, i.e. to 2020-05-01. */
export interface ChartBand {
  from: string;
  to: string;
}

/** Contiguous bands from a monthly 0/1 flag series (FRED USREC:
 * 1 = NBER recession month). Months are read from the stored
 * observation dates; a missing month breaks the band rather than
 * being assumed to continue it. */
export function bandsFromMonthlyFlag(
  points: { date: string; value: number | null }[],
): ChartBand[] {
  const months = points
    .filter((p) => p.value !== null && p.value >= 1)
    .map((p) => p.date.slice(0, 7))
    .sort();
  const bands: ChartBand[] = [];
  const nextMonth = (ym: string): string => {
    const [y = 1970, m = 1] = ym.split("-").map(Number);
    const total = y * 12 + m; // m is 1-based; +1 month => total index
    return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}-01`;
  };
  for (const month of months) {
    const last = bands[bands.length - 1];
    if (last && last.to === `${month}-01`) {
      last.to = nextMonth(month);
    } else {
      bands.push({ from: `${month}-01`, to: nextMonth(month) });
    }
  }
  return bands;
}

export interface ReferenceLine {
  value: number;
  label: string;
  axis?: "left" | "right";
}

interface EndLabel {
  text: string;
  color: string;
  axis: "left" | "right";
  value: number;
  pos: number;
}

/**
 * Shared SVG line plot. xPositions are 0..1 fractions of the plot
 * width (time-proportional for date axes, log for maturities, evenly
 * spaced for categories) computed by each chart from real observation
 * positions — never from row index when dates are known.
 */
function LinePlot({
  height,
  xPositions,
  xTicks,
  leftScale,
  rightScale,
  series,
  zeroLine,
  tooltipFor,
  ariaLabel,
  bands,
  referenceLines,
  leftAxisColor,
  rightAxisColor,
  leftAxisLabel,
  rightAxisLabel,
  endLabels,
}: {
  height: number;
  xPositions: number[];
  xTicks: { pos: number; label: string }[];
  leftScale: ChartScale;
  rightScale?: ChartScale | null;
  series: PlotSeries[];
  zeroLine: boolean;
  tooltipFor: (index: number) => TooltipContent;
  ariaLabel: string;
  /** Shaded intervals as 0..1 fractions of the plot width. */
  bands?: { fromPos: number; toPos: number }[];
  referenceLines?: ReferenceLine[];
  /** Dual-axis charts colour each axis's ticks with its series colour
   * so a line is matched to its axis without reading the legend. */
  leftAxisColor?: string;
  rightAxisColor?: string;
  /** Unit titles printed above each axis (dual-axis charts). */
  leftAxisLabel?: string;
  rightAxisLabel?: string;
  /** Direct labels at each series' last observation (comparison
   * charts). Rendered only when the plot is wide enough and no right
   * axis occupies that space; the legend carries the same values. */
  endLabels?: EndLabel[];
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(320);
  const [active, setActive] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const showEndLabels = Boolean(endLabels && endLabels.length > 0 && !rightScale && width >= 440);
  const marginLeft = axisWidth(leftScale);
  const marginRight = rightScale ? axisWidth(rightScale) : showEndLabels ? 96 : 14;
  const marginTop = leftAxisLabel || rightAxisLabel ? 22 : 10;
  const marginBottom = 24;
  const plotW = Math.max(40, width - marginLeft - marginRight);
  const plotH = Math.max(40, height - marginTop - marginBottom);
  const xPx = (pos: number) => marginLeft + 6 + pos * Math.max(0, plotW - 12);
  const yPx = (value: number, scale: ChartScale) => {
    const [lo, hi] = scale.domain;
    return marginTop + (1 - (value - lo) / (hi - lo)) * plotH;
  };
  const scaleFor = (s: PlotSeries) => (s.axis === "right" && rightScale ? rightScale : leftScale);

  const nearestIndex = (clientX: number): number | null => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || xPositions.length === 0) return null;
    const px = clientX - rect.left;
    let best = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    xPositions.forEach((pos, i) => {
      const dist = Math.abs(xPx(pos) - px);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    });
    return best;
  };
  const onPointer = (event: ReactPointerEvent) => {
    const index = nearestIndex(event.clientX);
    if (index !== null) setActive(index);
  };

  const activePos = active !== null ? xPositions[active] : undefined;
  const tooltip = active !== null ? tooltipFor(active) : null;
  const tooltipLeft =
    activePos !== undefined
      ? Math.min(Math.max(xPx(activePos) + 10, 4), Math.max(4, width - 190))
      : 0;

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      <svg
        ref={svgRef}
        width={width}
        height={height}
        role="img"
        aria-label={ariaLabel}
        tabIndex={0}
        className="block touch-pan-y outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        onPointerMove={onPointer}
        onPointerDown={onPointer}
        onPointerLeave={() => setActive(null)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const delta = event.key === "ArrowRight" ? 1 : -1;
          setActive((prev) => {
            const next = (prev ?? xPositions.length - 1) + delta;
            return Math.min(Math.max(next, 0), xPositions.length - 1);
          });
        }}
        onBlur={() => setActive(null)}
      >
        {/* Recession shading sits behind gridlines and data. */}
        {bands?.map((band, i) => (
          <rect
            key={`band-${i}`}
            x={xPx(Math.max(0, band.fromPos))}
            y={marginTop}
            width={Math.max(1, xPx(Math.min(1, band.toPos)) - xPx(Math.max(0, band.fromPos)))}
            height={plotH}
            fill="var(--chart-band)"
          />
        ))}
        {/* Axis unit titles (dual-axis): which unit belongs to which side. */}
        {leftAxisLabel && (
          <text
            x={marginLeft}
            y={12}
            textAnchor="start"
            fontSize={11}
            fontWeight={700}
            fill={leftAxisColor ?? "var(--dim)"}
          >
            {leftAxisLabel}
          </text>
        )}
        {rightAxisLabel && (
          <text
            x={width - marginRight}
            y={12}
            textAnchor="end"
            fontSize={11}
            fontWeight={700}
            fill={rightAxisColor ?? "var(--dim)"}
          >
            {rightAxisLabel}
          </text>
        )}
        {/* Horizontal gridlines + left axis labels */}
        {leftScale.ticks.map((tick) => (
          <g key={`l-${tick}`}>
            <line
              x1={marginLeft}
              x2={width - marginRight}
              y1={yPx(tick, leftScale)}
              y2={yPx(tick, leftScale)}
              stroke="var(--chart-grid)"
              strokeWidth={1}
            />
            <text
              x={marginLeft - 6}
              y={yPx(tick, leftScale)}
              textAnchor="end"
              dominantBaseline="middle"
              fontSize={11}
              fontWeight={leftAxisColor ? 700 : undefined}
              fill={leftAxisColor ?? "var(--dim)"}
              fontFamily="var(--font-mono)"
            >
              {fmtAxisValue(tick, leftScale)}
            </text>
          </g>
        ))}
        {rightScale &&
          rightScale.ticks.map((tick) => (
            <text
              key={`r-${tick}`}
              x={width - marginRight + 6}
              y={yPx(tick, rightScale)}
              textAnchor="start"
              dominantBaseline="middle"
              fontSize={11}
              fontWeight={rightAxisColor ? 700 : undefined}
              fill={rightAxisColor ?? "var(--dim)"}
              fontFamily="var(--font-mono)"
            >
              {fmtAxisValue(tick, rightScale)}
            </text>
          ))}
        {/* X axis line + tick labels */}
        <line
          x1={marginLeft}
          x2={width - marginRight}
          y1={marginTop + plotH}
          y2={marginTop + plotH}
          stroke="var(--border-strong)"
          strokeWidth={1}
        />
        {(() => {
          // Greedy label selection at this width (mobile): keep a tick
          // only if it clears the last kept label by ~52px, and always
          // keep the final tick so the domain end stays readable.
          const shown: typeof xTicks = [];
          for (const tick of xTicks) {
            const lastKept = shown[shown.length - 1];
            if (lastKept === undefined || xPx(tick.pos) - xPx(lastKept.pos) >= 52) {
              shown.push(tick);
            }
          }
          const finalTick = xTicks[xTicks.length - 1];
          if (finalTick && shown[shown.length - 1] !== finalTick) {
            const prevKept = shown[shown.length - 1];
            if (prevKept && xPx(finalTick.pos) - xPx(prevKept.pos) < 52 && shown.length > 1) {
              shown.pop();
            }
            shown.push(finalTick);
          }
          return shown;
        })().map((tick, i, shown) => (
          <text
            key={`${tick.label}-${i}`}
            x={xPx(tick.pos)}
            y={marginTop + plotH + 16}
            textAnchor={i === 0 ? "start" : i === shown.length - 1 ? "end" : "middle"}
            fontSize={11}
            fill="var(--dim)"
            fontFamily="var(--font-mono)"
          >
            {tick.label}
          </text>
        ))}
        {zeroLine && (
          <line
            x1={marginLeft}
            x2={width - marginRight}
            y1={yPx(0, leftScale)}
            y2={yPx(0, leftScale)}
            stroke="var(--chart-zero)"
            strokeWidth={1.2}
          />
        )}
        {/* Right-axis zero, dashed in the right series colour: the two
            zeros generally sit at different heights, and that offset is
            exactly why dual-axis line crossings prove nothing. */}
        {rightScale && rightScale.domain[0] < 0 && rightScale.domain[1] > 0 && (
          <line
            x1={marginLeft}
            x2={width - marginRight}
            y1={yPx(0, rightScale)}
            y2={yPx(0, rightScale)}
            stroke={rightAxisColor ?? "var(--chart-zero)"}
            strokeWidth={1}
            strokeDasharray="2 4"
            opacity={0.75}
          />
        )}
        {referenceLines?.map((refLine) => {
          const scale = refLine.axis === "right" && rightScale ? rightScale : leftScale;
          if (refLine.value < scale.domain[0] || refLine.value > scale.domain[1]) return null;
          const y = yPx(refLine.value, scale);
          return (
            <g key={`${refLine.axis ?? "left"}-${refLine.value}-${refLine.label}`}>
              <line
                x1={marginLeft}
                x2={width - marginRight}
                y1={y}
                y2={y}
                stroke="var(--chart-zero)"
                strokeWidth={1}
                strokeDasharray="6 4"
              />
              <text
                x={refLine.axis === "right" ? width - marginRight - 4 : marginLeft + 4}
                y={y - 4}
                textAnchor={refLine.axis === "right" ? "end" : "start"}
                fontSize={10.5}
                fontWeight={700}
                fill="var(--dim)"
                stroke="var(--surface)"
                strokeWidth={3}
                style={{ paintOrder: "stroke" }}
              >
                {refLine.label}
              </text>
            </g>
          );
        })}
        {activePos !== undefined && (
          <line
            x1={xPx(activePos)}
            x2={xPx(activePos)}
            y1={marginTop}
            y2={marginTop + plotH}
            stroke="var(--chart-zero)"
            strokeWidth={1}
            strokeDasharray="3 3"
          />
        )}
        {series.map((s, seriesIndex) => {
          const scale = scaleFor(s);
          // Split into contiguous runs; a null observation breaks the
          // line instead of being joined across (no interpolation).
          const runs: { x: number; y: number }[][] = [];
          let run: { x: number; y: number }[] = [];
          s.values.forEach((value, i) => {
            const pos = xPositions[i];
            if (value === null || pos === undefined) {
              if (run.length > 0) runs.push(run);
              run = [];
              return;
            }
            run.push({ x: xPx(pos), y: yPx(value, scale) });
          });
          if (run.length > 0) runs.push(run);
          return (
            <g key={seriesIndex}>
              {runs.map((points, runIndex) =>
                points.length === 1 ? (
                  <circle
                    key={runIndex}
                    cx={points[0]?.x}
                    cy={points[0]?.y}
                    r={2.4}
                    fill={s.color}
                    stroke="var(--surface)"
                    strokeWidth={1}
                  />
                ) : (
                  <polyline
                    key={runIndex}
                    points={points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
                    fill="none"
                    stroke={s.color}
                    strokeWidth={s.width}
                    strokeDasharray={s.dashed ? "5 4" : undefined}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                ),
              )}
              {s.dotRadius !== null &&
                s.values.map((value, i) => {
                  const pos = xPositions[i];
                  if (value === null || pos === undefined) return null;
                  return (
                    <circle
                      key={i}
                      cx={xPx(pos)}
                      cy={yPx(value, scale)}
                      r={s.dotRadius ?? 2.2}
                      fill={s.color}
                      stroke="var(--surface)"
                      strokeWidth={1}
                    />
                  );
                })}
              {active !== null &&
                (() => {
                  const value = s.values[active];
                  const pos = xPositions[active];
                  if (value === null || value === undefined || pos === undefined) return null;
                  return (
                    <circle
                      cx={xPx(pos)}
                      cy={yPx(value, scale)}
                      r={3.5}
                      fill={s.color}
                      stroke="var(--surface)"
                      strokeWidth={1.2}
                    />
                  );
                })()}
            </g>
          );
        })}
        {showEndLabels && endLabels && (() => {
          // Direct end labels, de-collided vertically (min 15px apart)
          // with a leader from the actual last observation point.
          const placed = endLabels
            .map((label) => ({
              ...label,
              rawY: yPx(label.value, label.axis === "right" && rightScale ? rightScale : leftScale),
              y: 0,
            }))
            .sort((a, b) => a.rawY - b.rawY);
          let cursor = marginTop + 6;
          for (const label of placed) {
            label.y = Math.max(label.rawY, cursor);
            cursor = label.y + 15;
          }
          const overflow = cursor - 15 - (marginTop + plotH - 2);
          if (overflow > 0) {
            for (let i = placed.length - 1; i >= 0; i -= 1) {
              const label = placed[i];
              if (!label) continue;
              const ceiling = marginTop + plotH - 2 - (placed.length - 1 - i) * 15;
              label.y = Math.min(label.y, ceiling);
            }
          }
          return placed.map((label, i) => (
            <g key={`end-${i}`}>
              <circle cx={xPx(label.pos)} cy={label.rawY} r={3} fill={label.color} stroke="var(--surface)" strokeWidth={1.2} />
              <line
                x1={xPx(label.pos) + 4}
                x2={width - marginRight + 6}
                y1={label.rawY}
                y2={label.y}
                stroke={label.color}
                strokeWidth={1}
                opacity={0.65}
              />
              <text
                x={width - marginRight + 9}
                y={label.y}
                dominantBaseline="middle"
                fontSize={11}
                fontWeight={700}
                fill={label.color}
                fontFamily="var(--font-mono)"
              >
                {label.text}
              </text>
            </g>
          ));
        })()}
      </svg>
      {tooltip && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-32 border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 font-mono text-[12px] text-[var(--text)] shadow-[0_4px_14px_rgb(0_0_0/0.14)]"
          style={{ left: tooltipLeft }}
          role="status"
        >
          <p className="font-bold">{tooltip.title}</p>
          {tooltip.rows.map((row) => (
            <p key={row.label} className="mt-0.5 flex items-center gap-1.5">
              <span
                aria-hidden
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: row.color }}
              />
              <span className="text-[var(--dim)]">{row.label}</span>
              <span className="tnum ml-auto pl-2 font-semibold">{row.value}</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/* Bands intersecting the plotted window, as plot-width fractions.
   Bands are clipped to the window; a band entirely outside it is
   dropped so the legend never claims shading that is not visible. */
function bandFractions(
  bands: ChartBand[] | undefined,
  minTime: number,
  maxTime: number,
): { fromPos: number; toPos: number }[] {
  if (!bands || maxTime <= minTime) return [];
  const out: { fromPos: number; toPos: number }[] = [];
  for (const band of bands) {
    const from = periodTime(band.from);
    const to = periodTime(band.to);
    if (from === null || to === null || to <= minTime || from >= maxTime) continue;
    out.push({
      fromPos: (Math.max(from, minTime) - minTime) / (maxTime - minTime),
      toPos: (Math.min(to, maxTime) - minTime) / (maxTime - minTime),
    });
  }
  return out;
}

function inBand(bands: ChartBand[] | undefined, time: number | null): boolean {
  if (!bands || time === null) return false;
  return bands.some((band) => {
    const from = periodTime(band.from);
    const to = periodTime(band.to);
    return from !== null && to !== null && time >= from && time < to;
  });
}

export const BAND_NOTE =
  "음영은 NBER 경기침체 구간(USREC=1인 월)입니다. 침체 구간은 사후에 확정되므로 당시에는 알 수 없었던 정보입니다.";

function BandLegend() {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        aria-hidden
        className="inline-block h-2.5 w-4 shrink-0 border border-[var(--border)]"
        style={{ background: "var(--chart-band)" }}
      />
      <span>NBER 경기침체 구간</span>
    </span>
  );
}

export function SeriesChart({
  title,
  unit,
  points,
  sourceUrl,
  sourceLabel,
  bands,
}: {
  title: string;
  unit: string;
  points: { date: string; value: number | null }[];
  sourceUrl?: string;
  sourceLabel?: string;
  bands?: ChartBand[];
}) {
  if (points.length < 2) {
    return (
      <div className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-sm text-[var(--dim)]">
        {title}: 차트를 그릴 관측값이 아직 없습니다.
      </div>
    );
  }
  /* Sort by the actual observation date; never trust caller order for
     a time axis. Positions are numeric timestamps so spacing between
     observations is proportional to elapsed calendar time. */
  const sorted = [...points]
    .map((p) => ({ ...p, __time: periodTime(p.date) }))
    .sort((a, b) => (a.__time ?? 0) - (b.__time ?? 0) || a.date.localeCompare(b.date));
  const values = sorted.map((p) => p.value).filter((v): v is number => v !== null);
  const scale = scaleOf(values);
  const times = sorted.map((p) => p.__time).filter((t): t is number => t !== null);
  const isDateAxis = times.length === sorted.length && times.length >= 2;
  const minTime = isDateAxis ? Math.min(...times) : 0;
  const maxTime = isDateAxis ? Math.max(...times) : 0;
  const axis = isDateAxis ? calendarTicks(minTime, maxTime) : null;
  const observed = sorted.filter((p) => p.value !== null);
  const latest = observed[observed.length - 1];
  const crossesZero = scale.domain[0] < 0 && scale.domain[1] > 0;
  const xPositions = sorted.map((p, i) =>
    isDateAxis && p.__time !== null && maxTime > minTime
      ? (p.__time - minTime) / (maxTime - minTime)
      : sorted.length > 1
        ? i / (sorted.length - 1)
        : 0,
  );
  const xTicks =
    isDateAxis && axis
      ? axis.ticks.map((tick) => ({
          pos: maxTime > minTime ? (tick - minTime) / (maxTime - minTime) : 0,
          label: axis.format(tick),
        }))
      : pickTickLabels(sorted.map((p) => p.date)).map((label) => {
          const index = sorted.findIndex((p) => p.date === label);
          return { pos: xPositions[index] ?? 0, label };
        });
  const visibleBands = isDateAxis ? bandFractions(bands, minTime, maxTime) : [];
  return (
    <figure className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-1">
        <span className="text-sm font-bold">
          {title} <span className="font-normal text-[var(--dim)]">({unit})</span>
        </span>
        <span className="tnum text-[11px] text-[var(--dim)]">
          {latest && (
            <>
              최신 <strong className="font-mono text-[12px] text-[var(--text)]">{fmtValue(latest.value ?? 0)}</strong>
              <span className="nowrap font-mono"> ({latest.date})</span>
              {" · "}
            </>
          )}
          <span className="nowrap font-mono">
            {sorted[0]?.date} ~ {sorted[sorted.length - 1]?.date}
          </span>{" "}
          · 관측 {observed.length}개
        </span>
        {visibleBands.length > 0 && (
          <span className="flex w-full text-[11px] text-[var(--dim)]">
            <BandLegend />
          </span>
        )}
      </figcaption>
      <div className="mt-2">
        <LinePlot
          height={240}
          xPositions={xPositions}
          xTicks={xTicks}
          leftScale={scale}
          zeroLine={crossesZero}
          bands={visibleBands}
          ariaLabel={`${title} 차트, ${sorted[0]?.date}부터 ${sorted[sorted.length - 1]?.date}까지`}
          series={[
            {
              color: "var(--series-1)",
              width: 2,
              axis: "left",
              values: sorted.map((p) => p.value),
              dotRadius: sorted.length <= 60 ? 2.2 : null,
            },
          ]}
          tooltipFor={(index) => {
            const point = sorted[index];
            return {
              title: `기준일 ${point?.date ?? ""}${inBand(bands, point?.__time ?? null) ? " · 경기침체 구간" : ""}`,
              rows: [
                {
                  label: unit,
                  value: point?.value !== null && point?.value !== undefined ? fmtValue(point.value) : "—",
                  color: "var(--series-1)",
                },
              ],
            };
          }}
        />
      </div>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        점은 실제 관측값입니다. 선은 관측점 사이를 직선으로 연결한 표시일 뿐 보간값이 아니며, 결측 구간에서는 끊깁니다.
        세로축은 관측 범위를 읽기 쉬운 눈금으로 넓힌 것입니다.
        {visibleBands.length > 0 ? ` ${BAND_NOTE}` : ""}
      </p>
      {sourceUrl && (
        <p className="mt-1 px-1 text-[11px] text-[var(--dim)]">
          원본:{" "}
          <a href={sourceUrl} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline underline-offset-2">
            {sourceLabel ?? "출처 열기"}
          </a>
        </p>
      )}
    </figure>
  );
}

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  axis: "left" | "right";
  dashed?: boolean;
  /** This series' own unit when it differs from the chart unit
   * (dual-axis charts); "%" formats signed. */
  unit?: string;
  /** Short name for the direct end label on comparison charts. */
  shortLabel?: string;
  /** Signed formatting for % values: changes/returns are signed,
   * levels (unemployment rate, % above moving average) are not. */
  signed?: boolean;
}

export function MultiSeriesChart({
  title,
  unitLabel,
  rows,
  series,
  height = 240,
  note,
  bands,
  referenceLines,
  endLabels = false,
  leftUnitLabel,
  rightUnitLabel,
}: {
  title: string;
  unitLabel: string;
  rows: Record<string, string | number | null>[];
  series: ChartSeries[];
  height?: number;
  note?: string;
  bands?: ChartBand[];
  referenceLines?: ReferenceLine[];
  endLabels?: boolean;
  leftUnitLabel?: string;
  rightUnitLabel?: string;
}) {
  const hasRight = series.some((s) => s.axis === "right");
  if (rows.length < 2) {
    return (
      <div className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-sm text-[var(--dim)]">
        {title}: 차트를 그릴 관측값이 아직 없습니다.
      </div>
    );
  }
  /* Colour comes from the shared palette by position, so series are
     always mutually distinct in light and dark mode regardless of the
     colour a caller or a stored report payload suggested. */
  const colored = series.map((s, i) => ({ ...s, color: seriesColor(i) }));
  /* The full observation period wins over any shortened x label: a
     truncated "47-01-01" must never be re-interpreted as 2047. Rows
     are sorted by that period and placed on a numeric time axis when
     every row carries a real date; non-date categories (maturities)
     keep the category axis in caller order. */
  const periodOf = (row: Record<string, string | number | null>): string => {
    const period = typeof row.period === "string" ? row.period : "";
    if (periodTime(period) !== null) return period;
    return String(row.x ?? period);
  };
  const timed: (Record<string, string | number | null> & { __period: string; __time: number | null })[] =
    rows.map((row) => ({ ...row, __period: periodOf(row), __time: periodTime(periodOf(row)) }));
  const isDateAxis = timed.every((row) => row.__time !== null);
  const sorted = isDateAxis
    ? [...timed].sort((a, b) => (a.__time ?? 0) - (b.__time ?? 0) || a.__period.localeCompare(b.__period))
    : timed;
  const times = sorted.map((row) => row.__time).filter((t): t is number => t !== null);
  const minTime = isDateAxis && times.length ? Math.min(...times) : 0;
  const maxTime = isDateAxis && times.length ? Math.max(...times) : 0;
  const axis = isDateAxis ? calendarTicks(minTime, maxTime) : null;
  const valuesOn = (axisSide: "left" | "right") => [
    ...colored
      .filter((s) => s.axis === axisSide)
      .flatMap((s) =>
        sorted.map((row) => row[s.key]).filter((v): v is number => typeof v === "number"),
      ),
    // Reference levels (index=100, RSI 30/70, TRIN=1…) belong inside
    // the axis domain even when no observation reaches them.
    ...(referenceLines ?? [])
      .filter((r) => (r.axis ?? "left") === axisSide)
      .map((r) => r.value),
  ];
  const leftScale = scaleOf(valuesOn("left"));
  const rightScale = hasRight ? scaleOf(valuesOn("right")) : null;
  const crossesZero = leftScale.domain[0] < 0 && leftScale.domain[1] > 0;
  const latestOf = (key: string): { value: number; period: string; index: number } | null => {
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const value = sorted[i]?.[key];
      if (typeof value === "number") {
        return { value, period: sorted[i]?.__period ?? "", index: i };
      }
    }
    return null;
  };
  const fmtSeriesValue = (s: ChartSeries, value: number): string => {
    const unit = s.unit ?? (unitLabel === "%" ? "%" : undefined);
    if (unit === "%") {
      return s.signed === false ? `${fmtValue(value)}%` : fmtSigned(value, 2, "%");
    }
    return unit && unit !== unitLabel ? `${fmtValue(value)} ${unit}` : fmtValue(value);
  };
  const visibleBands = isDateAxis ? bandFractions(bands, minTime, maxTime) : [];
  const leftSeries = colored.filter((s) => s.axis === "left");
  const rightSeries = colored.filter((s) => s.axis === "right");
  const lastPeriod = sorted[sorted.length - 1]?.__period;
  const xPositions = sorted.map((row, i) =>
    isDateAxis && row.__time !== null && maxTime > minTime
      ? (row.__time - minTime) / (maxTime - minTime)
      : sorted.length > 1
        ? i / (sorted.length - 1)
        : 0,
  );
  const xTicks =
    isDateAxis && axis
      ? axis.ticks.map((tick) => ({
          pos: maxTime > minTime ? (tick - minTime) / (maxTime - minTime) : 0,
          label: axis.format(tick),
        }))
      : pickTickLabels(sorted.map((row) => String(row.x ?? row.__period))).map((label) => {
          const index = sorted.findIndex((row) => String(row.x ?? row.__period) === label);
          return { pos: xPositions[index] ?? 0, label };
        });
  const plotEndLabels: EndLabel[] = endLabels
    ? colored.flatMap((s) => {
        const latest = latestOf(s.key);
        if (!latest) return [];
        const name = (s.shortLabel ?? s.label).slice(0, 9);
        return [
          {
            text: `${name} ${fmtSeriesValue(s, latest.value)}`,
            color: s.color,
            axis: s.axis,
            value: latest.value,
            pos: xPositions[latest.index] ?? 1,
          },
        ];
      })
    : [];
  return (
    <figure className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <figcaption className="px-1">
        <span className="text-sm font-bold">
          {title} <span className="font-normal text-[var(--dim)]">({unitLabel})</span>
        </span>
        <span className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] leading-snug text-[var(--dim)]">
          {colored.map((s) => {
            const latest = latestOf(s.key);
            return (
              <span key={s.key} className="inline-flex items-center gap-1.5">
                <LegendSwatch color={s.color} dashed={s.dashed} />
                <span className="font-semibold text-[var(--text)]">{s.label}</span>
                {s.axis === "right" && <span>(오른쪽 축)</span>}
                {latest !== null && (
                  <span className="tnum font-mono">
                    {fmtSeriesValue(s, latest.value)}
                    {/* A series whose last observation predates the chart
                        end is dated, so stale and fresh values are never
                        compared as if simultaneous. */}
                    {isDateAxis && latest.period !== lastPeriod && (
                      <span className="nowrap"> ({latest.period})</span>
                    )}
                  </span>
                )}
              </span>
            );
          })}
          {visibleBands.length > 0 && <BandLegend />}
        </span>
      </figcaption>
      <div className="mt-2">
        <LinePlot
          height={height}
          xPositions={xPositions}
          xTicks={xTicks}
          leftScale={leftScale}
          rightScale={rightScale}
          zeroLine={crossesZero}
          bands={visibleBands}
          referenceLines={referenceLines}
          endLabels={plotEndLabels}
          leftAxisColor={hasRight && leftSeries.length === 1 ? leftSeries[0]?.color : undefined}
          rightAxisColor={hasRight && rightSeries.length === 1 ? rightSeries[0]?.color : undefined}
          leftAxisLabel={hasRight ? (leftUnitLabel ?? unitLabel) : undefined}
          rightAxisLabel={
            hasRight ? (rightUnitLabel ?? rightSeries[0]?.unit ?? "오른쪽 축") : undefined
          }
          ariaLabel={`${title} 차트`}
          series={colored.map((s) => ({
            color: s.color,
            dashed: s.dashed,
            width: 2,
            axis: s.axis,
            values: sorted.map((row) => {
              const value = row[s.key];
              return typeof value === "number" ? value : null;
            }),
            dotRadius: sorted.length <= 60 ? 2.2 : null,
          }))}
          tooltipFor={(index) => {
            const row = sorted[index];
            const shown = isDateAxis ? row?.__period : (row?.x ?? row?.__period);
            return {
              title: `기준 ${typeof shown === "string" ? shown : ""}${
                inBand(bands, row?.__time ?? null) ? " · 경기침체 구간" : ""
              }`,
              rows: colored.map((s) => {
                const value = row?.[s.key];
                return {
                  label: s.label,
                  value: typeof value === "number" ? fmtSeriesValue(s, value) : "—",
                  color: s.color,
                };
              }),
            };
          }}
        />
      </div>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        {note ?? "점은 실제 관측값이며, 선은 관측점을 직선으로 연결한 표시입니다. 보간값은 만들지 않고 결측 구간에서는 선을 끊습니다."}
        {isDateAxis && sorted[0] && sorted[sorted.length - 1] ? (
          <>
            {" "}
            표시 범위{" "}
            <span className="nowrap font-mono">
              {sorted[0].__period} ~ {sorted[sorted.length - 1]?.__period}
            </span>
            .
          </>
        ) : null}
        {visibleBands.length > 0 ? ` ${BAND_NOTE}` : ""}
        {hasRight
          ? " 이중축 차트입니다. 두 축의 눈금 간격은 임의로 맞춰져 있어 선이 겹치거나 교차하는 것 자체는 동행의 증거가 아닙니다. 각 선은 자기 쪽 축(같은 색 눈금)으로 읽으세요."
          : ""}
        {!crossesZero && leftScale.domain[0] > 0
          ? " 세로축은 0에서 시작하지 않고 관측 범위를 확대한 것입니다."
          : ""}
      </p>
    </figure>
  );
}

export interface YieldCurvePoint {
  maturity: string;
  years: number;
  value: number | null;
}

export function YieldCurveChart({
  title,
  current,
  ago1m,
  ago1y,
  currentDate,
  ago1mDate,
  ago1yDate,
}: {
  title: string;
  current: YieldCurvePoint[];
  ago1m: YieldCurvePoint[];
  ago1y: YieldCurvePoint[];
  currentDate: string | null;
  ago1mDate: string | null;
  ago1yDate: string | null;
}) {
  const rows = current.map((point, i) => ({
    years: point.years,
    maturity: point.maturity,
    now: point.value,
    ago1m: ago1m[i]?.value ?? null,
    ago1y: ago1y[i]?.value ?? null,
  }));
  const maturityByYears = new Map(rows.map((row) => [row.years, row.maturity]));
  const scale = scaleOf(
    rows.flatMap((row) => [row.now, row.ago1m, row.ago1y]).filter((v): v is number => v !== null),
  );
  const legend: { label: string; color: string; dashed?: boolean }[] = [
    { label: `최신 ${currentDate ?? "공통일 없음"}`, color: "var(--series-1)" },
    { label: `약 1개월 전 ${ago1mDate ?? "—"}`, color: "var(--series-2)", dashed: true },
    { label: `약 1년 전 ${ago1yDate ?? "—"}`, color: "var(--dim)", dashed: true },
  ];
  const logPos = (years: number) =>
    (Math.log(years) - Math.log(0.25)) / (Math.log(30) - Math.log(0.25));
  /* Practitioner curve readouts: the two watched spreads in bp, for
     each of the three common dates, computed only from observed
     points on that date (a missing leg leaves the spread blank). */
  const spreadBp = (longYears: number, shortYears: number, key: "now" | "ago1m" | "ago1y") => {
    const long = rows.find((r) => r.years === longYears)?.[key];
    const short = rows.find((r) => r.years === shortYears)?.[key];
    return typeof long === "number" && typeof short === "number"
      ? (long - short) * 100
      : null;
  };
  const spreadText = (longYears: number, shortYears: number, label: string) => {
    const now = spreadBp(longYears, shortYears, "now");
    if (now === null) return null;
    const m1 = spreadBp(longYears, shortYears, "ago1m");
    const y1 = spreadBp(longYears, shortYears, "ago1y");
    return (
      <span key={label} className="tnum font-mono">
        {label}{" "}
        <strong className="text-[var(--text)]">{fmtSigned(now, 0, "bp")}</strong>
        {now < 0 ? " (역전)" : ""}
        {m1 !== null ? ` · 1개월 전 ${fmtSigned(m1, 0, "bp")}` : ""}
        {y1 !== null ? ` · 1년 전 ${fmtSigned(y1, 0, "bp")}` : ""}
      </span>
    );
  };
  return (
    <figure className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <figcaption className="px-1">
        <span className="text-sm font-bold">
          {title} <span className="font-normal text-[var(--dim)]">(수익률 % · 만기 로그 간격)</span>
        </span>
        <span className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--dim)]">
          {legend.map((item) => (
            <span key={item.label} className="inline-flex items-center gap-1.5">
              <LegendSwatch color={item.color} dashed={item.dashed} />
              {item.label}
            </span>
          ))}
        </span>
        <span className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-[var(--dim)]">
          {spreadText(10, 2, "10년−2년")}
          {spreadText(10, 0.25, "10년−3개월")}
        </span>
      </figcaption>
      <div className="mt-2">
        <LinePlot
          height={240}
          xPositions={rows.map((row) => logPos(row.years))}
          xTicks={[0.25, 1, 2, 5, 10, 30].map((years) => ({
            pos: logPos(years),
            label: maturityByYears.get(years) ?? `${years}년`,
          }))}
          leftScale={scale}
          zeroLine={false}
          ariaLabel={`${title} 차트, 최신 ${currentDate ?? "공통일 없음"}`}
          series={[
            { color: "var(--series-1)", width: 2.4, axis: "left", values: rows.map((r) => r.now), dotRadius: 3 },
            { color: "var(--series-2)", dashed: true, width: 1.7, axis: "left", values: rows.map((r) => r.ago1m), dotRadius: 2.4 },
            { color: "var(--dim)", dashed: true, width: 1.7, axis: "left", values: rows.map((r) => r.ago1y), dotRadius: 2.4 },
          ]}
          tooltipFor={(index) => {
            const row = rows[index];
            const fmt = (value: number | null | undefined) =>
              typeof value === "number" ? `${fmtValue(value)}%` : "—";
            return {
              title: `만기 ${row?.maturity ?? ""}`,
              rows: [
                { label: `최신 (${currentDate ?? "—"})`, value: fmt(row?.now), color: "var(--series-1)" },
                { label: `약 1개월 전 (${ago1mDate ?? "—"})`, value: fmt(row?.ago1m), color: "var(--series-2)" },
                { label: `약 1년 전 (${ago1yDate ?? "—"})`, value: fmt(row?.ago1y), color: "var(--dim)" },
              ],
            };
          }}
        />
      </div>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        가로축은 만기를 로그 간격으로 배치해 단기 만기가 겹치지 않게 했습니다. 점은 각 만기의 실제 관측 수익률이며,
        세 곡선 모두 전 만기가 관측된 공통일만 사용합니다. 점 사이 선은 보간된 수익률이 아닙니다.
      </p>
    </figure>
  );
}
