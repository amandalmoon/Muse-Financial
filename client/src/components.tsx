import { useEffect, useRef, useState, type ReactNode } from "react";
import {
CartesianGrid,
Line,
LineChart,
ReferenceDot,
ReferenceLine,
ResponsiveContainer,
Tooltip,
XAxis,
YAxis,
} from "recharts";
import {
CATEGORY_LABELS,
POLICY_KIND_LABELS,
VERIFICATION_LABELS,
fmtDateOnly,
fmtEventTime,
fmtKst,
fmtNumber,
fmtSigned,
indicatorHeadline,
isStale,
relativeTime,
type Indicator,
type NewsItem,
type PolicyEvent,
type Quote,
} from "./lib";

/* Editorial section head: heavy rule above, compact title, meta at right. */
export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mt-8 mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t-2 border-[var(--text)] pt-2">
      <h2 className="text-[15px] font-bold tracking-tight">
        <span aria-hidden className="mr-2 inline-block h-2.5 w-2.5 bg-[var(--bronze)] align-baseline" />
        {children}
      </h2>
      {right}
    </div>
  );
}

export function Chip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={
        active
          ? "border border-[var(--text)] bg-[var(--text)] px-3 py-1 text-[13px] font-bold text-[var(--bg)]"
          : "border border-[var(--border-strong)] bg-transparent px-3 py-1 text-[13px] font-medium text-[var(--dim)] hover:border-[var(--text)] hover:text-[var(--text)]"
      }
    >
      {label}
    </button>
  );
}

/* Direction is never color-only: arrow glyph + signed label always present. */
export function DeltaText({
  value,
  label,
  tone = "neutral",
}: {
  value: number | null;
  label: string;
  tone?: "neutral" | "market";
}) {
  if (value === null || !label) return <span className="text-[var(--dim)]">{label || "—"}</span>;
  // Economic indicators are not coloured as good/bad. Only traded-price
  // direction uses the market up/down palette, and always with arrow+sign.
  const color =
    tone === "market"
      ? value > 0
        ? "var(--up)"
        : value < 0
          ? "var(--down)"
          : "var(--dim)"
      : "var(--text)";
  const arrow = value > 0 ? "▲" : value < 0 ? "▼" : "■";
  return (
    <span style={{ color }} className="tnum font-semibold">
      <span aria-hidden className="text-[10px]">{arrow}</span> {label}
    </span>
  );
}

/* Measured-width hook for hand-drawn SVG charts (sparkline, waterfall):
   rendering at real pixel width keeps type at a constant readable size
   and markers undistorted at every viewport. */
function useElementWidth<T extends HTMLElement>(fallback = 320) {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setWidth(Math.max(120, Math.floor(el.clientWidth)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

/* Trend glyph: x is proportional to elapsed time (never to row index, so
   unequal observation gaps are not drawn as equal), large gaps break the
   line, and the latest observation carries the only filled marker. */
export function Sparkline({
  points,
  up,
  tone = "neutral",
  label,
}: {
  points: { date: string; value: number }[];
  up: boolean | null;
  tone?: "neutral" | "market";
  label?: string;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(160);
  if (points.length < 2) return <div className="h-8" aria-hidden />;
  const values = points.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || Math.abs(max) * 0.01 || 1;
  const height = 32;
  const padX = 3;
  const padY = 4;
  const stroke =
    tone === "market" && up !== null ? (up ? "var(--up)" : "var(--down)") : "var(--series-1)";
  const times = points.map((p) => new Date(`${p.date}T00:00:00Z`).getTime());
  const t0 = times[0] ?? 0;
  const t1 = times[times.length - 1] ?? t0 + 1;
  const x = (i: number) =>
    t1 > t0 ? padX + (((times[i] ?? t0) - t0) / (t1 - t0)) * (width - padX * 2) : width / 2;
  const y = (value: number) => height - padY - ((value - min) / range) * (height - padY * 2);
  const gaps = times.slice(1).map((t, i) => t - (times[i] ?? t)).sort((a, b) => a - b);
  const medianGap = gaps[Math.floor(gaps.length / 2)] ?? 0;
  const segments: string[] = [];
  let current: string[] = [];
  points.forEach((p, i) => {
    if (
      i > 0 &&
      medianGap > 0 &&
      (times[i] ?? 0) - (times[i - 1] ?? 0) > Math.max(medianGap * 1.8, medianGap + 3 * 86_400_000)
    ) {
      if (current.length > 1) segments.push(current.join(" "));
      current = [];
    }
    current.push(`${x(i).toFixed(1)},${y(p.value).toFixed(1)}`);
  });
  if (current.length > 1) segments.push(current.join(" "));
  const last = points[points.length - 1];
  const showDots = points.length <= 24;
  return (
    <div ref={ref}>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="block h-8 w-full"
        role="img"
        aria-label={`${label ?? "관측값 추이"}: ${points[0]?.date ?? ""}부터 ${last?.date ?? ""}까지 실제 관측 ${points.length}개, 최소 ${fmtNumber(min)}, 최대 ${fmtNumber(max)}. 가로축은 시간 비례, 큰 시간 간격에서는 선을 끊습니다.`}
      >
        {min < 0 && max > 0 && (
          <line x1={0} x2={width} y1={y(0)} y2={y(0)} stroke="var(--chart-zero)" strokeWidth="1" strokeDasharray="2 3" />
        )}
        {segments.map((segment, i) => (
          <polyline
            key={i}
            points={segment}
            fill="none"
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {showDots &&
          points.slice(0, -1).map((point, i) => (
            <circle
              key={`${point.date}-${i}`}
              cx={x(i)}
              cy={y(point.value)}
              r="1.8"
              fill="var(--surface)"
              stroke={stroke}
              strokeWidth="1"
            />
          ))}
        {last && (
          <circle cx={x(points.length - 1)} cy={y(last.value)} r="2.6" fill={stroke} stroke="var(--surface)" strokeWidth="1.2" />
        )}
      </svg>
    </div>
  );
}

const cellClass = (selected?: boolean) =>
  `border bg-[var(--surface)] px-3 py-2.5 text-left ${
    selected ? "border-[var(--accent)] shadow-[inset_0_0_0_1px_var(--accent)]" : "border-[var(--border)]"
  }`;

export function IndicatorCard({
  ind,
  onSelect,
  selected,
}: {
  ind: Indicator;
  onSelect?: (ind: Indicator) => void;
  selected?: boolean;
}) {
  const head = indicatorHeadline(ind);
  const stale = isStale(ind);
  const body = (
    <>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-bold leading-snug">{ind.titleKo}</h3>
        <span className="shrink-0 font-mono text-[10px] tracking-wide text-[var(--dim)]">
          {selected ? "선택됨 · " : ""}{ind.seriesId}
        </span>
      </div>
      <p className="tnum mt-1 font-mono text-[17px] font-semibold leading-tight">{head.main}</p>
      <p className="mt-0.5 text-[11px] leading-snug text-[var(--dim)]">{head.sub}</p>
      <div className="mt-1">
        <Sparkline points={ind.spark} up={head.delta === null ? null : head.delta >= 0} label={`${ind.titleKo} 실제 관측값`} />
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs">
        <DeltaText value={head.delta} label={head.deltaLabel} />
      </div>
      <p className="mt-1 border-t border-[var(--border)] pt-1 text-[11px] leading-snug text-[var(--dim)]">
        기준 <span className="nowrap font-mono">{ind.latestPeriod ?? "—"}</span> · {ind.frequency === "daily" ? "일별" : ind.frequency === "weekly" ? "주간" : ind.frequency === "quarterly" ? "분기" : "월간"}
        {ind.seasonal === "SA" ? " · 계절조정" : ind.seasonal === "NSA" ? " · 계절조정 안 함" : ""}
        {stale && ind.latestValue !== null ? " · 오래된 데이터" : ""}
        {ind.latestValue === null ? " · 미수집" : ""}
      </p>
    </>
  );
  if (!onSelect) return <article className={cellClass(selected)}>{body}</article>;
  return (
    <button type="button" onClick={() => onSelect(ind)} className={`${cellClass(selected)} w-full`} aria-label={`${ind.titleKo} 차트 보기`} aria-pressed={selected}>
      {body}
    </button>
  );
}

export function QuoteCard({ quote, onSelect, selected }: { quote: Quote; onSelect?: (q: Quote) => void; selected?: boolean }) {
  const history = quote.history.map((h) => ({ date: h.date, value: h.close }));
  const body = (
    <>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-bold leading-snug">{quote.labelKo}</h3>
        <span className="shrink-0 font-mono text-[10px] tracking-wide text-[var(--dim)]">
          {selected ? "선택됨 · " : ""}{quote.symbol}
        </span>
      </div>
      {quote.price !== null ? (
        <>
          <p className="tnum mt-1 font-mono text-[17px] font-semibold leading-tight">
            {fmtNumber(quote.price, quote.price >= 1000 ? 0 : 2)}
            {quote.currency ? <span className="ml-1 text-[11px] font-normal text-[var(--dim)]">{quote.currency}</span> : null}
          </p>
          <p className="mt-0.5 text-xs">
            <DeltaText
              tone="market"
              value={quote.changePercent}
              label={
                quote.changePercent !== null
                  ? `${fmtSigned(quote.change, 2)} (${fmtSigned(quote.changePercent, 2, "%")})`
                  : "전일 대비 정보 없음"
              }
            />
          </p>
          <div className="mt-1">
            <Sparkline points={history.slice(-60)} up={(quote.changePercent ?? 0) >= 0} tone="market" label={`${quote.labelKo} 종가 이력`} />
          </div>
          <p className="mt-1 border-t border-[var(--border)] pt-1 text-[11px] leading-snug text-[var(--dim)]">
            {quote.source === "finnhub" ? "Finnhub · " : quote.source === "finance" ? "Muse finance · " : ""}
            {quote.marketStatus ? `장 상태 ${quote.marketStatus} · ` : ""}
            기준 {quote.asOf ? fmtKst(quote.asOf) : "시각 미제공"} (한국 시간)
            {quote.dayLow !== null && quote.dayHigh !== null
              ? ` · 당일 ${fmtNumber(quote.dayLow, 2)}~${fmtNumber(quote.dayHigh, 2)}`
              : ""}
            {quote.prevClose !== null ? ` · 전일 종가 ${fmtNumber(quote.prevClose, 2)}` : ""}
          </p>
        </>
      ) : (
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
          시세를 가져오지 못했습니다.{quote.lastError ? ` (${quote.lastError})` : ""}
        </p>
      )}
    </>
  );
  if (!onSelect) return <article className={cellClass(selected)}>{body}</article>;
  return (
    <button type="button" onClick={() => onSelect(quote)} className={`${cellClass(selected)} w-full`} aria-label={`${quote.labelKo} 차트 보기`} aria-pressed={selected}>
      {body}
    </button>
  );
}

/* Dark terminal band: the four index-tracking ETFs as one dense strip.
   Prices are ETF prices, never index levels — the label says so. */
export function MarketStrip({
  quotes,
  onSelect,
  selectedSymbol,
}: {
  quotes: Quote[];
  onSelect?: (q: Quote) => void;
  selectedSymbol?: string;
}) {
  const order = ["SPY", "QQQ", "DIA", "IWM"];
  const shortLabel: Record<string, string> = {
    SPY: "S&P 500 추종",
    QQQ: "나스닥 100 추종",
    DIA: "다우존스 추종",
    IWM: "러셀 2000 추종",
  };
  const sorted = [...quotes].sort((a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol));
  return (
    <section
      aria-label="주요 지수 추종 ETF"
      className="border border-[var(--terminal-border)] bg-[var(--terminal-bg)] text-[var(--terminal-text)]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-[var(--terminal-border)] px-3 py-1.5">
        <span className="text-[11px] font-bold tracking-wide text-[var(--terminal-dim)]">
          지수 추종 ETF 가격 <span className="font-medium">(지수 수준 아님)</span>
        </span>
        <span className="text-[11px] text-[var(--terminal-dim)]">
          {sorted[0]?.marketStatus ? `장 상태 ${sorted[0].marketStatus} · ` : ""}
          기준 <span className="nowrap font-mono">{sorted[0]?.asOf ? `${fmtKst(sorted[0].asOf)} 한국 시간` : "시각 미제공"}</span> · Finnhub
        </span>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4">
        {sorted.map((q, i) => {
          const up = (q.changePercent ?? 0) >= 0;
          const selected = selectedSymbol === q.symbol;
          const inner = (
            <>
              <span className="flex items-baseline justify-between gap-2">
                <span className="text-[12px] font-bold leading-tight">
                  <span className="sm:hidden">{shortLabel[q.symbol] ?? q.labelKo}</span>
                  <span className="max-sm:hidden">{q.labelKo}</span>
                </span>
                <span className="font-mono text-[10px] text-[var(--terminal-dim)]">
                  {selected ? "선택됨 · " : ""}{q.symbol}
                </span>
              </span>
              {q.price !== null ? (
                <>
                  <span className="tnum mt-1 block font-mono text-[20px] font-semibold leading-none sm:text-[22px]">
                    {fmtNumber(q.price, 2)}
                    <span className="ml-1 text-[11px] font-normal text-[var(--terminal-dim)]">{q.currency ?? "USD"}</span>
                  </span>
                  <span
                    className="tnum mt-1.5 block font-mono text-[12px] font-semibold"
                    style={{ color: q.changePercent === null ? "var(--terminal-dim)" : up ? "#5fb49c" : "#d98a84" }}
                  >
                    {q.changePercent !== null ? (
                      <>
                        <span aria-hidden className="text-[9px]">{up ? "▲" : "▼"}</span>{" "}
                        {fmtSigned(q.change, 2)} ({fmtSigned(q.changePercent, 2, "%")})
                      </>
                    ) : (
                      "전일 대비 정보 없음"
                    )}
                  </span>
                  <span className="mt-1 hidden font-mono text-[10px] text-[var(--terminal-dim)] sm:block">
                    {q.dayLow !== null && q.dayHigh !== null ? `당일 ${fmtNumber(q.dayLow, 2)}–${fmtNumber(q.dayHigh, 2)}` : ""}
                    {q.prevClose !== null ? ` · 전일 종가 ${fmtNumber(q.prevClose, 2)}` : ""}
                  </span>
                </>
              ) : (
                <span className="mt-2 block text-xs leading-relaxed text-[var(--terminal-dim)]">
                  시세를 가져오지 못했습니다.{q.lastError ? ` (${q.lastError})` : ""}
                </span>
              )}
            </>
          );
          const cls = `block px-3 py-2 text-left sm:py-2.5 ${i > 0 ? "border-l border-[var(--terminal-border)]" : ""} ${
            i >= 2 ? "max-lg:border-t max-lg:border-[var(--terminal-border)]" : ""
          } ${i === 2 ? "max-lg:border-l-0" : ""} ${
            selected ? "bg-white/10 shadow-[inset_0_0_0_2px_var(--bronze)]" : ""
          }`;
          return onSelect ? (
            <button
              key={q.symbol}
              type="button"
              onClick={() => onSelect(q)}
              className={cls}
              aria-label={`${q.labelKo} 차트 보기${selected ? " (현재 선택됨)" : ""}`}
              aria-pressed={selected}
            >
              {inner}
            </button>
          ) : (
            <article key={q.symbol} className={cls}>{inner}</article>
          );
        })}
      </div>
    </section>
  );
}

/* Sector heatmap: equal-area tiles, colour intensity = |daily change|
   against the day's largest move. The legend gradient uses the exact
   same colour mixes as the tiles, and sign is always shown as text. */
export function SectorHeatmap({
  sectors,
  onSelect,
  selectedSymbol,
}: {
  sectors: Quote[];
  onSelect?: (q: Quote) => void;
  selectedSymbol?: string;
}) {
  const maxAbs = Math.max(...sectors.map((s) => Math.abs(s.changePercent ?? 0)), 0.5);
  const tileBg = (pct: number | null) => {
    if (pct === null) return "var(--surface-alt)";
    const intensity = Math.min(Math.abs(pct) / maxAbs, 1);
    const mix = Math.round(10 + intensity * 64);
    return pct >= 0
      ? `color-mix(in srgb, var(--positive) ${mix}%, var(--surface))`
      : `color-mix(in srgb, var(--negative) ${mix}%, var(--surface))`;
  };
  return (
    <figure>
      <figcaption className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] leading-snug text-[var(--dim)]">
        <span>
          <strong className="text-[var(--text)]">면적 기준</strong> 모든 타일 동일 (시가총액 가중 아님)
        </span>
        <span
          className="inline-flex items-center gap-1.5"
          role="img"
          aria-label={`색상 범례: 하락 ${fmtNumber(maxAbs, 2)}퍼센트에서 상승 ${fmtNumber(maxAbs, 2)}퍼센트까지, 색이 진할수록 등락 폭이 큼`}
        >
          <span className="tnum font-mono">▼ {fmtSigned(-maxAbs, 2, "%")}</span>
          <span
            aria-hidden
            className="inline-block h-2.5 w-28 border border-[var(--border)]"
            style={{
              background: `linear-gradient(90deg, ${tileBg(-maxAbs)}, ${tileBg(0)}, ${tileBg(maxAbs)})`,
            }}
          />
          <span className="tnum font-mono">▲ {fmtSigned(maxAbs, 2, "%")}</span>
        </span>
        <span>색 농도 = 당일 등락률 절대값 (가장 큰 변동 기준)</span>
      </figcaption>
      <div
        className="grid grid-cols-3 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-4 lg:grid-cols-6"
        role="group"
        aria-label="업종 ETF 히트맵"
      >
        {sectors.map((q) => {
          const pct = q.changePercent;
          const intensity = pct === null ? 0 : Math.min(Math.abs(pct) / maxAbs, 1);
          const strong = intensity > 0.52;
          const name = q.labelKo.replace(/\s*\([A-Z]+\)\s*$/, "");
          const inner = (
            <>
              <span className="flex items-baseline justify-between gap-1.5">
                <span className="min-w-0 text-[12px] font-bold leading-tight">{name}</span>
                <span className="shrink-0 font-mono text-[10px] opacity-75">
                  {selectedSymbol === q.symbol ? "선택됨 · " : ""}
                  {q.symbol}
                </span>
              </span>
              <span className="tnum mt-2 block font-mono text-[16px] font-semibold leading-none">
                {pct !== null ? (
                  <>
                    <span aria-hidden className="text-[9px]">{pct >= 0 ? "▲" : "▼"}</span>{" "}
                    {fmtSigned(pct, 2, "%")}
                  </>
                ) : (
                  "—"
                )}
              </span>
              <span className="tnum mt-1.5 block font-mono text-[10px] leading-none opacity-75">
                {q.price !== null ? fmtNumber(q.price, 2) : "시세 없음"}
              </span>
            </>
          );
          const cls = `block min-h-[74px] px-2.5 py-2.5 text-left ${
            selectedSymbol === q.symbol ? "shadow-[inset_0_0_0_2px_var(--text)]" : ""
          }`;
          const style = { background: tileBg(pct), color: strong ? "#fdf8ec" : "var(--text)" };
          return onSelect ? (
            <button
              key={q.symbol}
              type="button"
              onClick={() => onSelect(q)}
              className={cls}
              style={style}
              aria-label={`${q.labelKo} 차트 보기${selectedSymbol === q.symbol ? " (현재 선택됨)" : ""}`}
              aria-pressed={selectedSymbol === q.symbol}
            >
              {inner}
            </button>
          ) : (
            <article key={q.symbol} className={cls} style={style}>
              {inner}
            </article>
          );
        })}
      </div>
    </figure>
  );
}

export function VerificationBadge({ level }: { level: string }) {
  const meta = VERIFICATION_LABELS[level] ?? { label: level, description: "" };
  const fg =
    level === "PRIMARY_VERIFIED"
      ? "var(--ok)"
      : level === "INDEPENDENTLY_CORROBORATED"
        ? "var(--accent)"
        : level === "CONFLICT" || level === "UNVERIFIED"
          ? "var(--bad)"
          : "var(--warn)";
  return (
    <span
      className="border px-1.5 py-px text-[10px] font-bold tracking-wide"
      style={{ borderColor: fg, color: fg }}
      title={meta.description}
    >
      {meta.label}
    </span>
  );
}

export function ImportanceDots({ value, showLabel = true }: { value: number; showLabel?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1" title={`편집 중요도 ${value}/5 (높을수록 우선 보도)`}>
      <span className="inline-flex items-end gap-[2px]" role="img" aria-label={`중요도 ${value}/5`}>
        {[1, 2, 3, 4, 5].map((i) => (
          <span
            key={i}
            aria-hidden
            className="inline-block w-[3px]"
            style={{ height: 4 + i * 2, background: i <= value ? "var(--bronze)" : "var(--border)" }}
          />
        ))}
      </span>
      {showLabel && <span className="nowrap text-[11px] font-semibold">중요도 {value}/5</span>}
    </span>
  );
}

function NewsMeta({ item, onToggleBookmark }: { item: NewsItem; onToggleBookmark: (item: NewsItem) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--dim)]">
      <span className="font-bold tracking-wide text-[var(--accent)]">{CATEGORY_LABELS[item.category] ?? item.category}</span>
      <VerificationBadge level={item.verificationLevel} />
      <ImportanceDots value={item.importance} />
      <span>
        <span className="nowrap">{item.eventTime ? `사건 ${fmtEventTime(item.eventTime)}` : `갱신 ${relativeTime(item.updatedAt)}`}</span>
        {" · "}<span className="nowrap">출처 {item.sourceCount}곳</span>
        {item.read ? " · 읽음" : ""}
      </span>
      <button
        type="button"
        onClick={() => onToggleBookmark(item)}
        aria-pressed={item.bookmarked}
        aria-label={item.bookmarked ? `${item.titleKo} 북마크 해제` : `${item.titleKo} 북마크`}
        title={item.bookmarked ? "북마크 해제" : "북마크"}
        className="ml-auto inline-flex min-w-11 items-center justify-center gap-1 border px-2 py-0.5 text-[12px] font-bold"
        style={
          item.bookmarked
            ? { background: "var(--accent)", color: "var(--on-accent)", borderColor: "var(--accent)" }
            : { borderColor: "var(--border-strong)", color: "var(--dim)" }
        }
      >
        <span aria-hidden>{item.bookmarked ? "★" : "☆"}</span>
        <span>{item.bookmarked ? "저장됨" : "저장"}</span>
      </button>
    </div>
  );
}

/* variant: lead = front-page lead story, standard = column story,
   compact = headline list row, list = compressed archive row. */
export function NewsCard({
  item,
  onOpen,
  onToggleBookmark,
  variant = "standard",
  evidence,
}: {
  item: NewsItem;
  onOpen: (item: NewsItem) => void;
  onToggleBookmark: (item: NewsItem) => void;
  variant?: "lead" | "standard" | "compact" | "list";
  evidence?: ReactNode;
}) {
  if (variant === "compact" || variant === "list") {
    return (
      <article className={`border-b border-[var(--border)] py-2.5 ${item.read ? "opacity-70" : ""}`}>
        <NewsMeta item={item} onToggleBookmark={onToggleBookmark} />
        <button type="button" onClick={() => onOpen(item)} className="mt-1 block w-full text-left" aria-label={`${item.titleKo} 상세 보기`}>
          <h3 className="headline text-[15px] font-bold leading-snug">{item.titleKo}</h3>
          {variant === "list" && (
            <span className="mt-1 block text-[11px] leading-relaxed text-[var(--dim)]">
              사건 <span className="nowrap">{item.eventTime ? fmtEventTime(item.eventTime) : "시각 미확인"}</span>
              {" · "}최초 게시 <span className="nowrap">{fmtKst(item.firstSeenAt)}</span>
              {" · "}최근 갱신 <span className="nowrap">{fmtKst(item.updatedAt)}</span> (한국 시간)
            </span>
          )}
        </button>
        {evidence}
      </article>
    );
  }
  if (variant === "lead") {
    return (
      <article className={item.read ? "opacity-85" : ""}>
        <NewsMeta item={item} onToggleBookmark={onToggleBookmark} />
        <button type="button" onClick={() => onOpen(item)} className="mt-2 block w-full text-left" aria-label={`${item.titleKo} 상세 보기`}>
          <h3 className="headline text-[28px] font-black leading-[1.22] sm:text-[38px]">{item.titleKo}</h3>
          <p className="mt-3 line-clamp-4 text-[15px] leading-[1.75] text-[var(--dim)] sm:text-base">{item.summaryKo}</p>
          {item.whatChanged && (
            <span className="mt-3 block border-l-[3px] border-[var(--bronze)] bg-[var(--surface)] px-3 py-2 text-sm leading-relaxed">
              <strong>달라진 점</strong> <span className="line-clamp-2">{item.whatChanged}</span>
            </span>
          )}
          <span className="mt-3 inline-block border-b-2 border-[var(--bronze)] pb-0.5 text-[13px] font-bold">
            핵심 사실·배경·원문 보기
          </span>
        </button>
        {evidence}
      </article>
    );
  }
  return (
    <article className={`border-t border-[var(--border)] py-3 ${item.read ? "opacity-75" : ""}`}>
      <NewsMeta item={item} onToggleBookmark={onToggleBookmark} />
      <button type="button" onClick={() => onOpen(item)} className="mt-1.5 block w-full text-left" aria-label={`${item.titleKo} 상세 보기`}>
        <h3 className="headline text-[18px] font-bold leading-snug">{item.titleKo}</h3>
        <p className="mt-1.5 line-clamp-3 text-sm leading-[1.7] text-[var(--dim)]">{item.summaryKo}</p>
      </button>
      {evidence}
    </article>
  );
}

export function PolicyRow({ event }: { event: PolicyEvent }) {
  const process = [
    event.publishedAt ? `발표·게재 ${fmtDateOnly(event.publishedAt)}` : null,
    event.commentCloseDate ? `의견 제출 마감 ${event.commentCloseDate}` : null,
    event.effectiveDate ? `발효 ${event.effectiveDate}` : null,
  ].filter((v): v is string => v !== null);
  return (
    <li className="px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--dim)]">
        <span className="border border-[var(--border-strong)] px-1.5 py-px font-bold text-[var(--text)]">
          {POLICY_KIND_LABELS[event.kind] ?? event.kind}
        </span>
        <span className="nowrap font-mono text-[11px]">{fmtDateOnly(event.publishedAt)}</span>
        {event.agency && <span>{event.agency}</span>}
      </div>
      <a
        href={event.url}
        target="_blank"
        rel="noreferrer"
        className="mt-1 block text-sm font-bold leading-snug text-[var(--text)] underline-offset-2 hover:underline"
      >
        {event.title}
      </a>
      {event.summary && <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--dim)]">{event.summary}</p>}
      {process.length > 0 && (
        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
          <strong className="text-[var(--text)]">진행 단계</strong> {process.join(" → ")} · 원문 링크에서 후속 문서 확인
        </p>
      )}
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* Chart system shared by both design modes.                           */
/* One palette, one nice-tick scale, one date-tick rule, one number    */
/* format — so every chart reads the same way. Presentation only:      */
/* values, domains' data and calculations are never altered, only      */
/* axis bounds are rounded outward to readable ticks.                  */
/* ------------------------------------------------------------------ */

const SERIES_TOKENS = [
  "var(--series-1)",
  "var(--series-2)",
  "var(--series-3)",
  "var(--series-4)",
  "var(--series-5)",
  "var(--series-6)",
];

function seriesColor(index: number): string {
  return SERIES_TOKENS[index % SERIES_TOKENS.length] ?? "var(--accent)";
}

const tooltipStyle = {
  background: "var(--surface)",
  border: "1px solid var(--border-strong)",
  borderRadius: 2,
  boxShadow: "0 4px 14px rgb(0 0 0 / 0.14)",
  fontSize: 12,
  color: "var(--text)",
  fontFamily: "var(--font-mono)",
  padding: "7px 10px",
} as const;

const axisTick = {
  fontSize: 11,
  fill: "var(--dim)",
  fontFamily: "var(--font-mono)",
} as const;

interface ChartScale {
  domain: [number, number];
  ticks: number[];
  step: number;
}

/* Round axis bounds outward to 1/2/5×10^n ticks so labels are always
   clean numbers (…4.0, 4.5, 5.0…) instead of data-extreme artefacts. */
export function niceScale(min: number, max: number, tickCount = 5, includeZero = false): ChartScale {
  let lo = Number.isFinite(min) ? min : 0;
  let hi = Number.isFinite(max) ? max : 1;
  if (includeZero) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  if (hi === lo) {
    const pad = Math.abs(hi) * 0.05 || 0.5;
    lo -= pad;
    hi += pad;
  }
  const rawStep = (hi - lo) / Math.max(tickCount - 1, 1);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = (normalized < 1.5 ? 1 : normalized < 3 ? 2 : normalized < 7 ? 5 : 10) * magnitude;
  const domainLo = Math.floor(lo / step) * step;
  const domainHi = Math.ceil(hi / step) * step;
  const count = Math.round((domainHi - domainLo) / step);
  const ticks = Array.from({ length: count + 1 }, (_, i) =>
    Number((domainLo + i * step).toPrecision(12)),
  );
  return { domain: [domainLo, domainHi === domainLo ? domainLo + step : domainHi], ticks, step };
}

function scaleOf(values: number[], tickCount = 5, includeZero = false): ChartScale {
  if (values.length === 0) return niceScale(0, 1, tickCount, includeZero);
  return niceScale(Math.min(...values), Math.max(...values), tickCount, includeZero);
}

/* Axis labels: decimals follow the tick step (never duplicate labels),
   and large magnitudes compress to 만/억/조 so they cannot clip. */
export function fmtAxisValue(value: number, scale: ChartScale): string {
  if (value === 0) return "0";
  const maxAbs = Math.max(Math.abs(scale.domain[0]), Math.abs(scale.domain[1]));
  const [divisor, suffix]: [number, string] =
    maxAbs >= 1e12 ? [1e12, "조"] : maxAbs >= 1e8 ? [1e8, "억"] : maxAbs >= 1e5 ? [1e4, "만"] : [1, ""];
  const scaledStep = scale.step / divisor;
  const decimals =
    scaledStep >= 1 ? 0 : Math.min(3, Math.max(0, Math.ceil(-Math.log10(scaledStep))));
  return `${fmtNumber(value / divisor, decimals)}${suffix}`;
}

function axisWidth(scale: ChartScale): number {
  const longest = Math.max(...scale.ticks.map((t) => fmtAxisValue(t, scale).length), 3);
  return Math.min(80, Math.max(40, Math.ceil(longest * 6.6) + 12));
}

/* Tooltip / end labels keep the stored precision (trailing zeros cut). */
function fmtValue(value: number): string {
  return value.toLocaleString("ko-KR", { maximumFractionDigits: 3 });
}

/* Period labels are observation periods with a four-digit year:
   YYYY, YYYY-MM, YYYY-MM-DD or YYYYQn. A two-digit year is ambiguous
   (1947 and 2047 both shorten to "47"), so it is never guessed into a
   century — callers must pass the full stored period. */
function parsePeriod(label: string): { year: number; month: number; day: number; quarter: number | null } | null {
  const quarter = /^(\d{4})Q([1-4])$/.exec(label);
  if (quarter) {
    const year = Number(quarter[1]);
    const q = Number(quarter[2]);
    return { year, month: (q - 1) * 3 + 1, day: 1, quarter: q };
  }
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(label);
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] === undefined ? 1 : Number(match[2]);
  const day = match[3] === undefined ? 1 : Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day, quarter: null };
}

function periodTime(label: string): number | null {
  const parsed = parsePeriod(label);
  if (!parsed) return null;
  return Date.UTC(parsed.year, parsed.month - 1, parsed.day);
}

const DAY_MS = 86_400_000;

/* Calendar ticks for a numeric time axis: every tick sits on a real
   Jan 1 / month start / day boundary inside the data domain, so the
   printed year is the year of the position it marks. Steps are chosen
   so at most about six labels appear. */
function calendarTicks(minMs: number, maxMs: number): { ticks: number[]; format: (ms: number) => string } {
  const spanDays = Math.max(0, (maxMs - minMs) / DAY_MS);
  const min = new Date(minMs);
  const max = new Date(maxMs);
  const pad = (n: number) => String(n).padStart(2, "0");

  if (spanDays > 3 * 365) {
    const spanYears = spanDays / 365.25;
    const step = [1, 2, 5, 10, 20, 25, 50, 100].find((s) => spanYears / s <= 6) ?? 100;
    const firstYear = Math.ceil(min.getUTCFullYear() / step) * step;
    const ticks: number[] = [];
    for (let year = firstYear; year <= max.getUTCFullYear(); year += step) {
      const t = Date.UTC(year, 0, 1);
      if (t >= minMs && t <= maxMs) ticks.push(t);
    }
    if (ticks.length === 0) ticks.push(minMs, maxMs);
    return { ticks, format: (ms) => String(new Date(ms).getUTCFullYear()) };
  }

  if (spanDays > 120) {
    const spanMonths = spanDays / 30.44;
    const step = [1, 2, 3, 6, 12].find((s) => spanMonths / s <= 6) ?? 12;
    const ticks: number[] = [];
    let year = min.getUTCFullYear();
    let month = min.getUTCMonth();
    // Align to a step boundary (Jan/Apr/Jul/Oct for quarters, Jan/Jul for halves).
    const aligned = Math.ceil(month / step) * step;
    month = aligned;
    if (month >= 12) {
      year += Math.floor(month / 12);
      month %= 12;
    }
    for (;;) {
      const t = Date.UTC(year, month, 1);
      if (t > maxMs) break;
      if (t >= minMs) ticks.push(t);
      month += step;
      if (month >= 12) {
        year += Math.floor(month / 12);
        month %= 12;
      }
    }
    if (ticks.length === 0) ticks.push(minMs, maxMs);
    return {
      ticks,
      format: (ms) => {
        const d = new Date(ms);
        return step >= 12
          ? String(d.getUTCFullYear())
          : `’${pad(d.getUTCFullYear() % 100)}-${pad(d.getUTCMonth() + 1)}`;
      },
    };
  }

  const stepDays = [1, 2, 7, 14, 30].find((s) => spanDays / s <= 6) ?? 30;
  const ticks: number[] = [];
  const start = Math.ceil(minMs / (stepDays * DAY_MS)) * stepDays * DAY_MS;
  for (let t = start; t <= maxMs; t += stepDays * DAY_MS) ticks.push(t);
  if (ticks.length === 0) ticks.push(minMs, maxMs);
  const crossesYear = min.getUTCFullYear() !== max.getUTCFullYear();
  return {
    ticks,
    format: (ms) => {
      const d = new Date(ms);
      const md = `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
      return crossesYear ? `’${pad(d.getUTCFullYear() % 100)}-${md}` : md;
    },
  };
}

/* At most six evenly spaced ticks for non-date categories (e.g. yield
   curve maturities), first and last always included. */
function pickTickLabels(labels: string[], maxTicks = 6): string[] {
  if (labels.length <= maxTicks) return labels;
  const picked = new Set<string>();
  for (let i = 0; i < maxTicks; i += 1) {
    const label = labels[Math.round((i * (labels.length - 1)) / (maxTicks - 1))];
    if (label !== undefined) picked.add(label);
  }
  return [...picked];
}

function LegendSwatch({ color, dashed }: { color: string; dashed?: boolean }) {
  return (
    <span
      aria-hidden
      className="inline-block w-4 shrink-0 align-middle"
      style={{ borderTop: `2px ${dashed ? "dashed" : "solid"} ${color}` }}
    />
  );
}

export function SeriesChart({
  title,
  unit,
  points,
  sourceUrl,
  sourceLabel,
}: {
  title: string;
  unit: string;
  points: { date: string; value: number | null }[];
  sourceUrl?: string;
  sourceLabel?: string;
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
      </figcaption>
      <div className="mt-2 h-56 w-full sm:h-60">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={sorted} margin={{ top: 10, right: 14, bottom: 2, left: 0 }}>
            <CartesianGrid stroke="var(--chart-grid)" strokeWidth={1} vertical={false} />
            {isDateAxis && axis ? (
              <XAxis
                dataKey="__time"
                type="number"
                scale="time"
                domain={[minTime, maxTime]}
                ticks={axis.ticks}
                tickFormatter={(value: number) => axis.format(value)}
                tick={axisTick}
                tickMargin={7}
                padding={{ left: 6, right: 6 }}
                axisLine={{ stroke: "var(--border-strong)" }}
                tickLine={false}
              />
            ) : (
              <XAxis
                dataKey="date"
                type="category"
                ticks={pickTickLabels(sorted.map((p) => p.date))}
                tick={axisTick}
                tickMargin={7}
                padding={{ left: 6, right: 6 }}
                axisLine={{ stroke: "var(--border-strong)" }}
                tickLine={false}
              />
            )}
            <YAxis
              domain={scale.domain}
              ticks={scale.ticks}
              tick={axisTick}
              tickFormatter={(v: number) => fmtAxisValue(v, scale)}
              width={axisWidth(scale)}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              formatter={(value) => [
                typeof value === "number" ? fmtValue(value) : "—",
                unit,
              ]}
              labelFormatter={(label, payload) => {
                const date = payload?.[0]?.payload?.date;
                return `기준일 ${typeof date === "string" ? date : label}`;
              }}
              contentStyle={tooltipStyle}
              cursor={{ stroke: "var(--chart-zero)", strokeDasharray: "3 3" }}
            />
            {crossesZero && <ReferenceLine y={0} stroke="var(--chart-zero)" strokeWidth={1.2} />}
            <Line
              type="linear"
              dataKey="value"
              stroke="var(--series-1)"
              strokeWidth={2}
              dot={
                sorted.length <= 60
                  ? { r: 2.2, strokeWidth: 1, stroke: "var(--surface)", fill: "var(--series-1)" }
                  : false
              }
              activeDot={{ r: 3.5, stroke: "var(--surface)", strokeWidth: 1.2 }}
              connectNulls={false}
              isAnimationActive={false}
            />
            {latest && (
              <ReferenceDot
                x={isDateAxis ? (latest.__time ?? latest.date) : latest.date}
                y={latest.value ?? 0}
                r={3.4}
                fill="var(--series-1)"
                stroke="var(--surface)"
                strokeWidth={1.4}
              />
            )}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        점은 실제 관측값입니다. 선은 관측점 사이를 직선으로 연결한 표시일 뿐 보간값이 아니며, 결측 구간에서는 끊깁니다.
        세로축은 관측 범위를 읽기 쉬운 눈금으로 넓힌 것입니다.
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

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="border border-dashed border-[var(--border-strong)] bg-[var(--surface)] px-4 py-8 text-center text-sm leading-relaxed text-[var(--dim)]">
      {children}
    </div>
  );
}

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  axis: "left" | "right";
  dashed?: boolean;
}

export function MultiSeriesChart({
  title,
  unitLabel,
  rows,
  series,
  height = 240,
  note,
}: {
  title: string;
  unitLabel: string;
  rows: Record<string, string | number | null>[];
  series: ChartSeries[];
  height?: number;
  note?: string;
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
  const valuesOn = (axisSide: "left" | "right") =>
    colored
      .filter((s) => s.axis === axisSide)
      .flatMap((s) =>
        sorted.map((row) => row[s.key]).filter((v): v is number => typeof v === "number"),
      );
  const leftScale = scaleOf(valuesOn("left"));
  const rightScale = hasRight ? scaleOf(valuesOn("right")) : null;
  const crossesZero = leftScale.domain[0] < 0 && leftScale.domain[1] > 0;
  const latestOf = (key: string): number | null => {
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const value = sorted[i]?.[key];
      if (typeof value === "number") return value;
    }
    return null;
  };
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
                    {unitLabel === "%" ? fmtSigned(latest, 2, "%") : fmtValue(latest)}
                  </span>
                )}
              </span>
            );
          })}
        </span>
      </figcaption>
      <div className="mt-2 w-full" style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={sorted} margin={{ top: 10, right: hasRight ? 2 : 14, bottom: 2, left: 0 }}>
            <CartesianGrid stroke="var(--chart-grid)" strokeWidth={1} vertical={false} />
            {isDateAxis && axis ? (
              <XAxis
                dataKey="__time"
                type="number"
                scale="time"
                domain={[minTime, maxTime]}
                ticks={axis.ticks}
                tickFormatter={(value: number) => axis.format(value)}
                tick={axisTick}
                tickMargin={7}
                padding={{ left: 6, right: 6 }}
                axisLine={{ stroke: "var(--border-strong)" }}
                tickLine={false}
              />
            ) : (
              <XAxis
                dataKey="x"
                type="category"
                ticks={pickTickLabels(sorted.map((row) => String(row.x ?? row.__period)))}
                tick={axisTick}
                tickMargin={7}
                padding={{ left: 6, right: 6 }}
                axisLine={{ stroke: "var(--border-strong)" }}
                tickLine={false}
              />
            )}
            <YAxis
              yAxisId="left"
              domain={leftScale.domain}
              ticks={leftScale.ticks}
              tick={axisTick}
              tickFormatter={(v: number) => fmtAxisValue(v, leftScale)}
              width={axisWidth(leftScale)}
              axisLine={false}
              tickLine={false}
            />
            {hasRight && rightScale && (
              <YAxis
                yAxisId="right"
                orientation="right"
                domain={rightScale.domain}
                ticks={rightScale.ticks}
                tick={axisTick}
                tickFormatter={(v: number) => fmtAxisValue(v, rightScale)}
                width={axisWidth(rightScale)}
                axisLine={false}
                tickLine={false}
              />
            )}
            <Tooltip
              formatter={(value, name) => [
                typeof value === "number"
                  ? unitLabel === "%"
                    ? fmtSigned(value, 2, "%")
                    : fmtValue(value)
                  : "—",
                colored.find((s) => s.key === name)?.label ?? name,
              ]}
              labelFormatter={(label, payload) => {
                const row = payload?.[0]?.payload;
                const shown = isDateAxis ? row?.__period : (row?.x ?? row?.__period);
                return `기준 ${typeof shown === "string" ? shown : label}`;
              }}
              contentStyle={tooltipStyle}
              cursor={{ stroke: "var(--chart-zero)", strokeDasharray: "3 3" }}
            />
            {crossesZero && (
              <ReferenceLine yAxisId="left" y={0} stroke="var(--chart-zero)" strokeWidth={1.2} />
            )}
            {colored.map((s) => (
              <Line
                key={s.key}
                type="linear"
                dataKey={s.key}
                yAxisId={s.axis}
                stroke={s.color}
                strokeWidth={2}
                strokeDasharray={s.dashed ? "5 4" : undefined}
                dot={
                  sorted.length <= 60
                    ? { r: 2.2, strokeWidth: 1, stroke: "var(--surface)", fill: s.color }
                    : false
                }
                activeDot={{ r: 3.5, stroke: "var(--surface)", strokeWidth: 1.2 }}
                connectNulls={false}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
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
      </p>
    </figure>
  );
}

/* Diverging horizontal bars around a shared zero line, with the scale
   printed under the track. Positive/negative use two neutral hues —
   sign only, never a good/bad judgement. */
export function ContributionBars({
  items,
}: {
  items: { label: string; value: number | null }[];
}) {
  const present = items.filter((i): i is { label: string; value: number } => i.value !== null);
  if (present.length === 0) {
    return <p className="text-sm text-[var(--dim)]">기여도 데이터가 아직 수집되지 않았습니다. 전체 새로고침 후 BEA 수집이 끝나면 표시됩니다.</p>;
  }
  const maxAbs = Math.max(...present.map((i) => Math.abs(i.value)), 0.01);
  const scale = niceScale(-maxAbs, maxAbs, 5, true);
  const bound = Math.max(Math.abs(scale.domain[0]), Math.abs(scale.domain[1]));
  const tickLabel = (v: number) => fmtSigned(v, bound < 1 ? 2 : bound < 10 ? 1 : 0);
  const gridCols = "grid-cols-[7rem_1fr_4.75rem] max-sm:grid-cols-[5.25rem_1fr_4.25rem]";
  return (
    <div>
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.label} className={`grid ${gridCols} items-center gap-2 text-sm`}>
            <span className="font-semibold leading-snug">{item.label}</span>
            <span className="relative block h-[18px] bg-[var(--surface-alt)]/60" aria-hidden>
              {[25, 75].map((left) => (
                <span
                  key={left}
                  className="absolute top-0 h-full w-px bg-[var(--chart-grid)]"
                  style={{ left: `${left}%` }}
                />
              ))}
              {item.value !== null && item.value !== 0 && (
                <span
                  className="absolute top-[2px] h-[14px]"
                  style={{
                    left:
                      item.value >= 0
                        ? "50%"
                        : `calc(50% - ${(Math.abs(item.value) / bound) * 50}%)`,
                    width: `max(2px, ${(Math.abs(item.value) / bound) * 50}%)`,
                    background: item.value >= 0 ? "var(--series-1)" : "var(--series-3)",
                  }}
                />
              )}
              <span className="absolute left-1/2 top-0 h-full w-px bg-[var(--chart-zero)]" />
            </span>
            <span className="tnum text-right font-mono text-[13px]">
              {item.value !== null ? fmtSigned(item.value, 2, "%p") : "미수집"}
            </span>
          </li>
        ))}
      </ul>
      <div className={`mt-1 grid ${gridCols} gap-2`} aria-hidden>
        <span />
        <span className="tnum relative block h-4 font-mono text-[10px] text-[var(--dim)]">
          <span className="absolute left-0 top-0">{tickLabel(-bound)}</span>
          <span className="absolute left-1/2 top-0 -translate-x-1/2">0</span>
          <span className="absolute right-0 top-0">{tickLabel(bound)} %p</span>
        </span>
        <span />
      </div>
    </div>
  );
}

function wrapChartLabel(label: string, maxChars: number): string[] {
  const words = label.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  const pushWord = (word: string) => {
    if (word.length <= maxChars) {
      line = line ? `${line} ${word}` : word;
      return;
    }
    if (line) lines.push(line);
    for (let i = 0; i < word.length; i += maxChars) {
      const chunk = word.slice(i, i + maxChars);
      if (i + maxChars < word.length) lines.push(chunk);
      else line = chunk;
    }
  };
  for (const word of words) {
    if (line && line.length + 1 + word.length > maxChars) {
      lines.push(line);
      line = "";
    }
    pushWord(word);
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [label];
}

/* Waterfall drawn as measured SVG: shared y-axis with gridlines and a
   zero line, dashed connectors carry the cumulative level from step to
   step, value labels sit outside each bar, category labels wrap to the
   band width instead of clipping. */
export function ContributionWaterfall({
  title,
  items,
  totalLabel,
  totalValue,
}: {
  title: string;
  items: { label: string; value: number | null }[];
  totalLabel: string;
  totalValue: number | null;
}) {
  const { ref, width } = useElementWidth<HTMLDivElement>(560);
  const missing = items.filter((item) => item.value === null);
  if (missing.length > 0 || totalValue === null) {
    return (
      <div className="border border-dashed border-[var(--border-strong)] bg-[var(--surface)] px-3 py-3 text-sm leading-relaxed text-[var(--dim)]">
        <p className="font-bold text-[var(--text)]">{title}</p>
        <p className="mt-1">
          같은 분기의 모든 구성요소가 아직 저장되지 않아 워터폴을 그리지 않습니다
          {missing.length > 0 ? ` (미수집: ${missing.map((item) => item.label).join(", ")})` : ""}.
          BEA 새로고침이 끝나면 실제 값으로 표시됩니다.
        </p>
        <div className="mt-3"><ContributionBars items={items} /></div>
      </div>
    );
  }
  let cumulative = 0;
  const steps = items.map((item) => {
    const start = cumulative;
    cumulative += item.value ?? 0;
    return { label: item.label, value: item.value ?? 0, start, end: cumulative };
  });
  const columns = [
    ...steps.map((step) => ({ ...step, total: false })),
    { label: totalLabel, value: totalValue, start: 0, end: totalValue, total: true },
  ];
  const scale = scaleOf(
    [0, totalValue, ...steps.flatMap((step) => [step.start, step.end])],
    5,
    true,
  );
  const narrow = width < 480;
  const margin = { top: 26, right: 8, bottom: 8, left: 40 };
  const plotW = Math.max(width - margin.left - margin.right, 120);
  const plotH = narrow ? 148 : 176;
  const band = plotW / columns.length;
  const barW = Math.min(band * 0.6, 56);
  const labelFont = narrow ? 10.5 : 11.5;
  const maxChars = Math.max(3, Math.floor(band / (labelFont * 0.98)));
  const wrapped = columns.map((column) => wrapChartLabel(column.label, maxChars));
  const labelLines = Math.max(...wrapped.map((lines) => lines.length));
  const height = margin.top + plotH + labelLines * 14 + margin.bottom + 4;
  const y = (value: number) =>
    margin.top + ((scale.domain[1] - value) / (scale.domain[1] - scale.domain[0])) * plotH;
  const centerX = (index: number) => margin.left + band * index + band / 2;
  const summary = columns
    .map((column) => `${column.label} ${fmtSigned(column.value, 2, "%p")}`)
    .join(", ");
  return (
    <figure aria-label={`${title} 워터폴 차트`}>
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="text-[13px] font-bold">
          {title} <span className="font-normal text-[var(--dim)]">(단위 %p)</span>
        </span>
        <span className="flex flex-wrap gap-x-3 text-[11px] text-[var(--dim)]">
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="inline-block h-2.5 w-2.5" style={{ background: "var(--series-1)" }} />
            양(+) 기여
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="inline-block h-2.5 w-2.5" style={{ background: "var(--series-3)" }} />
            음(−) 기여
          </span>
          <span className="inline-flex items-center gap-1">
            <span aria-hidden className="inline-block h-2.5 w-2.5" style={{ background: "var(--text)" }} />
            총계
          </span>
        </span>
      </figcaption>
      <div ref={ref} className="mt-1">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full"
          role="img"
          aria-label={`${title}: ${summary}. 막대는 왼쪽부터 누적되며 점선이 누적 수준을 잇습니다.`}
        >
          {scale.ticks.map((tick) => (
            <g key={tick}>
              <line
                x1={margin.left}
                x2={margin.left + plotW}
                y1={y(tick)}
                y2={y(tick)}
                stroke={tick === 0 ? "var(--chart-zero)" : "var(--chart-grid)"}
                strokeWidth={tick === 0 ? 1.2 : 1}
              />
              <text
                x={margin.left - 7}
                y={y(tick)}
                textAnchor="end"
                dominantBaseline="middle"
                fontSize="11"
                fontFamily="var(--font-mono)"
                fill="var(--dim)"
              >
                {fmtAxisValue(tick, scale)}
              </text>
            </g>
          ))}
          {columns.slice(0, -1).map((column, i) => (
            <line
              key={`connector-${column.label}`}
              x1={centerX(i) + barW / 2}
              x2={centerX(i + 1) - barW / 2}
              y1={y(column.end)}
              y2={y(column.end)}
              stroke="var(--chart-zero)"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
          ))}
          {columns.map((column, i) => {
            const top = y(Math.max(column.start, column.end));
            const bottom = y(Math.min(column.start, column.end));
            const barH = Math.max(bottom - top, column.value === 0 ? 0 : 2);
            const labelAbove = column.value >= 0;
            return (
              <g key={column.label}>
                <rect
                  x={centerX(i) - barW / 2}
                  y={column.value === 0 ? y(0) - 1 : top}
                  width={barW}
                  height={column.value === 0 ? 2 : barH}
                  fill={
                    column.total
                      ? "var(--text)"
                      : column.value >= 0
                        ? "var(--series-1)"
                        : "var(--series-3)"
                  }
                />
                <text
                  x={centerX(i)}
                  y={labelAbove ? top - 6 : bottom + 14}
                  textAnchor="middle"
                  fontSize={narrow ? 11 : 12}
                  fontWeight={column.total ? 700 : 600}
                  fontFamily="var(--font-mono)"
                  fill="var(--text)"
                >
                  {fmtSigned(column.value, 2)}
                </text>
                {(wrapped[i] ?? [column.label]).map((line, lineIndex) => (
                  <text
                    key={lineIndex}
                    x={centerX(i)}
                    y={margin.top + plotH + 16 + lineIndex * 14}
                    textAnchor="middle"
                    fontSize={labelFont}
                    fontWeight={column.total ? 700 : 600}
                    fill="var(--text)"
                  >
                    {line}
                  </text>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
        각 막대는 구성요소의 기여도, 점선은 왼쪽부터 더한 누적 수준입니다. 마지막 막대는 원자료 총계이며,
        색상은 부호 구분용으로 긍정·부정 평가가 아닙니다.
      </p>
      <details className="mt-2">
        <summary className="text-xs font-bold text-[var(--accent)]">정확한 수치 표 보기</summary>
        <table className="mt-2 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-[var(--border)] text-xs text-[var(--dim)]">
              <th className="py-1.5 pr-2 font-bold">구성요소</th>
              <th className="py-1.5 pr-2 text-right font-bold">기여도</th>
              <th className="py-1.5 text-right font-bold">누적</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((step) => (
              <tr key={step.label} className="border-b border-[var(--border)]">
                <td className="py-1.5 pr-2 font-semibold">{step.label}</td>
                <td className="tnum py-1.5 pr-2 text-right font-mono">{fmtSigned(step.value, 2, "%p")}</td>
                <td className="tnum py-1.5 text-right font-mono">{fmtSigned(step.end, 2, "%p")}</td>
              </tr>
            ))}
            <tr>
              <td className="py-1.5 pr-2 font-black">{totalLabel}</td>
              <td className="tnum py-1.5 pr-2 text-right font-mono font-black">{fmtSigned(totalValue, 2, "%p")}</td>
              <td className="py-1.5 text-right text-[var(--dim)]">원자료 총계</td>
            </tr>
          </tbody>
        </table>
      </details>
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
      </figcaption>
      <div className="mt-2 h-60 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 10, right: 16, bottom: 2, left: 0 }}>
            <CartesianGrid stroke="var(--chart-grid)" strokeWidth={1} vertical={false} />
            <XAxis
              dataKey="years"
              type="number"
              scale="log"
              domain={[0.25, 30]}
              ticks={[0.25, 1, 2, 5, 10, 30]}
              tickFormatter={(value: number) => maturityByYears.get(value) ?? `${value}년`}
              tick={{ fontSize: 11, fill: "var(--dim)" }}
              tickMargin={7}
              padding={{ left: 10, right: 10 }}
              axisLine={{ stroke: "var(--border-strong)" }}
              tickLine={false}
            />
            <YAxis
              domain={scale.domain}
              ticks={scale.ticks}
              tick={axisTick}
              tickFormatter={(value: number) => fmtAxisValue(value, scale)}
              width={axisWidth(scale)}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              formatter={(value, name) => [
                typeof value === "number" ? `${fmtValue(value)}%` : "—",
                name === "now"
                  ? `최신 (${currentDate ?? "—"})`
                  : name === "ago1m"
                    ? `약 1개월 전 (${ago1mDate ?? "—"})`
                    : `약 1년 전 (${ago1yDate ?? "—"})`,
              ]}
              labelFormatter={(label) => `만기 ${maturityByYears.get(Number(label)) ?? label}`}
              contentStyle={tooltipStyle}
              cursor={{ stroke: "var(--chart-zero)", strokeDasharray: "3 3" }}
            />
            <Line type="linear" dataKey="now" stroke="var(--series-1)" strokeWidth={2.4} dot={{ r: 3, strokeWidth: 1, stroke: "var(--surface)", fill: "var(--series-1)" }} activeDot={{ r: 4 }} connectNulls={false} isAnimationActive={false} />
            <Line type="linear" dataKey="ago1m" stroke="var(--series-2)" strokeWidth={1.7} strokeDasharray="5 4" dot={{ r: 2.4, strokeWidth: 1, stroke: "var(--surface)", fill: "var(--series-2)" }} activeDot={{ r: 3.5 }} connectNulls={false} isAnimationActive={false} />
            <Line type="linear" dataKey="ago1y" stroke="var(--dim)" strokeWidth={1.7} strokeDasharray="2 4" dot={{ r: 2.4, strokeWidth: 1, stroke: "var(--surface)", fill: "var(--dim)" }} activeDot={{ r: 3.5 }} connectNulls={false} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <p className="mt-1 px-1 text-[11px] leading-relaxed text-[var(--dim)]">
        가로축은 만기를 로그 간격으로 배치해 단기 만기가 겹치지 않게 했습니다. 점은 각 만기의 실제 관측 수익률이며,
        세 곡선 모두 전 만기가 관측된 공통일만 사용합니다. 점 사이 선은 보간된 수익률이 아닙니다.
      </p>
    </figure>
  );
}
