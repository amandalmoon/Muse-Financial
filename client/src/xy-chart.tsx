// Shared XY plot frame for the frontier and payoff charts (chart
// expression stage 2). Both charts previously rendered a fixed
// 640-wide viewBox with no ticks or gridlines, so on phones the type
// shrank with the box and values could not be read off the axes.
// This frame renders at measured pixel width (constant type size,
// like LinePlot and PriceChart), rounds both axes to 1/2/5 ticks via
// the shared scaleOf, draws gridlines, axis titles with units, a
// stronger zero line where the domain crosses zero, and a crosshair
// with pointer + keyboard (arrow/Home/End) readout support. Series,
// markers and annotations are supplied by each chart as children
// receiving the geometry; children are clipped to the plot area so
// extended lines (capital allocation line, payoff tails) never spill
// over the axes.
import {
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  axisWidth,
  fmtAxisValue,
  scaleOf,
  useElementWidth,
  type ChartScale,
} from "./components";

export interface XyGeometry {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  xScale: ChartScale;
  yScale: ChartScale;
  sx: (x: number) => number;
  sy: (y: number) => number;
  activeX: number | null;
}

export function xyPath(
  points: { x: number; y: number }[],
  sx: (x: number) => number,
  sy: (y: number) => number,
): string {
  return points
    .map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`)
    .join(" ");
}

export function XyPlot({
  height = 280,
  xValues,
  yValues,
  xIncludeZero = false,
  yIncludeZero = false,
  xLabel,
  yLabel,
  formatX,
  formatY,
  ariaLabel,
  hoverXs,
  onHover,
  children,
}: {
  height?: number;
  xValues: number[];
  yValues: number[];
  xIncludeZero?: boolean;
  yIncludeZero?: boolean;
  xLabel: string;
  yLabel: string;
  formatX?: (value: number, scale: ChartScale) => string;
  formatY?: (value: number, scale: ChartScale) => string;
  ariaLabel: string;
  /** Snap points for the crosshair; omit for a continuous crosshair. */
  hoverXs?: number[];
  onHover?: (x: number | null) => void;
  children: (geometry: XyGeometry) => ReactNode;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(360);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [activeX, setActiveX] = useState<number | null>(null);
  const clipId = useId().replace(/[^a-zA-Z0-9]/g, "");

  const xScale = scaleOf(xValues, 6, xIncludeZero);
  const yScale = scaleOf(yValues, 6, yIncludeZero);
  const left = axisWidth(yScale) + 16;
  const right = width - 14;
  const top = 10;
  const bottom = height - 44;
  const [xLo, xHi] = xScale.domain;
  const [yLo, yHi] = yScale.domain;
  const sx = (x: number) => left + ((x - xLo) / (xHi - xLo)) * (right - left);
  const sy = (y: number) => bottom - ((y - yLo) / (yHi - yLo)) * (bottom - top);
  const fmtX = formatX ?? ((v: number, s: ChartScale) => fmtAxisValue(v, s));
  const fmtY = formatY ?? ((v: number, s: ChartScale) => fmtAxisValue(v, s));

  const snap = (x: number): number => {
    const clamped = Math.min(Math.max(x, xLo), xHi);
    if (!hoverXs || hoverXs.length === 0) return clamped;
    let best = hoverXs[0] ?? clamped;
    for (const candidate of hoverXs) {
      if (Math.abs(candidate - clamped) < Math.abs(best - clamped)) best = candidate;
    }
    return best;
  };
  const setHover = (x: number | null) => {
    setActiveX(x);
    onHover?.(x);
  };
  const onPointer = (event: ReactPointerEvent) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const px = ((event.clientX - rect.left) / rect.width) * width;
    setHover(snap(xLo + ((px - left) / (right - left)) * (xHi - xLo)));
  };

  // Drop x tick labels that would collide at this width (mobile),
  // keeping the first and last so the domain stays readable.
  const shownXTicks: number[] = [];
  for (const tick of xScale.ticks) {
    const lastKept = shownXTicks[shownXTicks.length - 1];
    if (lastKept === undefined || sx(tick) - sx(lastKept) >= 44) {
      shownXTicks.push(tick);
    }
  }
  const lastTick = xScale.ticks[xScale.ticks.length - 1];
  if (lastTick !== undefined && shownXTicks[shownXTicks.length - 1] !== lastTick) {
    // Keep the domain end readable: replace a too-close predecessor.
    const prevKept = shownXTicks[shownXTicks.length - 1];
    if (prevKept !== undefined && sx(lastTick) - sx(prevKept) < 44 && shownXTicks.length > 1) {
      shownXTicks.pop();
    }
    shownXTicks.push(lastTick);
  }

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
        onPointerLeave={() => setHover(null)}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const sorted = hoverXs && hoverXs.length > 0
            ? [...hoverXs].sort((a, b) => a - b)
            : null;
          if (event.key === "Home") {
            setHover(sorted ? (sorted[0] ?? xLo) : xLo);
            return;
          }
          if (event.key === "End") {
            setHover(sorted ? (sorted[sorted.length - 1] ?? xHi) : xHi);
            return;
          }
          const delta = event.key === "ArrowRight" ? 1 : -1;
          if (sorted) {
            const current = activeX === null
              ? sorted.length - 1
              : sorted.reduce(
                  (best, v, i) =>
                    Math.abs(v - activeX) < Math.abs((sorted[best] ?? v) - activeX) ? i : best,
                  0,
                );
            const next = Math.min(Math.max(current + delta, 0), sorted.length - 1);
            setHover(sorted[next] ?? null);
          } else {
            const step = (xHi - xLo) / 60;
            setHover(snap((activeX ?? xHi) + delta * step));
          }
        }}
        onBlur={() => setHover(null)}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={left} y={top} width={Math.max(0, right - left)} height={Math.max(0, bottom - top)} />
          </clipPath>
        </defs>
        {/* Gridlines + tick labels on both axes */}
        {yScale.ticks.map((tick) => (
          <g key={`y-${tick}`}>
            <line
              x1={left} x2={right} y1={sy(tick)} y2={sy(tick)}
              stroke="var(--chart-grid)" strokeWidth={1}
            />
            <text
              x={left - 6} y={sy(tick)} textAnchor="end" dominantBaseline="middle"
              fontSize={11} fill="var(--dim)" fontFamily="var(--font-mono)"
            >
              {fmtY(tick, yScale)}
            </text>
          </g>
        ))}
        {xScale.ticks.map((tick) => (
          <line
            key={`x-${tick}`}
            x1={sx(tick)} x2={sx(tick)} y1={top} y2={bottom}
            stroke="var(--chart-grid)" strokeWidth={1}
          />
        ))}
        {shownXTicks.map((tick, i) => (
          <text
            key={`xl-${tick}`}
            x={sx(tick)} y={bottom + 16}
            textAnchor={i === 0 ? "start" : i === shownXTicks.length - 1 ? "end" : "middle"}
            fontSize={11} fill="var(--dim)" fontFamily="var(--font-mono)"
          >
            {fmtX(tick, xScale)}
          </text>
        ))}
        {/* Zero lines where the domain crosses zero */}
        {yLo < 0 && yHi > 0 && (
          <line
            x1={left} x2={right} y1={sy(0)} y2={sy(0)}
            stroke="var(--chart-zero)" strokeWidth={1.2}
          />
        )}
        {xLo < 0 && xHi > 0 && (
          <line
            x1={sx(0)} x2={sx(0)} y1={top} y2={bottom}
            stroke="var(--chart-zero)" strokeWidth={1.2}
          />
        )}
        {/* Axis lines + titles with units */}
        <line x1={left} x2={right} y1={bottom} y2={bottom} stroke="var(--border-strong)" strokeWidth={1} />
        <line x1={left} x2={left} y1={top} y2={bottom} stroke="var(--border-strong)" strokeWidth={1} />
        <text
          x={(left + right) / 2} y={height - 6} textAnchor="middle"
          fontSize={11.5} fontWeight={700} fill="var(--dim)"
        >
          {xLabel}
        </text>
        <text
          x={12} y={(top + bottom) / 2} textAnchor="middle"
          transform={`rotate(-90 12 ${(top + bottom) / 2})`}
          fontSize={11.5} fontWeight={700} fill="var(--dim)"
        >
          {yLabel}
        </text>
        {activeX !== null && (
          <line
            x1={sx(activeX)} x2={sx(activeX)} y1={top} y2={bottom}
            stroke="var(--chart-zero)" strokeWidth={1} strokeDasharray="3 3"
          />
        )}
        <g clipPath={`url(#${clipId})`}>
          {children({ width, height, left, right, top, bottom, xScale, yScale, sx, sy, activeX })}
        </g>
      </svg>
    </div>
  );
}
