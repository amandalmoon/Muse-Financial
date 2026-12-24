// Shared design helpers (P2-1 split from design.tsx): screen head,
// range chips, series colors, canonical-bar provenance label, and
// the action-field limits macro shared by every screen.

import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtNumber, type Dashboard, type Indicator } from "./lib";
import { Chip } from "./components";

export const FIELDS = actionFields<typeof Actions>();

// Canonical-bar provenance label (P0-4): Nasdaq official bars are the
// norm; Yahoo/finance gap-fill days are named with their day count so
// a chart never claims a purely official source it does not have.
export function priceSourceLabel(
  sources: { source: string; rows: number }[] | undefined,
): string {
  if (!sources || sources.length === 0) return "저장 일봉";
  const label = (source: string) =>
    source === "nasdaq" ? "Nasdaq 공식 API"
    : source === "yahoo" ? "Yahoo 보완"
    : source === "finance" ? "finance 채널 보완"
    : source;
  const order = ["nasdaq", "yahoo", "finance"];
  const sorted = [...sources].sort(
    (a, b) => order.indexOf(a.source) - order.indexOf(b.source),
  );
  if (sorted.length === 1 && sorted[0]?.source === "nasdaq") {
    return "Nasdaq 공식 API";
  }
  return sorted
    .map((x) => `${label(x.source)} ${fmtNumber(x.rows, 0)}거래일`)
    .join(" · ");
}
// Research layer (institute + intelligence + agent + empirical) is
// frozen and separated from the core monitor: it loads only when the
// Research screen is opened, so its code and queries never weigh on

export function ScreenHead({ eyebrow, title, sub }: { eyebrow: string; title: string; sub?: string }) {
  return (
    <div className="border-b-2 border-[var(--text)] pb-3 pt-4">
      <p className="eyebrow">{eyebrow}</p>
      <h2 className="headline mt-1 text-[26px] font-black leading-tight sm:text-[32px]">{title}</h2>
      {sub && <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-[var(--dim)]">{sub}</p>}
    </div>
  );

}

export const RANGES: { label: string; days: number | null }[] = [
  { label: "1주", days: 7 },
  { label: "1개월", days: 30 },
  { label: "3개월", days: 91 },
  { label: "6개월", days: 182 },
  { label: "1년", days: 365 },
  { label: "3년", days: 1096 },
  { label: "5년", days: 1826 },
  { label: "10년", days: 3650 },
  { label: "전체", days: null },
];

export function RangeChips({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (label: string) => void;
  label: string;
}) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={label}>
      {RANGES.map((r) => (
        <Chip key={r.label} label={r.label} active={value === r.label} onClick={() => onChange(r.label)} />
      ))}
    </div>
  );
}

export function daysOf(label: string): number | null {
  return RANGES.find((r) => r.label === label)?.days ?? null;
}

export const SERIES_COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)", "var(--series-5)", "var(--series-6)"];

export function byId(data: Dashboard, id: string): Indicator | undefined {
  return data.indicators.find((i) => i.id === id);
}

// Panel detail standard (2026-12-24 panel audit): every panel states
// its as-of time, named source, coverage (numerator/denominator when
// known) and one limit line, in one consistent place. Parts that are
// not known are omitted, never filled with a plausible value.
export function PanelMeta({
  asOfKo,
  sourceKo,
  coverageKo,
  limitKo,
}: {
  asOfKo?: string;
  sourceKo?: string;
  coverageKo?: string;
  limitKo?: string;
}) {
  const parts = [
    asOfKo ? `기준 ${asOfKo}` : null,
    sourceKo ? `출처 ${sourceKo}` : null,
    coverageKo ? `커버리지 ${coverageKo}` : null,
    limitKo ?? null,
  ].filter((p): p is string => Boolean(p));
  if (parts.length === 0) return null;
  return (
    <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
      {parts.join(" · ")}
    </p>
  );
}
