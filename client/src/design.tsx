// Financial Monitor's sole design: Editorial Intelligence base with the
// analysis/verification structure and economic-relations exploration
// integrated under READ / EXPLORE / CONNECT. Every panel renders stored
// values with their observation/release dates and limits; archive,
// sources, and the economy/risk analysis panels are passed in from
// App.tsx so no existing function is lost.

import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import {
CATEGORY_LABELS,
POLICY_KIND_LABELS,
fmtDateOnly,
fmtKst,
fmtNumber,
fmtSigned,
indicatorHeadline,
providerState,
relativeTime,
type Dashboard,
type Indicator,
type NewsItem
} from "./lib";
import {
Chip,
ContributionWaterfall,
DeltaText,
EmptyState,
GateBadge,
ImportanceDots,
MultiSeriesChart,
SectorHeatmap,
fmtAxisValue,
niceScale,
SeriesChart,
VerificationBadge,
} from "./components";
import { CompanyFinancialsPanel, HistoricalEventsPanel } from "./history";
import { ResearchView, type ResearchReportId } from "./research";
// Research layer (institute + intelligence + agent + empirical) is
// frozen and separated from the core monitor: it loads only when the
// Research screen is opened, so its code and queries never weigh on
// the home/market/indicator screens.
const InstituteView = lazy(() =>
  import("./institute").then((m) => ({ default: m.InstituteView })),
);
import { BillsPanel } from "./v1panels";
import { CommandBar, type CommandTarget } from "./command";
import { AlertButton, AlertsPanel, useAlerts, type AlertItem } from "./alerts";
import { TerminalScreen, type TerminalTab } from "./terminal";
import {
  MarketImpact, correlationImpact, drawdownImpact, has, indicatorImpact,
  percentilePhrase, sPct, volatilityImpact, type ImpactItem,
} from "./impact";

export type ScreenId =
  | "home"
  | "markets"
  | "indicators"
  | "regimes"
  | "connect"
  | "politics"
  | "companies"
  | "reports"
  | "institute"
  | "calendar"
  | "terminal"
  | "archive"
  | "alerts"
  | "sources";

const GROUPS: {
  id: string;
  en: string;
  ko: string;
  screens: { id: ScreenId; label: string; desc: string }[];
}[] = [
  {
    id: "read",
    en: "READ",
    ko: "읽기",
    screens: [
      { id: "home", label: "메인 · 시장 개요", desc: "리드 기사와 주요 시장 지표" },
      { id: "reports", label: "종합 연구 보고서", desc: "일간 시장 · 거시경제 역사 · 금융 리스크" },
      { id: "politics", label: "정치 및 정책", desc: "입법 · 행정정책 · 국제정세" },
    ],
  },
  {
    id: "explore",
    en: "EXPLORE",
    ko: "분석하기",
    screens: [
      { id: "markets", label: "금융시장 분석", desc: "ETF · 업종 · 기간 수익률과 변동성" },
      { id: "indicators", label: "장기 경제지표 탐색", desc: "FRED · BEA · BLS 장기 시계열 비교" },
      { id: "regimes", label: "역사적 국면 비교", desc: "과거 국면 평균 · 백분위와 현재 비교" },
      { id: "companies", label: "기업 재무 분석", desc: "주가 · 실적 · SEC 공시와 재무제표" },
      { id: "terminal", label: "분석 도구", desc: "스크리너 · 포트폴리오 · 종목/시장 실무분석" },
      { id: "calendar", label: "경제 일정", desc: "경제지표 · FOMC · 기업 실적 일정" },
      { id: "institute", label: "Research · 기관 연구 엔진 (동결)", desc: "동결 상태 · 기록 보존 · 정량 연구 A~E · 가설·전망" },
    ],
  },
  {
    id: "connect",
    en: "CONNECT",
    ko: "관계 탐색",
    screens: [
      { id: "connect", label: "경제 관계 탐색", desc: "회계적 근사 · 관측된 상관 · 가설 구분" },
    ],
  },
];

const MORE_SCREENS: { id: ScreenId; label: string; sub: string }[] = [
  { id: "alerts", label: "알림", sub: "가격 급변 · 중요 뉴스 · 발표 예고 · 수집 지연" },
  { id: "archive", label: "아카이브 · 뉴스 검색", sub: "검색 · 북마크 · 읽음 상태 · 정렬" },
  { id: "sources", label: "출처 · 설정 · 운영", sub: "4단계 최적화 · 데이터 커버리지 · 자동 갱신 · 장애 상태" },
];

const SCREEN_LABEL: Record<ScreenId, string> = {
  home: "메인 · 시장 개요",
  markets: "금융시장 분석",
  indicators: "장기 경제지표 탐색",
  regimes: "역사적 국면 비교",
  connect: "경제 관계 탐색",
  politics: "정치 및 정책",
  companies: "기업 재무 분석",
  reports: "종합 연구 보고서",
  institute: "Research · 기관 연구 엔진",
  calendar: "경제 일정",
  terminal: "분석 도구",
  alerts: "알림",
  archive: "아카이브 · 뉴스 검색",
  sources: "출처 · 설정 · 운영",
};

export interface ShellProps {
  data: Dashboard;
  onOpenNews: (item: NewsItem) => void;
  onToggleBookmark: (item: NewsItem) => void;
  setNotice: (message: string) => void;
  onCollectNews: () => void;
  collectingNews: boolean;
  onRefreshAll: () => void;
  refreshingAll: boolean;
  renderArchive: () => ReactNode;
  renderSources: () => ReactNode;
  // Economy/risk analysis panels that predate this design, rendered
  // inside the matching screens so every existing function stays
  // reachable in the sole design.
  renderMarketsExtras: () => ReactNode;
  renderIndicatorsExtras: (indicatorId: string | null) => ReactNode;
  renderRegimesExtras: () => ReactNode;
  renderCompaniesExtras: (ticker: string) => ReactNode;
  researchReportId: ResearchReportId;
  onResearchReportIdChange: (id: ResearchReportId) => void;
}

function byId(data: Dashboard, id: string): Indicator | undefined {
  return data.indicators.find((i) => i.id === id);
}

function ScreenHead({ eyebrow, title, sub }: { eyebrow: string; title: string; sub?: string }) {
  return (
    <div className="border-b-2 border-[var(--text)] pb-3 pt-4">
      <p className="eyebrow">{eyebrow}</p>
      <h2 className="headline mt-1 text-[26px] font-black leading-tight sm:text-[32px]">{title}</h2>
      {sub && <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-[var(--dim)]">{sub}</p>}
    </div>
  );
}

function BookmarkButton({ item, onToggle }: { item: NewsItem; onToggle: (item: NewsItem) => void }) {
  return (
    <button
      type="button"
      onClick={() => onToggle(item)}
      aria-pressed={item.bookmarked}
      aria-label={item.bookmarked ? `저장 해제: ${item.titleKo}` : `기사 저장: ${item.titleKo}`}
      className={
        item.bookmarked
          ? "shrink-0 border border-[var(--bronze)] bg-[var(--bronze)] px-2.5 py-1 text-[12px] font-bold text-[#fdf8ec]"
          : "shrink-0 border border-[var(--border-strong)] px-2.5 py-1 text-[12px] font-bold text-[var(--dim)] hover:text-[var(--text)]"
      }
    >
      {item.bookmarked ? "저장됨" : "저장"}
    </button>
  );
}

function NewsRow({
  item,
  onOpen,
  onToggleBookmark,
  lead = false,
}: {
  item: NewsItem;
  onOpen: (item: NewsItem) => void;
  onToggleBookmark: (item: NewsItem) => void;
  lead?: boolean;
}) {
  return (
    <article className="border-b border-[var(--border)] py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-bold text-[var(--dim)]">
            <span className="text-[var(--accent)]">{CATEGORY_LABELS[item.category] ?? item.category}</span>
            <VerificationBadge level={item.verificationLevel} />
            <ImportanceDots value={item.importance} />
            <span>{item.eventTime ? `사건 ${fmtDateOnly(item.eventTime)}` : `게시 ${relativeTime(item.firstSeenAt)}`}</span>
            {item.read && <span>읽음</span>}
          </p>
          <button type="button" onClick={() => onOpen(item)} className="mt-1 block text-left">
            <span
              className={`headline block font-bold leading-snug ${lead ? "text-[26px] font-black sm:text-[34px]" : "text-[17px]"} ${item.read ? "text-[var(--dim)]" : ""}`}
            >
              {item.titleKo}
            </span>
          </button>
          <p className={`mt-1.5 leading-relaxed text-[var(--dim)] ${lead ? "text-[15px]" : "line-clamp-3 text-sm"}`}>
            {item.summaryKo}
          </p>
          {item.whatChanged && (
            <p className="mt-1.5 border-l-2 border-[var(--bronze)] pl-2.5 text-[13px] leading-relaxed">
              <strong>무엇이 달라졌나</strong> · {item.whatChanged}
            </p>
          )}
          <p className="mt-1.5 text-[11px] text-[var(--dim)]">
            출처 {item.sourceCount}곳 · 최근 갱신 {fmtKst(item.updatedAt)} 한국 시간
          </p>
        </div>
        <BookmarkButton item={item} onToggle={onToggleBookmark} />
      </div>
    </article>
  );
}

function EtfStrip({ data, onPick }: { data: Dashboard; onPick?: (symbol: string) => void }) {
  const order = ["SPY", "QQQ", "DIA", "IWM"];
  const indices = data.quotes
    .filter((q) => q.groupName === "index")
    .sort((a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol));
  if (indices.length === 0) return <EmptyState>추종 ETF 시세가 아직 수집되지 않았습니다. 데이터 갱신을 실행하세요.</EmptyState>;
  return (
    <section aria-label="지수 추종 ETF 가격" className="border-y border-[var(--border-strong)]">
      <div className="grid grid-cols-2 lg:grid-cols-4">
        {indices.map((q, i) => {
          const inner = (
            <>
              <span className="block text-[11px] font-bold tracking-wide text-[var(--dim)]">
                <span className="font-mono">{q.symbol}</span> · {q.labelKo.replace(/\s*\([A-Z]+\)\s*$/, "")}
              </span>
              <span className="tnum mt-0.5 block font-mono text-[19px] font-semibold leading-tight">
                {q.price !== null ? fmtNumber(q.price, 2) : "—"}{" "}
                <span className="text-[12px]">
                  {q.changePercent !== null ? (
                    <DeltaText tone="market" value={q.changePercent} label={fmtSigned(q.changePercent, 2, "%")} />
                  ) : (
                    "등락 없음"
                  )}
                </span>
              </span>
              <span className="block text-[10px] text-[var(--dim)]">
                추종 ETF 가격 (지수 수준 아님)
                {q.asOf ? ` · ${fmtKst(q.asOf)} KST` : ""}
              </span>
            </>
          );
          const cls = `block px-3 py-2 text-left ${i % 2 === 1 ? "border-l border-[var(--border)]" : ""} ${i >= 2 ? "max-lg:border-t max-lg:border-[var(--border)]" : ""} ${i > 0 ? "lg:border-l lg:border-[var(--border)]" : ""}`;
          return onPick ? (
            <button key={q.symbol} type="button" className={cls} onClick={() => onPick(q.symbol)} aria-label={`${q.labelKo} 시장 분석에서 보기`}>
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

const RANGES: { label: string; days: number | null }[] = [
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

function RangeChips({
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

function daysOf(label: string): number | null {
  return RANGES.find((r) => r.label === label)?.days ?? null;
}

const SERIES_COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)", "var(--series-5)", "var(--series-6)"];

// ---------------------------------------------------------------- Home

function HomeScreen(props: ShellProps & { go: (s: ScreenId) => void; openIndicator: (id: string) => void }) {
  const { data } = props;
  const analysis = useQuery({ queryKey: ["analysis"], queryFn: () => api.getAnalysis({}) });
  const calendar = useQuery({
    queryKey: ["calendar", "home"],
    queryFn: () => api.getCalendar({ pastDays: 0, futureDays: 30 }),
  });
  const sorted = [...data.news].sort(
    (a, b) => b.importance - a.importance || b.updatedAt.localeCompare(a.updatedAt),
  );
  // UNVERIFIED / CONFLICT items stay visible with their labels in the
  // list, but never become the lead story.
  const leadEligible = sorted.filter(
    (n) => n.verificationLevel !== "UNVERIFIED" && n.verificationLevel !== "CONFLICT",
  );
  const lead = leadEligible[0] ?? sorted[0];
  const secondary = sorted.filter((n) => n.id !== lead?.id).slice(0, 4);
  const rest = sorted.filter((n) => n.id !== lead?.id).slice(4, 12);
  const a = analysis.data;
  const cpi = byId(data, "bls:CUSR0000SA0");
  const coreCpi = byId(data, "bls:CUSR0000SA0L1E");
  const pce = byId(data, "bea:PCE_PRICE_M");
  const corePce = byId(data, "bea:CORE_PCE_PRICE_M");
  const todayEt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const upcoming = (calendar.data?.items ?? [])
    .filter((i) => i.eventDate >= todayEt && (i.kind === "indicator" || i.kind === "fomc" || i.kind === "earnings"))
    // Drop events whose known start instant has already passed (e.g.
    // yesterday's earnings still listed under "다가오는 일정").
    .filter((i) => !i.startsAtUtc || new Date(i.startsAtUtc).getTime() >= Date.now() - 3600_000)
    .filter((i) => i.kind !== "earnings" || i.eventDate > todayEt || Boolean(i.startsAtUtc))
    .slice(0, 6);

  const inflationRow = (
    label: string,
    ind: Indicator | undefined,
    yoy: number | null | undefined,
    target: boolean,
  ) => (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-[var(--border)] py-2">
      <button
        type="button"
        className="min-w-40 text-left text-sm font-bold text-[var(--accent)] underline-offset-2 hover:underline"
        onClick={() => ind && props.openIndicator(ind.id)}
        aria-label={`${label} 장기 지표에서 보기`}
      >
        {label}
      </button>
      <span className="tnum font-mono text-[17px] font-semibold">
        {yoy !== null && yoy !== undefined ? fmtSigned(yoy, 2, "%") : "—"}
      </span>
      <span className="text-[12px] text-[var(--dim)]">
        전년동월비 · 관측월 <span className="nowrap font-mono">{ind?.latestPeriod ?? "—"}</span>
        {target ? " · 연준 2% 목표의 대상" : " · 목표선 적용 안 함"}
      </span>
    </div>
  );

  return (
    <div>
      <div className="pt-3">
        <EtfStrip data={data} onPick={() => props.go("markets")} />
      </div>
      {(() => {
        const quoteAsOf = data.quotes.map((q) => q.asOf).filter((v): v is string => Boolean(v)).sort().at(-1);
        const quoteAgeDays = quoteAsOf ? (Date.now() - new Date(quoteAsOf).getTime()) / 86400000 : null;
        const newsAgeHours = data.newsLastRun
          ? (Date.now() - new Date(data.newsLastRun.finishedAt).getTime()) / 3600000 : null;
        const stale: string[] = [];
        if (quoteAgeDays !== null && quoteAgeDays > 4) stale.push(`시세 기준 시각이 ${quoteAgeDays.toFixed(0)}일 전입니다`);
        if (newsAgeHours !== null && newsAgeHours > 12) stale.push(`마지막 뉴스 수집이 ${newsAgeHours.toFixed(0)}시간 전입니다`);
        if (stale.length === 0) return null;
        return (
          <p className="mt-3 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-[13px] leading-relaxed" role="status">
            <strong>최신성 주의:</strong> {stale.join(" · ")}. 정기 수집이 지연되고 있을 수 있습니다.
            출처·설정의 운영 패널에서 작업 상태와 최근 오류를 확인하세요. 표시 중인 값은 마지막으로 저장된 데이터입니다.
          </p>
        );
      })()}
      <div className="grid gap-x-10 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0">
          {lead ? (
            <>
              <p className="eyebrow mt-4">오늘의 리드</p>
              <NewsRow item={lead} onOpen={props.onOpenNews} onToggleBookmark={props.onToggleBookmark} lead />
            </>
          ) : (
            <div className="mt-4">
              <EmptyState>저장된 뉴스가 없습니다. 데이터 갱신에서 뉴스 수집·검증을 실행하세요.</EmptyState>
            </div>
          )}
          {a && (
            <section aria-label="성장 기여도와 물가" className="mt-5">
              <h3 className="headline text-[19px] font-black">
                실질 GDP {a.gdp.growth !== null ? fmtSigned(a.gdp.growth, 1, "%") : "—"}
                <span className="ml-2 text-[13px] font-bold text-[var(--dim)]">
                  {a.gdp.period ?? ""} 분기 연율 · BEA
                </span>
              </h3>
              <div className="mt-2">
                <ContributionWaterfall
                  title="부문별 성장 기여도"
                  items={a.gdp.contributions.map((c) => ({ label: c.label, value: c.value }))}
                  totalLabel="실질 GDP"
                  totalValue={a.gdp.growth}
                />
              </div>
              <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
                기여도 합계 {a.gdp.contributionSum !== null ? fmtSigned(a.gdp.contributionSum, 2, "%p") : "—"}
                {a.gdp.sumDiff !== null ? ` · 성장률과의 차이 ${fmtSigned(a.gdp.sumDiff, 2, "%p")} (반올림·연율화 잔차)` : ""}
                {" · "}관측 분기와 발표 시점은 서로 다릅니다.
              </p>
              <h3 className="headline mt-6 text-[19px] font-black">물가와 연준 목표</h3>
              <div className="mt-1">
                {inflationRow("전체 PCE 물가", pce, a.inflation.pceYoY, true)}
                {inflationRow("근원 PCE 물가", corePce, a.inflation.coreYoY, false)}
                {inflationRow("소비자물가 CPI", cpi, a.inflation.cpiYoY, false)}
                {inflationRow("근원 CPI", coreCpi, a.inflation.coreCpiYoY, false)}
              </div>
              <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
                CPI 관측월 <span className="nowrap font-mono">{a.inflation.cpiPeriod ?? cpi?.latestPeriod ?? "—"}</span>,
                PCE 관측월 <span className="nowrap font-mono">{a.inflation.period ?? pce?.latestPeriod ?? "—"}</span>로
                각각 표시합니다. 2%는 전체 PCE 물가에 대한 목표이며 근원 PCE·CPI에는 같은 목표선을 적용하지 않습니다.
                지표를 누르면 장기 시계열과 역사적 비교로 이동합니다.
              </p>
              <MarketImpact
                title="성장·물가 결과의 시장 영향"
                items={[
                  has(a.gdp.growth) ? {
                    label: `실질 GDP ${sPct(a.gdp.growth)} (분기 연율)`,
                    text: a.gdp.growth >= 2.5
                      ? "성장 속도가 잠재 수준을 웃돌아 기업 매출·이익 전망에는 우호적입니다. 다만 강한 성장이 물가 압력을 남기면 연준 완화 기대가 후퇴해, 이익 호재와 할인율 부담이 충돌할 수 있습니다. 기여도에서 소비·투자 같은 민간 수요가 주도했는지, 재고·순수출 같은 변동성 큰 항목이 주도했는지가 지속성을 가릅니다."
                      : a.gdp.growth >= 0
                        ? "성장 속도가 완만해 경기 침체 신호는 아니지만 이익 전망 상향의 동력도 약합니다. 이런 구간에서는 물가 둔화에 따른 금리 하락이 주가에 더 큰 지지가 되는 경우가 많습니다."
                        : "실질 성장이 음수라 침체 우려가 커지는 구간입니다. 금리 하락 기대보다 이익 전망 하향과 신용 스프레드 확대가 시장을 지배하기 쉽습니다. 한 분기 수치만으로 침체를 단정할 수는 없습니다.",
                  } : null,
                  (() => {
                    const top = [...a.gdp.contributions]
                      .filter((c) => has(c.value))
                      .sort((x, y) => Math.abs(y.value ?? 0) - Math.abs(x.value ?? 0))[0];
                    return top ? {
                      label: `최대 기여 부문 ${top.label} ${fmtSigned(top.value, 2, "%p")}`,
                      text: "성장률의 방향을 이 부문이 좌우했습니다. 기여가 소비·설비투자처럼 지속성 있는 수요에서 왔으면 이익 전망에 우호적이고, 재고·순수출처럼 다음 분기에 되돌려지기 쉬운 항목에서 왔으면 시장은 이를 할인해 읽습니다.",
                    } : null;
                  })(),
                  has(a.inflation.coreYoY) ? {
                    label: `근원 PCE 전년동월비 ${fmtNumber(a.inflation.coreYoY, 2)}%`,
                    text: a.inflation.coreYoY > 3
                      ? "연준 목표 2%를 뚜렷이 웃돌아 긴축 장기화 압력이 남습니다. 실질금리가 높게 유지되면 고배수 종목의 밸류에이션 확장이 제한되고, 달러 강세가 해외 이익 환산에 부담이 될 수 있습니다."
                      : a.inflation.coreYoY > 2.3
                        ? "목표를 웃돌지만 극단적 수준은 아닙니다. 시장은 물가 둔화 속도에 민감해, 발표 서프라이즈 방향이 금리·주가 반응을 정하기 쉽습니다."
                        : "목표 부근까지 내려와 물가 부담이 완화되는 모습입니다. 둔화가 이어지면 완화 기대가 할인율을 낮춰 주가에 우호적이지만, 둔화 원인이 수요 위축이면 이익 하향이 상쇄할 수 있습니다.",
                  } : null,
                  has(a.inflation.cpiYoY) && has(a.inflation.coreYoY) ? {
                    label: `CPI ${fmtNumber(a.inflation.cpiYoY, 2)}% vs 근원 PCE ${fmtNumber(a.inflation.coreYoY, 2)}%`,
                    text: "두 지표의 격차는 주거비 반영 방식과 가중치 차이에서 옵니다. 연준은 PCE를 기준으로 보므로, CPI만 보고 정책 경로를 단정하면 시장 반응을 오독할 수 있습니다. 시장은 발표 시점의 예상 대비 서프라이즈에 반응합니다.",
                  } : null,
                ]}
                caution="GDP·물가는 관측 기간이 지난 뒤 발표되는 후행 지표입니다. 시장 영향은 수치 자체보다 발표 시점의 시장 예상과의 차이, 그리고 이후 지표가 같은 방향을 확인하는지에 달려 있습니다."
              />
            </section>
          )}
          {rest.length > 0 && (
            <section aria-label="분야별 최신 뉴스" className="mt-6">
              <h3 className="headline border-t-2 border-[var(--text)] pt-2 text-[19px] font-black">분야별 최신</h3>
              <div className="grid gap-x-8 md:grid-cols-2">
                {rest.map((item) => (
                  <NewsRow key={item.id} item={item} onOpen={props.onOpenNews} onToggleBookmark={props.onToggleBookmark} />
                ))}
              </div>
            </section>
          )}
        </div>
        <aside className="min-w-0 lg:border-l lg:border-[var(--border)] lg:pl-6">
          <h3 className="headline mt-4 text-[17px] font-black">함께 읽을 소식</h3>
          {secondary.map((item) => (
            <NewsRow key={item.id} item={item} onOpen={props.onOpenNews} onToggleBookmark={props.onToggleBookmark} />
          ))}
          <h3 className="headline mt-6 text-[17px] font-black">다가오는 일정</h3>
          {calendar.isPending ? (
            <p className="py-2 text-sm text-[var(--dim)]">일정을 불러오는 중입니다…</p>
          ) : upcoming.length === 0 ? (
            <p className="py-2 text-sm text-[var(--dim)]">향후 30일 저장 일정이 없습니다. 경제 일정에서 전체를 확인하세요.</p>
          ) : (
            <ul className="mt-1">
              {upcoming.map((item) => (
                <li key={item.id} className="border-b border-[var(--border)] py-2">
                  <p className="text-[11px] font-bold text-[var(--dim)]">
                    <span className="nowrap font-mono">{item.eventDate}</span>
                    {item.eventTimeEt ? ` ${item.eventTimeEt} ET` : ""} · {item.confirmed ? "확정" : "미확정"}
                  </p>
                  <button type="button" onClick={() => props.go("calendar")} className="text-left text-sm font-bold leading-snug hover:underline">
                    {item.titleKo}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <h3 className="headline mt-6 text-[17px] font-black">종합 연구 보고서</h3>
          <div className="mt-2 grid gap-1.5">
            {(
              [
                ["daily", "A · 일간 시장 인텔리전스"],
                ["macro", "B · 거시경제 역사 검토"],
                ["risk", "C · 금융 리스크 평가"],
              ] as [ResearchReportId, string][]
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  props.onResearchReportIdChange(id);
                  props.go("reports");
                }}
                className="border border-[var(--border-strong)] px-3 py-2 text-left text-sm font-bold hover:border-[var(--text)]"
              >
                {label}
              </button>
            ))}
          </div>
          <p className="mt-4 text-[12px] leading-relaxed text-[var(--dim)]">
            저장 뉴스 {data.newsTotal}건 · 마지막 수집{" "}
            {data.newsLastIngestAt ? `${fmtKst(data.newsLastIngestAt)} 한국 시간` : "아직 없음"}
            {data.newsLastRun
              ? ` · 최근 실행 신규 ${data.newsLastRun.inserted} · 갱신 ${data.newsLastRun.updated} · 제외 ${data.newsLastRun.excluded}`
              : ""}
          </p>
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Top 500

const GICS_KO: Record<string, string> = {
  "Information Technology": "정보기술",
  "Communication Services": "커뮤니케이션",
  Financials: "금융",
  "Health Care": "헬스케어",
  "Consumer Discretionary": "임의소비재",
  Industrials: "산업재",
  "Consumer Staples": "필수소비재",
  Energy: "에너지",
  Utilities: "유틸리티",
  "Real Estate": "부동산",
  Materials: "소재",
};

function fmtCap(cap: number | null): string {
  if (cap === null) return "—";
  if (cap >= 1e12) return `${fmtNumber(cap / 1e12, 2)}조 달러`;
  if (cap >= 1e11) return `${fmtNumber(cap / 1e9, 0)}십억 달러`;
  return `${fmtNumber(cap / 1e9, 1)}십억 달러`;
}

function fmtDollarVolume(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1e9) return `${fmtNumber(value / 1e9, 2)}십억 달러`;
  return `${fmtNumber(value / 1e6, 0)}백만 달러`;
}

// ---------------------------------------------------------------- Full universe

const NASDAQ_SECTOR_KO: Record<string, string> = {
  Technology: "기술",
  Finance: "금융",
  "Health Care": "헬스케어",
  "Consumer Discretionary": "임의소비재",
  Industrials: "산업재",
  "Real Estate": "부동산",
  Energy: "에너지",
  Utilities: "유틸리티",
  Telecommunications: "통신",
  "Consumer Staples": "필수소비재",
  "Basic Materials": "소재",
  Miscellaneous: "기타",
  "미분류": "미분류",
};

function fmtCapFull(cap: number | null): string {
  if (cap === null) return "—";
  if (cap >= 1e12) return `${fmtNumber(cap / 1e12, 2)}조 달러`;
  if (cap >= 1e9) return `${fmtNumber(cap / 1e9, 1)}십억 달러`;
  if (cap >= 1e6) return `${fmtNumber(cap / 1e6, 0)}백만 달러`;
  return `${fmtNumber(cap, 0)}달러`;
}

function FullUniversePanel({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [grade, setGrade] = useState<"all" | "core" | "extended" | "watch" | "excluded" | "unclassified">("all");
  const [securityType, setSecurityType] = useState<"equity" | "all" | "common" | "adr" | "preferred" | "warrant" | "unit" | "right" | "note" | "fund">("equity");
  const [sector, setSector] = useState("all");
  const [sort, setSort] = useState<"marketCap" | "dollarVolume" | "dayChangePct" | "lastSale">("marketCap");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [collecting, setCollecting] = useState<"prices" | "financials" | "shares" | null>(null);
  const [round, setRound] = useState(0);
  const stopRef = useRef(false);

  // Debounce the search box: one list query per pause, not per
  // keystroke, and keep the previous page visible while it loads.
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const full = useQuery({
    queryKey: ["fullUniverse", debouncedQuery, grade, securityType, sector, sort, offset],
    queryFn: () => api.getFullUniverse({
      query: debouncedQuery, grade, securityType, sector, sort, limit: 50, offset,
    }),
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });
  const chart = useQuery({
    queryKey: ["fullUniverseChart", selected],
    queryFn: () => api.getPricePanel({ symbols: [selected ?? "SPY"], days: null }),
    enabled: selected !== null,
    staleTime: 5 * 60_000,
  });
  const collectList = useMutation({
    mutationFn: () => api.collectFullUniverse({ mode: "list", maxSymbols: 1, maxSeconds: 120 }),
    onSuccess: (result) => {
      setNotice(result.message);
      void queryClient.invalidateQueries({ queryKey: ["fullUniverse"] });
      void queryClient.invalidateQueries({ queryKey: ["top500"] });
      void queryClient.invalidateQueries({ queryKey: ["financialCoverage"] });
    },
    onError: (error) => setNotice(`전체종목 목록 수집 실패: ${error.message}`),
  });

  // Repeated chunk collection: each round is saved server-side as it
  // finishes, so stopping (or closing the page) loses nothing and the
  // next run resumes grade-first from the remaining symbols.
  async function runCollectRepeatedly(kind: "prices" | "financials" | "shares") {
    if (collecting) return;
    stopRef.current = false;
    setCollecting(kind);
    setRound(0);
    let rounds = 0;
    try {
      while (!stopRef.current && rounds < 60) {
        const result = await api.collectFullUniverse({
          mode: kind,
          maxSymbols: kind === "prices" ? 120 : kind === "shares" ? 40 : 1,
          maxSeconds: kind === "shares" ? 90 : 300,
        });
        rounds += 1;
        setRound(rounds);
        setNotice(result.message);
        await queryClient.invalidateQueries({ queryKey: ["fullUniverse"] });
        if (!result.ok) break;
        if (kind === "prices" && (result.processed === 0 || result.priceRemaining === 0)) break;
        if (kind === "financials" && result.financialAttempted === 0) break;
        if (kind === "shares" && (result.sharesAttempted === 0 || result.missingMarketCap === 0)) break;
      }
      if (stopRef.current) {
        setNotice(`반복 수집을 중단했습니다. ${rounds}회차까지 저장됐고, 다시 실행하면 남은 종목부터 등급 순으로 이어서 수집합니다.`);
      }
    } catch (error) {
      setNotice(
        `전체종목 수집 실패: ${error instanceof Error ? error.message : String(error)} (이미 저장된 종목은 유지되고, 다시 실행하면 이어서 수집합니다.)`,
      );
    } finally {
      setCollecting(null);
      await queryClient.invalidateQueries();
    }
  }

  const data = full.data;
  const chartItem = chart.data?.items[0];
  const selectedMember = data?.members.find((m) => m.symbol === selected);

  return (
    <section aria-label="전체 상장종목 분류">
      <h3 className="headline mt-8 border-t-2 border-[var(--text)] pt-2 text-[20px] font-black">
        전체 상장종목 <span className="text-[13px] font-bold text-[var(--dim)]">시가총액·유동성 등급 분류 · 전 등급 데이터 수집</span>
      </h3>
      {full.isPending ? (
        <p className="py-6 text-sm text-[var(--dim)]">전체 상장종목 분류를 불러오는 중입니다…</p>
      ) : full.isError || !data ? (
        <div className="mt-3">
          <EmptyState>
            전체 상장종목 분류를 불러오지 못했습니다. 저장 데이터는 그대로입니다.
            <button type="button" onClick={() => void full.refetch()} className="ml-2 font-bold text-[var(--accent)] underline">
              다시 시도
            </button>
          </EmptyState>
        </div>
      ) : (
        <>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
            상장 증권 {fmtNumber(data.summary.listed, 0)}개 중 보통주·ADR {fmtNumber(data.summary.equity, 0)}개를
            시가총액과 유동성(확정: 60거래일 거래대금 중앙값, 임시: 당일 거래대금)으로 분류했습니다.
            확정 등급 {fmtNumber(data.summary.confirmedGrades, 0)}종목 · 임시 등급 {fmtNumber(data.summary.equity - data.summary.confirmedGrades, 0)}종목 ·
            시가총액 확보 {fmtNumber(data.summary.withMarketCap, 0)}종목
            (발행주식수×가격 보완 {fmtNumber(data.summary.withDerivedMarketCap, 0)}종목 · 결측 {fmtNumber(data.summary.missingMarketCap, 0)}종목) ·
            CIK 확보 {fmtNumber(data.summary.withCik, 0)}종목 ·
            10년 일봉 소급 {fmtNumber(data.summary.priceBackfilled, 0)}/{fmtNumber(data.summary.equity, 0)}종목
            (저장 일봉 {fmtNumber(data.summary.priceRows, 0)}행) ·
            SEC 재무 보유 {fmtNumber(data.summary.withFinancials, 0)}/{fmtNumber(data.summary.financialTarget, 0)}개 기업 ·
            목록 갱신 {data.summary.listUpdatedAt ? fmtKst(data.summary.listUpdatedAt) : "아직 없음"} ·
            당일 등락 게이트 정상 {fmtNumber(data.summary.dayChangeOk, 0)}종목 · 주의 {fmtNumber(data.summary.dayChangeCaution, 0)}종목 · 격리 {fmtNumber(data.summary.dayChangeQuarantined, 0)}종목
            (가격 기준이 없거나 오래된 극단 등락은 등락률 순위에서 제외)
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="증권 종류별 개수">
            {data.byType.map((t) => (
              <li key={t.type} className="border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[12px]">
                {t.labelKo} <strong className="tnum font-mono">{fmtNumber(t.count, 0)}</strong>
              </li>
            ))}
            <li className="border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[12px]">
              S&amp;P 500 부분집합 <strong className="tnum font-mono">{fmtNumber(data.summary.sp500, 0)}</strong>
            </li>
            {data.exchanges.map((e) => (
              <li key={e.exchange} className="border border-[var(--border)] px-2 py-1 text-[12px] text-[var(--dim)]">
                {e.exchange} <strong className="tnum font-mono">{fmtNumber(e.count, 0)}</strong>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={collectList.isPending || collecting !== null}
              onClick={() => collectList.mutate()}
              className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold disabled:opacity-50"
            >
              {collectList.isPending ? "전체종목 목록 수집 중…" : "전체종목 목록·시가총액 갱신"}
            </button>
            {collecting === "shares" ? (
              <button
                type="button"
                onClick={() => { stopRef.current = true; }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold"
              >
                시총 보완 반복 수집 중단 ({round}회차 완료)
              </button>
            ) : (
              <button
                type="button"
                disabled={collecting !== null || data.summary.missingMarketCap === 0}
                onClick={() => void runCollectRepeatedly("shares")}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold disabled:opacity-50"
              >
                {data.summary.missingMarketCap === 0
                  ? "시가총액 결측 해소 완료"
                  : `발행주식수×가격 시총 보완 반복 수집 (결측 ${fmtNumber(data.summary.missingMarketCap, 0)}종목, 40종목씩)`}
              </button>
            )}
            {collecting === "prices" ? (
              <button
                type="button"
                onClick={() => { stopRef.current = true; }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold"
              >
                일봉 반복 수집 중단 ({round}회차 완료)
              </button>
            ) : (
              <button
                type="button"
                disabled={collecting !== null || data.summary.priceRemaining === 0}
                onClick={() => void runCollectRepeatedly("prices")}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold disabled:opacity-50"
              >
                {data.summary.priceRemaining === 0
                  ? "전 종목 일봉 소급 완료"
                  : `등급 순 일봉 반복 수집 (남은 ${fmtNumber(data.summary.priceRemaining, 0)}종목, 120종목씩)`}
              </button>
            )}
            {collecting === "financials" ? (
              <button
                type="button"
                onClick={() => { stopRef.current = true; }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold"
              >
                재무 반복 수집 중단 ({round}회차 완료)
              </button>
            ) : (
              <button
                type="button"
                disabled={collecting !== null}
                onClick={() => void runCollectRepeatedly("financials")}
                className="border border-[var(--border)] px-3 py-2 text-sm font-bold text-[var(--dim)] disabled:opacity-50"
              >
                등급 순 SEC 재무 반복 수집 (25개 기업씩)
              </button>
            )}
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
            수집은 핵심급→확장급→관찰급→제외급→미분류 순으로 진행되고, 중단해도 저장된 종목은 유지돼 다시 실행하면 이어서 수집합니다.
            스크리너가 시가총액을 주지 않는 종목은 SEC 발행주식수×가격으로 보완해 등급을 판정하고, 주식수를 확인하지 못한 종목만 미분류로 남깁니다.
            시간당 자동 수집(collectFullUniverse)이 목록 갱신·시총 보완과 등급 순 일봉·재무 수집을 이어가고, 마감 정기 수집도 같은 경로를 돕습니다.
          </p>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full border-collapse text-sm sm:min-w-[760px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">등급 (보통주·ADR)</th>
                  <th className="px-2 py-1.5 text-right">시가총액 하한</th>
                  <th className="px-2 py-1.5 text-right">거래대금 하한</th>
                  <th className="px-2 py-1.5 text-right">종목 (확정/임시)</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">시총 비중</th>
                  <th className="hidden px-2 py-1.5 text-right sm:table-cell">일봉 소급</th>
                  <th className="hidden px-2 py-1.5 text-right sm:table-cell">재무 보유</th>
                  <th className="hidden px-2 py-1.5 lg:table-cell">관리 방식</th>
                </tr>
              </thead>
              <tbody>
                {data.grades.map((g) => (
                  <tr key={g.grade} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-black">
                      <button
                        type="button"
                        className="text-left font-black underline-offset-2 hover:underline"
                        aria-label={`${g.labelKo} 종목 보기`}
                        onClick={() => { setGrade(g.grade as typeof grade); setOffset(0); }}
                      >
                        {g.labelKo}
                      </button>
                    </td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">
                      {g.grade === "excluded" ? "관찰급 미달" : `${fmtCapFull(g.minMarketCap)} 이상`}
                    </td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">
                      {g.grade === "excluded" ? "—" : `${fmtDollarVolume(g.minDollarVolume60)} 이상`}
                    </td>
                    <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">
                      {fmtNumber(g.count, 0)} ({fmtNumber(g.confirmed, 0)}/{fmtNumber(g.provisional, 0)})
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono md:table-cell">
                      {g.capSharePct !== null ? `${fmtNumber(g.capSharePct, 1)}%` : "—"}
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">
                      {fmtNumber(g.backfilled, 0)}/{fmtNumber(g.count, 0)}
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">
                      {fmtNumber(g.withFinancials, 0)}/{fmtNumber(g.count, 0)}
                    </td>
                    <td className="hidden px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)] lg:table-cell">
                      {g.managementKo} · {g.analysisKo}
                    </td>
                  </tr>
                ))}
                <tr className="border-b border-[var(--border)]">
                  <td className="px-2 py-1.5 font-black">
                    <button
                      type="button"
                      className="text-left font-black underline-offset-2 hover:underline"
                      aria-label="미분류 종목 보기"
                      onClick={() => { setGrade("unclassified"); setOffset(0); }}
                    >
                      미분류
                    </button>
                  </td>
                  <td className="px-2 py-1.5 text-right text-[12px] text-[var(--dim)]" colSpan={2}>
                    시총 결측 {fmtNumber(data.unclassified.missingMarketCap, 0)}종목
                    (주식수 미확인 {fmtNumber(data.unclassified.sharesUnconfirmed, 0)} · 보완 전 {fmtNumber(data.unclassified.sharesNotTried, 0)})
                    · 거래량 부족 {fmtNumber(data.unclassified.missingVolume, 0)}종목
                  </td>
                  <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">
                    {fmtNumber(data.unclassified.count, 0)} ({fmtNumber(data.unclassified.confirmed, 0)}/{fmtNumber(data.unclassified.provisional, 0)})
                  </td>
                  <td className="hidden px-2 py-1.5 md:table-cell" />
                  <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">
                    {fmtNumber(data.unclassified.backfilled, 0)}/{fmtNumber(data.unclassified.count, 0)}
                  </td>
                  <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">
                    {fmtNumber(data.unclassified.withFinancials, 0)}/{fmtNumber(data.unclassified.count, 0)}
                  </td>
                  <td className="hidden px-2 py-1.5 text-[12px] text-[var(--dim)] lg:table-cell">
                    발행주식수×가격 보완 후에도 주식수·거래량을 확인하지 못한 종목만 남김 — 추정하지 않음
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {(() => {
            const core = data.grades.find((g) => g.grade === "core");
            const total = data.grades.reduce((sum, g) => sum + g.count, 0) + data.unclassified.count;
            const items: (ImpactItem | null)[] = [];
            if (core && has(core.capSharePct)) {
              items.push({
                label: `핵심급 ${fmtNumber(core.count, 0)}종목 · 시총 비중 ${fmtNumber(core.capSharePct, 1)}%`,
                text: core.capSharePct >= 85
                  ? "시가총액이 핵심급에 극단적으로 집중된 구조입니다. 지수와 시장 전체의 움직임은 이 소수 종목의 이익·밸류에이션에 좌우되고, 나머지 수천 종목은 종목 수로는 많아도 시장 방향에 주는 영향은 작습니다. 반대로 핵심급 밖 종목은 유동성 충격에 더 취약합니다."
                  : "시가총액 집중이 극단적이지 않아, 확장급 이하 종목의 움직임도 시장 전체에 어느 정도 전달됩니다.",
              });
            }
            if (total > 0) {
              const excluded = data.grades.find((g) => g.grade === "excluded");
              items.push({
                label: `분류 대상 ${fmtNumber(total, 0)}종목 중 제외급 ${fmtNumber(excluded?.count ?? 0, 0)} · 미분류 ${fmtNumber(data.unclassified.count, 0)}`,
                text: "종목 수로는 제외급·미분류가 큰 비중을 차지하지만 시총 비중은 작습니다. 이 구간은 거래 비용과 가격 충격이 커서, 같은 뉴스에도 반응이 증폭되고 자금 경색 국면에서는 매도 자체가 낙폭을 키울 수 있습니다. 등급 집계에서 빼는 이유입니다.",
              });
            }
            const topSector = [...data.sectors].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))[0];
            if (topSector && has(topSector.marketCap)) {
              items.push({
                label: `최대 섹터 ${NASDAQ_SECTOR_KO[topSector.sector] ?? topSector.sector} 시총 ${fmtCapFull(topSector.marketCap)}`,
                text: "이 섹터의 이익 전망과 규제·금리 민감도가 시장 전체 방향에 가장 크게 전달됩니다. 섹터 집중이 클수록 지수는 사실상 그 섹터의 베팅에 가까워집니다.",
              });
            }
            return <MarketImpact title="전체종목 분류 결과의 시장 영향" items={items} />;
          })()}

          <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Nasdaq 섹터별 종목 수">
            {data.sectors.map((s) => (
              <button
                key={s.sector}
                type="button"
                aria-label={`${NASDAQ_SECTOR_KO[s.sector] ?? s.sector} 섹터 종목 보기`}
                onClick={() => { setSector(s.sector); setOffset(0); }}
                className={`border px-2 py-1 text-[12px] ${sector === s.sector ? "border-[var(--border-strong)] bg-[var(--surface-alt)] font-bold" : "border-[var(--border)]"}`}
              >
                {NASDAQ_SECTOR_KO[s.sector] ?? s.sector} {fmtNumber(s.count, 0)}종목 · {fmtCapFull(s.marketCap)}
              </button>
            ))}
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <input
              {...FIELDS.getFullUniverse.query}
              aria-label="전체 상장종목 검색"
              placeholder="티커·기업명 검색 (전체종목)"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setOffset(0); }}
              className="min-w-44 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm sm:max-w-64"
            />
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              증권 종류
              <select
                aria-label="증권 종류 필터"
                value={securityType}
                onChange={(e) => { setSecurityType(e.target.value as typeof securityType); setOffset(0); }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="equity">보통주·ADR</option>
                <option value="all">모든 증권</option>
                <option value="common">보통주</option>
                <option value="adr">ADR·예탁증권</option>
                <option value="preferred">우선주</option>
                <option value="warrant">워런트</option>
                <option value="unit">유닛</option>
                <option value="right">권리증서</option>
                <option value="note">채권성 증권</option>
                <option value="fund">펀드·ETN</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              등급
              <select
                aria-label="전체종목 등급 필터"
                value={grade}
                onChange={(e) => { setGrade(e.target.value as typeof grade); setOffset(0); }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="all">전체</option>
                <option value="core">핵심급</option>
                <option value="extended">확장급</option>
                <option value="watch">관찰급</option>
                <option value="excluded">제외급</option>
                <option value="unclassified">미분류</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              섹터
              <select
                aria-label="전체종목 섹터 필터"
                value={sector}
                onChange={(e) => { setSector(e.target.value); setOffset(0); }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="all">전체</option>
                {data.sectors.map((s) => (
                  <option key={s.sector} value={s.sector}>{NASDAQ_SECTOR_KO[s.sector] ?? s.sector}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              정렬
              <select
                aria-label="전체종목 정렬 기준"
                value={sort}
                onChange={(e) => { setSort(e.target.value as typeof sort); setOffset(0); }}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="marketCap">시가총액</option>
                <option value="dollarVolume">유동성 (거래대금)</option>
                <option value="dayChangePct">당일 등락률</option>
                <option value="lastSale">현재가</option>
              </select>
            </label>
            <span className="text-[12px] text-[var(--dim)]">
              조건 {fmtNumber(data.totalFiltered, 0)}종목 중 {fmtNumber(offset + 1, 0)}–{fmtNumber(Math.min(offset + 50, data.totalFiltered), 0)} 표시 · 종목 클릭 시 일봉 차트
            </span>
          </div>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full border-collapse text-[13px] sm:min-w-[820px] sm:text-sm">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">종목</th>
                  <th className="hidden px-2 py-1.5 lg:table-cell">섹터 · 거래소</th>
                  <th className="px-2 py-1.5 text-right">현재가</th>
                  <th className="px-2 py-1.5 text-right">당일</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">시가총액</th>
                  <th className="hidden px-2 py-1.5 text-right lg:table-cell">거래대금</th>
                  <th className="px-2 py-1.5 text-right">등급</th>
                  <th className="hidden px-2 py-1.5 text-right sm:table-cell">데이터</th>
                </tr>
              </thead>
              <tbody>
                {data.members.map((m) => (
                  <tr key={m.symbol} className={`border-b border-[var(--border)] ${selected === m.symbol ? "bg-[var(--surface-alt)]" : ""}`}>
                    <td className="px-2 py-1.5">
                      <button type="button" onClick={() => setSelected(m.symbol)} className="text-left" aria-label={`${m.symbol} 차트 선택`}>
                        <span className="font-mono font-bold">{m.symbol}</span>{" "}
                        <span className="hidden text-[12px] text-[var(--dim)] sm:inline">{m.name}</span>
                        {m.inSp500 && <span className="ml-1 text-[11px] font-bold text-[var(--accent)]">S&amp;P 500</span>}
                        <span className="block text-[11px] text-[var(--dim)] sm:hidden">
                          {m.securityTypeLabelKo} · {fmtCapFull(m.marketCap)}
                          {m.marketCapSource === "shares_x_price" ? " (주식수×가격)" : ""}
                        </span>
                      </button>
                    </td>
                    <td className="hidden px-2 py-1.5 text-[12px] text-[var(--dim)] lg:table-cell">
                      {m.nasdaqSector ? (NASDAQ_SECTOR_KO[m.nasdaqSector] ?? m.nasdaqSector) : "—"}
                      {m.exchange ? ` · ${m.exchange}` : ""}
                    </td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">
                      {m.lastSale !== null ? fmtNumber(m.lastSale, 2) : "—"}
                    </td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">
                      {m.dayChangePct !== null
                        ? <DeltaText tone="market" value={m.dayChangePct} label={fmtSigned(m.dayChangePct, 2, "%")} />
                        : "—"}
                      {m.dayChangeGate.status !== "ok" && (
                        <span className="mt-0.5 block text-left">
                          <GateBadge gate={m.dayChangeGate} showReasons />
                        </span>
                      )}
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono text-[12px] md:table-cell">
                      {fmtCapFull(m.marketCap)}
                      {m.marketCapSource === "shares_x_price" && (
                        <span className="block text-[10px] text-[var(--dim)]">주식수×가격 보완</span>
                      )}
                      {m.marketCap === null && m.sharesError && (
                        <span className="block text-[10px] text-[var(--dim)]">주식수 미확인</span>
                      )}
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono text-[12px] lg:table-cell">
                      {fmtDollarVolume(m.dollarVolume60 ?? m.dayDollarVolume)}
                      {m.dollarVolume60 === null && m.dayDollarVolume !== null ? " (당일)" : ""}
                    </td>
                    <td className="px-2 py-1.5 text-right text-[12px] font-black">{m.gradeLabelKo}</td>
                    <td className="hidden px-2 py-1.5 text-right text-[12px] text-[var(--dim)] sm:table-cell">
                      {m.backfilled ? `일봉 ${fmtNumber(m.priceRows, 0)}행` : "일봉 소급 전"}
                      {m.financialFactCount > 0 ? ` · 재무 ${fmtNumber(m.financialFactCount, 0)}건` : " · 재무 미수집"}
                      {m.priceError ? " · 수집 실패" : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.members.length === 0 && (
            <p className="py-4 text-sm text-[var(--dim)]">
              조건에 맞는 종목이 없습니다.
              {data.summary.listUpdatedAt === null ? " 전체종목 목록 갱신을 먼저 실행하세요." : ""}
            </p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - 50))}
              className="border border-[var(--border)] px-3 py-1.5 text-sm font-bold disabled:opacity-50"
            >
              이전 50종목
            </button>
            <button
              type="button"
              disabled={offset + 50 >= data.totalFiltered}
              onClick={() => setOffset(offset + 50)}
              className="border border-[var(--border)] px-3 py-1.5 text-sm font-bold disabled:opacity-50"
            >
              다음 50종목
            </button>
          </div>

          {selected && (
            <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h4 className="headline text-[16px] font-black">
                  {selected}{" "}
                  <span className="text-[12px] font-bold text-[var(--dim)]">
                    {selectedMember?.name ?? ""}
                    {selectedMember ? ` · ${selectedMember.gradeLabelKo} · 시가총액 ${fmtCapFull(selectedMember.marketCap)}${selectedMember.marketCapSourceLabelKo ? ` (${selectedMember.marketCapSourceLabelKo})` : ""}` : ""}
                    {selectedMember?.sharesOutstanding
                      ? ` · 발행주식수 ${fmtNumber(selectedMember.sharesOutstanding, 0)}주${selectedMember.sharesClass ? ` (${selectedMember.sharesClass})` : ""}${selectedMember.sharesPeriodEnd ? ` · 기준일 ${selectedMember.sharesPeriodEnd}` : ""}${selectedMember.sharesConcept ? ` · ${selectedMember.sharesConcept}` : ""}`
                      : selectedMember?.sharesError ? ` · ${selectedMember.sharesError}` : ""}
                    {chartItem ? ` · 종가 ${chartItem.latestClose !== null ? fmtNumber(chartItem.latestClose, 2) : "—"} (${chartItem.sampleTo ?? "—"}) · 표본 ${chartItem.sampleFrom ?? "—"}~ · ${fmtNumber(chartItem.sampleCount, 0)}거래일` : ""}
                  </span>
                </h4>
                <button type="button" onClick={() => setSelected(null)} className="text-sm font-bold text-[var(--accent)] underline">
                  차트 닫기
                </button>
              </div>
              {chart.isPending ? (
                <p className="py-6 text-sm text-[var(--dim)]">일봉을 불러오는 중입니다…</p>
              ) : chartItem && chartItem.points.length > 0 ? (
                <SeriesChart title={`${selected} 일봉 종가 (최근 약 10년)`} unit="달러" points={chartItem.points} sourceLabel="Nasdaq 공식 API" />
              ) : (
                <p className="py-6 text-sm text-[var(--dim)]">
                  저장된 일봉이 없습니다. 등급 순 일봉 반복 수집이 이 종목에 도달하면 표시됩니다.
                </p>
              )}
            </div>
          )}

          <ul className="mt-3 list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-[var(--dim)]">
            {data.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
          <p className="mt-2 text-[12px] text-[var(--dim)]">
            출처:{" "}
            {data.sources.map((source, i) => (
              <span key={source.url}>
                {i > 0 ? " · " : ""}
                <a href={source.url} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline">
                  {source.labelKo}
                </a>
              </span>
            ))}
          </p>
        </>
      )}
    </section>
  );
}

function Top500Panel({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [sector, setSector] = useState("all");
  const [grade, setGrade] = useState("all");
  const [sortKey, setSortKey] = useState<"marketCap" | "dollarVolume60" | "ret1d" | "ret1m" | "ret1y">("marketCap");
  const [selected, setSelected] = useState<string | null>(null);
  const top500 = useQuery({
    queryKey: ["top500"],
    queryFn: () => api.getTop500({}),
    staleTime: 5 * 60_000,
  });
  const chart = useQuery({
    queryKey: ["top500Chart", selected],
    queryFn: () => api.getPricePanel({ symbols: [selected ?? "SPY"], days: null }),
    enabled: selected !== null,
    staleTime: 5 * 60_000,
  });
  const collect = useMutation({
    mutationFn: (args: { mode: "backfill" | "recent" | "list"; maxSymbols: number }) =>
      api.collectTop500(args),
    onSuccess: (result) => {
      setNotice(result.message);
      void queryClient.invalidateQueries({ queryKey: ["top500"] });
      void queryClient.invalidateQueries({ queryKey: ["top500Chart"] });
    },
    onError: (error) => setNotice(`상위 500종목 수집 실패: ${error.message}`),
  });

  const data = top500.data;
  const members = data?.members ?? [];
  const visible = members
    .filter(
      (m) =>
        (sector === "all" || m.sector === sector) &&
        (grade === "all" || m.grade === grade) &&
        (query.trim() === "" ||
          m.symbol.toLowerCase().includes(query.trim().toLowerCase()) ||
          m.name.toLowerCase().includes(query.trim().toLowerCase())),
    )
    .sort((a, b) => (b[sortKey] ?? -Infinity) - (a[sortKey] ?? -Infinity))
    .slice(0, 50);
  const withRet = members.filter((m) => m.ret1d !== null);
  const gainers = [...withRet].sort((a, b) => (b.ret1d ?? 0) - (a.ret1d ?? 0)).slice(0, 5);
  const losers = [...withRet].sort((a, b) => (a.ret1d ?? 0) - (b.ret1d ?? 0)).slice(0, 5);
  const breadthTotal = data
    ? data.breadth.advancers + data.breadth.decliners + data.breadth.unchanged
    : 0;
  const chartItem = chart.data?.items[0];

  return (
    <section aria-label="상위 500종목">
      <h3 className="headline mt-8 border-t-2 border-[var(--text)] pt-2 text-[20px] font-black">
        상위 500종목 <span className="text-[13px] font-bold text-[var(--dim)]">S&amp;P 500 구성종목 · 시장 폭과 섹터 기여</span>
      </h3>
      {top500.isPending ? (
        <p className="py-6 text-sm text-[var(--dim)]">상위 500종목 데이터를 불러오는 중입니다…</p>
      ) : top500.isError || !data ? (
        <div className="mt-3">
          <EmptyState>
            상위 500종목 데이터를 불러오지 못했습니다. 저장 데이터는 그대로입니다.
            <button type="button" onClick={() => void top500.refetch()} className="ml-2 font-bold text-[var(--accent)] underline">
              다시 시도
            </button>
          </EmptyState>
        </div>
      ) : (
        <>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
            구성종목 {fmtNumber(data.coverage.memberCount, 0)}개 중 가격 보유 {fmtNumber(data.coverage.withPrices, 0)}개 ·
            10년 일봉 소급 완료 {fmtNumber(data.coverage.backfilled, 0)}개
            {data.coverage.remainingBackfill > 0 ? ` (남은 ${fmtNumber(data.coverage.remainingBackfill, 0)}개는 마감 수집마다 60종목씩 이어서 수집)` : ""} ·
            저장 일봉 {fmtNumber(data.coverage.priceRows, 0)}행 · 최신 일봉 {data.coverage.latestDate ?? "—"} ·
            목록 갱신 {data.coverage.listUpdatedAt ? fmtKst(data.coverage.listUpdatedAt) : "—"}
            {data.coverage.failures > 0 ? ` · 수집 실패 ${data.coverage.failures}종목(종목표에 사유 표시)` : ""}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {data.coverage.remainingBackfill > 0 ? (
              <button
                type="button"
                disabled={collect.isPending}
                onClick={() => collect.mutate({ mode: "backfill", maxSymbols: 120 })}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold disabled:opacity-50"
              >
                {collect.isPending ? "수집 중… (종목당 수 초)" : "다음 120종목 10년 일봉 수집"}
              </button>
            ) : (
              <button
                type="button"
                disabled={collect.isPending}
                onClick={() => collect.mutate({ mode: "recent", maxSymbols: 600 })}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm font-bold disabled:opacity-50"
              >
                {collect.isPending ? "수집 중…" : "상위 500종목 최근 일봉 갱신"}
              </button>
            )}
            <button
              type="button"
              disabled={collect.isPending}
              onClick={() => collect.mutate({ mode: "list", maxSymbols: 1 })}
              className="border border-[var(--border)] px-3 py-2 text-sm font-bold text-[var(--dim)] disabled:opacity-50"
            >
              구성종목 목록·시가총액 갱신
            </button>
          </div>

          <div className="mt-5 border-t border-[var(--border-strong)] pt-3">
            <h4 className="headline text-[16px] font-black">
              분류 기준 · 확정{" "}
              <span className="text-[12px] font-bold text-[var(--dim)]">
                {data.classification.version} · 기준 일봉 {data.classification.asOfDate ?? "—"} · 유동성 = 최근 {data.classification.liquidityWindowDays}거래일 거래대금(종가×거래량) 중앙값
              </span>
            </h4>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
              현재 {fmtNumber(data.coverage.memberCount, 0)}종목 실측 분포로 계산했습니다. 시가총액 중앙값 {fmtCap(data.classification.marketCapDist.median)},
              하위 5% {fmtCap(data.classification.marketCapDist.p5)}, 최소 {fmtCap(data.classification.marketCapDist.min)} ·
              60일 거래대금 중앙값 {fmtDollarVolume(data.classification.dollarVolume60Dist.median)},
              하위 5% {fmtDollarVolume(data.classification.dollarVolume60Dist.p5)}, 최소 {fmtDollarVolume(data.classification.dollarVolume60Dist.min)}.
              핵심급 하한은 시가총액 하위 5% 아래(100억 달러)와 거래대금 실측 최소의 약 80%(2,500만 달러)로 잡았고,
              확장급·관찰급은 그 20%씩 단계적으로 낮췄습니다. 두 기준을 모두 충족해야 해당 등급입니다.
            </p>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full border-collapse text-sm sm:min-w-[680px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5">등급</th>
                    <th className="px-2 py-1.5 text-right">시가총액 하한</th>
                    <th className="px-2 py-1.5 text-right">60일 거래대금 하한</th>
                    <th className="px-2 py-1.5 text-right">현재 종목</th>
                    <th className="hidden px-2 py-1.5 text-right md:table-cell">시총 비중</th>
                    <th className="hidden px-2 py-1.5 lg:table-cell">관리 방식</th>
                  </tr>
                </thead>
                <tbody>
                  {data.classification.thresholds.map((t) => (
                    <tr key={t.grade} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-black">{t.labelKo}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">
                        {t.grade === "excluded" ? "관찰급 미달" : `${fmtCap(t.minMarketCap)} 이상`}
                      </td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">
                        {t.grade === "excluded" ? "—" : `${fmtDollarVolume(t.minDollarVolume60)} 이상`}
                      </td>
                      <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">{fmtNumber(t.count, 0)}개</td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono md:table-cell">
                        {t.capSharePct !== null ? `${fmtNumber(t.capSharePct, 1)}%` : "—"}
                      </td>
                      <td className="hidden px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)] lg:table-cell">{t.managementKo}</td>
                    </tr>
                  ))}
                  <tr className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-black">미분류</td>
                    <td className="px-2 py-1.5 text-right text-[12px] text-[var(--dim)]" colSpan={2}>발행주식수×가격 보완 후에도 시가총액 또는 거래량 확인 불가 — 추정하지 않음</td>
                    <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">{fmtNumber(data.classification.unclassifiedCount, 0)}개</td>
                    <td className="hidden px-2 py-1.5 md:table-cell" />
                    <td className="hidden px-2 py-1.5 text-[12px] text-[var(--dim)] lg:table-cell">소속은 유지, 시총가중에서는 제외</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <h5 className="mt-4 text-[13px] font-black">
              등급별 분석 <span className="font-bold text-[var(--dim)]">등급마다 읽는 방식이 다릅니다 · 수익률은 배당 제외 가격수익률</span>
            </h5>
            <div className="mt-1 overflow-x-auto">
              <table className="w-full border-collapse text-[13px] sm:min-w-[760px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5">등급</th>
                    <th className="px-2 py-1.5 text-right">종목/표본</th>
                    <th className="px-2 py-1.5 text-right">상승/하락 (1일)</th>
                    <th className="hidden px-2 py-1.5 text-right md:table-cell">200일선 위</th>
                    <th className="px-2 py-1.5 text-right">중앙값 1일</th>
                    <th className="hidden px-2 py-1.5 text-right sm:table-cell">중앙값 1개월</th>
                    <th className="hidden px-2 py-1.5 text-right lg:table-cell">중앙값 1년</th>
                    <th className="hidden px-2 py-1.5 text-right md:table-cell">동일가중 1개월</th>
                    <th className="hidden px-2 py-1.5 text-right md:table-cell">시총가중 1개월</th>
                    <th className="hidden px-2 py-1.5 xl:table-cell">분석 방식</th>
                  </tr>
                </thead>
                <tbody>
                  {data.classification.gradeAnalysis.map((g) => (
                    <tr key={g.grade} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-black">{g.labelKo}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">{fmtNumber(g.count, 0)}/{fmtNumber(g.sample1d, 0)}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">{g.advancers}/{g.decliners}</td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono md:table-cell">
                        {g.pctAbove200 !== null ? `${fmtNumber(g.pctAbove200, 1)}%` : "—"}
                      </td>
                      {([g.medianRet1d, g.medianRet1m, g.medianRet1y, g.equalRet1m, g.capRet1m] as (number | null)[]).map((value, i) => (
                        <td
                          key={i}
                          className={`tnum px-2 py-1.5 text-right font-mono ${i === 1 ? "hidden sm:table-cell" : ""} ${i === 2 ? "hidden lg:table-cell" : ""} ${i >= 3 ? "hidden md:table-cell" : ""}`}
                        >
                          {value !== null ? <DeltaText tone="market" value={value} label={fmtSigned(value, 2, "%")} /> : "—"}
                        </td>
                      ))}
                      <td className="hidden px-2 py-1.5 text-[12px] leading-relaxed text-[var(--dim)] xl:table-cell">
                        {g.methodKo} · {g.aggregateNoteKo}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
              핵심급은 시총가중·동일가중·중앙값을 병행해 대형주 쏠림을 분리하고, 확장급은 표본이 작아 시총가중을 만들지 않으며,
              관찰급은 종목 수·중앙값만, 제외급·미분류는 등급 집계에서 뺍니다. 표본 5개 미만 등급은 중앙값·가중 수익률을 만들지 않습니다.
              같은 등급 기준이 알림(가격 급변 배율·실적 알림 범위)과 분석 도구(스크리너 집계·포트폴리오 유동성)에도 적용됩니다.
            </p>
            {(() => {
              const core = data.classification.gradeAnalysis.find((g) => g.grade === "core");
              const items: (ImpactItem | null)[] = data.classification.gradeAnalysis.map((g) => {
                if (!has(g.medianRet1m) && !has(g.pctAbove200)) return null;
                const breadth = g.advancers + g.decliners > 0
                  ? g.advancers / (g.advancers + g.decliners) * 100 : null;
                return {
                  label: `${g.labelKo} 중앙값 1개월 ${sPct(g.medianRet1m, 2)} · 200일선 위 ${has(g.pctAbove200) ? `${fmtNumber(g.pctAbove200, 1)}%` : "—"}`,
                  text: `${has(breadth) ? `오늘 상승 종목 비율은 ${fmtNumber(breadth, 0)}%입니다. ` : ""}${g.grade === "core"
                    ? "핵심급은 지수 비중과 기관 자금 흐름이 직접 전달되는 구간이라, 이 등급의 추세가 시장 전체 방향과 자금 유입·유출을 좌우합니다. 시총가중과 동일가중의 격차가 크면 소수 초대형주가 지수를 끌거나 누르는 국면입니다."
                    : g.grade === "extended"
                      ? "확장급은 유동성이 확보됐지만 지수 자금 영향은 핵심급보다 작아, 섹터 자금 흐름과 종목 고유 뉴스가 함께 가격을 정합니다. 핵심급보다 강하면 위험 선호 확산, 약하면 방어적 자금 이동으로 읽을 수 있습니다."
                      : g.grade === "watch"
                        ? "관찰급은 유동성이 얇아 가격 반응이 증폭됩니다. 이 등급의 급등·급락은 시장 전체 신호보다 개별 수급일 가능성이 커, 중앙값과 종목 수로만 읽습니다."
                        : "이 등급은 집계에서 제외해 종목별 표시만 합니다. 소수 종목의 움직임으로 시장 방향을 읽지 않습니다."}`,
                };
              });
              if (core && has(core.capRet1m) && has(core.equalRet1m)) {
                const gap = core.capRet1m - core.equalRet1m;
                items.push({
                  label: `핵심급 시총가중−동일가중 1개월 ${fmtSigned(gap, 2, "%p")}`,
                  text: Math.abs(gap) < 0.5
                    ? "대형주 쏠림이 크지 않아 지수 움직임이 넓은 종목에 퍼진 구조입니다."
                    : gap > 0
                      ? "초대형주가 지수를 끌어올리는 구조입니다. 지수는 강해 보여도 개별 종목 체감은 약할 수 있고, 소수 종목의 실적·규제 뉴스가 지수 전체를 흔들 수 있습니다."
                      : "초대형주가 지수를 누르는 구조입니다. 지수는 약해 보여도 다수 종목은 버티는 중일 수 있어, 지수만 보고 시장 전체를 판단하면 오독할 수 있습니다.",
                });
              }
              return <MarketImpact title="등급별 분석 결과의 시장 영향" items={items} />;
            })()}
            <div className="mt-2 overflow-x-auto">
              <table className="w-full border-collapse text-[13px] sm:min-w-[680px]">
                <thead>
                  <tr className="border-y border-[var(--border)] text-left text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5">실측 분포 (표본 {fmtNumber(data.classification.marketCapDist.count, 0)}종목)</th>
                    <th className="px-2 py-1.5 text-right">최소</th>
                    <th className="px-2 py-1.5 text-right">하위 5%</th>
                    <th className="hidden px-2 py-1.5 text-right sm:table-cell">하위 25%</th>
                    <th className="px-2 py-1.5 text-right">중앙값</th>
                    <th className="hidden px-2 py-1.5 text-right sm:table-cell">상위 25%</th>
                    <th className="px-2 py-1.5 text-right">최대</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: "시가총액", dist: data.classification.marketCapDist, fmt: fmtCap },
                    { label: "60일 거래대금 중앙값", dist: data.classification.dollarVolume60Dist, fmt: fmtDollarVolume },
                  ].map(({ label, dist, fmt }) => (
                    <tr key={label} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-bold">{label}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">{fmt(dist.min)}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">{fmt(dist.p5)}</td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">{fmt(dist.p25)}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">{fmt(dist.median)}</td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">{fmt(dist.p75)}</td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">{fmt(dist.max)}</td>
                    </tr>
                  ))}
                  <tr className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-bold">일 회전율 (거래대금÷시총)</td>
                    {[data.classification.turnover60Dist.min, data.classification.turnover60Dist.p5, data.classification.turnover60Dist.p25, data.classification.turnover60Dist.median, data.classification.turnover60Dist.p75, data.classification.turnover60Dist.max].map((v, i) => (
                      <td key={i} className={`tnum px-2 py-1.5 text-right font-mono ${i === 2 || i === 4 ? "hidden sm:table-cell" : ""} ${i === 3 ? "font-semibold" : ""}`}>
                        {v !== null ? `${fmtNumber(v, 2)}%` : "—"}
                      </td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
              회전율은 등급 기준에 넣지 않습니다. 초대형주는 거래대금이 커도 시총 대비 회전율이 낮아(중앙값 {data.classification.turnover60Dist.median !== null ? `${fmtNumber(data.classification.turnover60Dist.median, 2)}%` : "—"}) 별도 하한을 두면 규모가 큰 종목을 부당하게 강등하기 때문입니다. 참고 지표로만 표시합니다.
            </p>
            <div className="mt-3 grid gap-6 md:grid-cols-2">
              {[
                { title: "시가총액 하위 10종목", list: data.classification.smallestCap },
                { title: "유동성 하위 10종목 (60일 거래대금)", list: data.classification.lowestLiquidity },
              ].map(({ title, list }) => (
                <div key={title} className="min-w-0">
                  <h5 className="text-[13px] font-black">{title}</h5>
                  <ul className="mt-1 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                    {list.map((m) => (
                      <li key={m.symbol} className="flex items-baseline justify-between gap-2 px-2 py-1.5 text-[13px]">
                        <button type="button" className="min-w-0 truncate text-left" onClick={() => setSelected(m.symbol)} aria-label={`${m.symbol} 차트 보기`}>
                          <span className="font-mono font-bold">{m.symbol}</span>{" "}
                          <span className="text-[12px] text-[var(--dim)]">{m.name}</span>
                        </button>
                        <span className="tnum shrink-0 font-mono text-[12px]">
                          {fmtCap(m.marketCap)} · {fmtDollarVolume(m.dollarVolume60)} · <strong>{m.gradeLabelKo}</strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
            <details className="mt-3">
              <summary className="text-sm font-bold text-[var(--accent)]">
                경계 종목 {fmtNumber(data.classification.boundaryCount, 0)}개{data.classification.boundaryCount > data.classification.boundary.length ? ` (시가총액 작은 순 ${fmtNumber(data.classification.boundary.length, 0)}개 표시)` : ""}와 운영 규칙 보기
              </summary>
              <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
                기준의 80~120% 구간에 있는 종목입니다. 표시 등급은 조회 시점 즉시 판정이며, 완충 규칙(승격 110% 이상·강등 80% 미만 2분기 연속)은 편입·제외와 수집 범위를 바꾸는 분기 재분류 결정에만 적용합니다.
              </p>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {data.classification.boundary.map((m) => (
                  <li key={m.symbol} className="border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[12px]">
                    <span className="font-mono font-bold">{m.symbol}</span> {m.gradeLabelKo} · {fmtCap(m.marketCap)} · {m.nearKo}
                  </li>
                ))}
              </ul>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-[var(--dim)]">
                {data.classification.rulesKo.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </details>
          </div>

          {data.coverage.withPrices === 0 ? (
            <div className="mt-3">
              <EmptyState>아직 저장된 상위 500종목 일봉이 없습니다. 위 수집 버튼으로 10년 일봉 소급 수집을 시작하세요.</EmptyState>
            </div>
          ) : (
            <>
              <div className="mt-3 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] text-center sm:grid-cols-4">
                {[
                  ["상승 / 하락 (1일)", `${fmtNumber(data.breadth.advancers, 0)} / ${fmtNumber(data.breadth.decliners, 0)}`],
                  ["50일 이동평균 위", data.breadth.pctAbove50 !== null ? `${fmtNumber(data.breadth.pctAbove50, 1)}%` : "—"],
                  ["200일 이동평균 위", data.breadth.pctAbove200 !== null ? `${fmtNumber(data.breadth.pctAbove200, 1)}%` : "—"],
                  ["52주 신고가 / 신저가", `${fmtNumber(data.breadth.newHighs52w, 0)} / ${fmtNumber(data.breadth.newLows52w, 0)}`],
                ].map(([label, value]) => (
                  <div key={label} className="bg-[var(--surface)] px-2 py-2">
                    <p className="text-[11px] font-bold text-[var(--dim)]">{label}</p>
                    <p className="tnum mt-0.5 font-mono text-[16px] font-semibold">{value}</p>
                  </div>
                ))}
              </div>
              {breadthTotal > 0 && (
                <div
                  className="mt-2 flex h-3 w-full overflow-hidden border border-[var(--border)]"
                  role="img"
                  aria-label={`상승 ${data.breadth.advancers}종목, 하락 ${data.breadth.decliners}종목, 보합 ${data.breadth.unchanged}종목`}
                >
                  <div style={{ width: `${(data.breadth.advancers / breadthTotal) * 100}%` }} className="bg-[var(--up)]" />
                  <div style={{ width: `${(data.breadth.unchanged / breadthTotal) * 100}%` }} className="bg-[var(--surface-alt)]" />
                  <div style={{ width: `${(data.breadth.decliners / breadthTotal) * 100}%` }} className="bg-[var(--down)]" />
                </div>
              )}

              <div className="mt-4 grid items-start gap-6 xl:grid-cols-2">
                <div className="min-w-0">
                  <h4 className="headline text-[16px] font-black">기간별 수익률 분포</h4>
                  <div className="mt-1 overflow-x-auto">
                    <table className="w-full border-collapse text-sm">
                      <thead>
                        <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                          <th className="px-2 py-1.5">기간</th>
                          <th className="px-2 py-1.5 text-right">표본</th>
                          <th className="px-2 py-1.5 text-right">상승/하락</th>
                          <th className="px-2 py-1.5 text-right">중앙값</th>
                          <th className="px-2 py-1.5 text-right">동일가중</th>
                          <th className="px-2 py-1.5 text-right">시총가중(근사)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.horizons.map((h) => (
                          <tr key={h.key} className="border-b border-[var(--border)]">
                            <td className="px-2 py-1.5 font-bold">{h.labelKo}</td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">{fmtNumber(h.sample, 0)}</td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">{h.advancers}/{h.decliners}</td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">
                              {h.medianPct !== null ? <DeltaText tone="market" value={h.medianPct} label={fmtSigned(h.medianPct, 2, "%")} /> : "—"}
                            </td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">
                              {h.equalWeightPct !== null ? <DeltaText tone="market" value={h.equalWeightPct} label={fmtSigned(h.equalWeightPct, 2, "%")} /> : "—"}
                            </td>
                            <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">
                              {h.capWeightPct !== null ? <DeltaText tone="market" value={h.capWeightPct} label={fmtSigned(h.capWeightPct, 2, "%")} /> : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="mt-1 text-[12px] text-[var(--dim)]">
                    동일가중과 시총가중의 차이가 크면 소수 대형주가 지수를 끌거나 누르는 국면입니다. 배당 제외 가격수익률입니다.
                  </p>
                  {(() => {
                    const h1m = data.horizons.find((h) => h.key === "ret1m");
                    const h1y = data.horizons.find((h) => h.key === "ret1y");
                    const items: (ImpactItem | null)[] = [];
                    if (h1m && has(h1m.medianPct)) {
                      items.push({
                        label: `1개월 중앙값 ${sPct(h1m.medianPct, 2)} · 상승 ${h1m.advancers}/하락 ${h1m.decliners}`,
                        text: h1m.medianPct > 3
                          ? "다수 종목이 함께 오른 넓은 상승으로, 지수 상승의 질이 좋은 구조입니다. 과열이 쌓이면 차익 매물이 넓게 나올 수 있습니다."
                          : h1m.medianPct < -3
                            ? "다수 종목이 함께 내린 넓은 하락으로, 시장 전체 요인이 지배하는 국면입니다. 분산 효과가 약해지는 구간입니다."
                            : "중앙값 움직임이 크지 않아 종목·섹터 선별이 지수 방향보다 중요한 구간입니다.",
                      });
                    }
                    if (h1y && has(h1y.capWeightPct) && has(h1y.equalWeightPct)) {
                      const gap = h1y.capWeightPct - h1y.equalWeightPct;
                      items.push({
                        label: `1년 시총가중−동일가중 ${fmtSigned(gap, 2, "%p")}`,
                        text: gap > 3
                          ? "대형주 집중이 심화된 해입니다. 지수 성과가 소수 종목에 의존해, 그 종목들의 실적 실망이 지수 전체 낙폭으로 번질 수 있습니다."
                          : gap < -3
                            ? "동일가중이 앞선 해로 상승이 넓게 퍼진 구조입니다. 대형주 쏠림이 풀리는 과정이면 자금 로테이션이 이어질 수 있습니다."
                            : "대형주와 다수 종목의 성과가 비슷해 쏠림이 극단적이지 않습니다.",
                      });
                    }
                    const sectorRows = data.sectors.filter((x) => has(x.medianRet1m));
                    if (sectorRows.length > 1) {
                      const sorted = [...sectorRows].sort((a, b) => (b.medianRet1m ?? 0) - (a.medianRet1m ?? 0));
                      const best = sorted[0];
                      const worst = sorted[sorted.length - 1];
                      if (best && worst) {
                        items.push({
                          label: `섹터 1개월 최강 ${GICS_KO[best.sector] ?? best.sector} ${sPct(best.medianRet1m, 2)} · 최약 ${GICS_KO[worst.sector] ?? worst.sector} ${sPct(worst.medianRet1m, 2)}`,
                          text: "섹터 간 격차는 금리·원자재·정책 뉴스가 업종별 이익 전망을 다르게 건드린 결과입니다. 격차가 벌어지는 국면에서는 지수 방향보다 섹터 배분이 성과를 좌우하고, 격차가 좁아지면 시장 전체 요인이 다시 지배합니다.",
                        });
                      }
                    }
                    if (has(data.breadth.pctAbove200)) {
                      items.push({
                        label: `200일선 위 종목 ${fmtNumber(data.breadth.pctAbove200, 1)}%`,
                        text: data.breadth.pctAbove200 >= 70
                          ? "대부분 종목이 장기 추세 위에 있어 상승 구조가 건강하지만, 과열 구간에서는 작은 악재에도 차익 매물이 넓게 나올 수 있습니다."
                          : data.breadth.pctAbove200 <= 30
                            ? "대부분 종목이 장기 추세 아래에 있어 약세 구조입니다. 반등의 질은 이 비율의 회복으로 확인해야 합니다."
                            : "추세 위·아래가 섞여 있어 지수와 개별 종목 체감이 갈릴 수 있는 구간입니다.",
                      });
                    }
                    return <MarketImpact title="시장 폭·분포 결과의 시장 영향" items={items} />;
                  })()}
                </div>
                <div className="min-w-0">
                  <h4 className="headline text-[16px] font-black">GICS 섹터별 (중앙값 수익률)</h4>
                  <div className="mt-1 overflow-x-auto">
                    <table className="w-full border-collapse text-sm">
                      <thead>
                        <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                          <th className="px-2 py-1.5">섹터</th>
                          <th className="px-2 py-1.5 text-right">종목</th>
                          <th className="hidden px-2 py-1.5 text-right sm:table-cell">상승/하락</th>
                          <th className="px-2 py-1.5 text-right">1일</th>
                          <th className="px-2 py-1.5 text-right">1개월</th>
                          <th className="hidden px-2 py-1.5 text-right md:table-cell">시총 합계</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.sectors.map((s) => (
                          <tr key={s.sector} className="border-b border-[var(--border)]">
                            <td className="px-2 py-1.5">
                              <button type="button" className="text-left font-bold" onClick={() => setSector(s.sector)} aria-label={`${GICS_KO[s.sector] ?? s.sector} 섹터 종목 보기`}>
                                {GICS_KO[s.sector] ?? s.sector}
                              </button>
                            </td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">{s.withPrices}/{s.count}</td>
                            <td className="tnum hidden px-2 py-1.5 text-right font-mono sm:table-cell">{s.advancers}/{s.decliners}</td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">
                              {s.medianRet1d !== null ? <DeltaText tone="market" value={s.medianRet1d} label={fmtSigned(s.medianRet1d, 2, "%")} /> : "—"}
                            </td>
                            <td className="tnum px-2 py-1.5 text-right font-mono">
                              {s.medianRet1m !== null ? <DeltaText tone="market" value={s.medianRet1m} label={fmtSigned(s.medianRet1m, 2, "%")} /> : "—"}
                            </td>
                            <td className="tnum hidden px-2 py-1.5 text-right font-mono text-[12px] md:table-cell">{fmtCap(s.marketCap)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              <div className="mt-4 grid gap-6 sm:grid-cols-2">
                {[
                  { title: "1일 상승 상위", list: gainers },
                  { title: "1일 하락 상위", list: losers },
                ].map(({ title, list }) => (
                  <div key={title} className="min-w-0">
                    <h4 className="headline text-[16px] font-black">{title}</h4>
                    <ul className="mt-1 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                      {list.map((m) => (
                        <li key={m.symbol} className="flex items-baseline justify-between gap-2 px-2 py-1.5 text-sm">
                          <button type="button" className="min-w-0 truncate text-left" onClick={() => setSelected(m.symbol)} aria-label={`${m.symbol} 차트 보기`}>
                            <span className="font-mono font-bold">{m.symbol}</span>{" "}
                            <span className="text-[12px] text-[var(--dim)]">{m.name}</span>
                          </button>
                          <span className="tnum shrink-0 font-mono font-semibold">
                            {m.ret1d !== null ? <DeltaText tone="market" value={m.ret1d} label={fmtSigned(m.ret1d, 2, "%")} /> : "—"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-2">
            <input
              aria-label="상위 500종목 검색"
              placeholder="티커·기업명 검색"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-44 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm sm:max-w-64"
            />
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              섹터
              <select
                aria-label="섹터 필터"
                value={sector}
                onChange={(e) => setSector(e.target.value)}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="all">전체</option>
                {data.sectors.map((s) => (
                  <option key={s.sector} value={s.sector}>{GICS_KO[s.sector] ?? s.sector}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              등급
              <select
                aria-label="등급 필터"
                value={grade}
                onChange={(e) => setGrade(e.target.value)}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="all">전체</option>
                <option value="core">핵심급</option>
                <option value="extended">확장급</option>
                <option value="watch">관찰급</option>
                <option value="excluded">제외급</option>
                <option value="unclassified">미분류</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              정렬
              <select
                aria-label="종목 정렬 기준"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as typeof sortKey)}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="marketCap">시가총액</option>
                <option value="dollarVolume60">유동성 (60일 거래대금)</option>
                <option value="ret1d">1일 수익률</option>
                <option value="ret1m">1개월 수익률</option>
                <option value="ret1y">1년 수익률</option>
              </select>
            </label>
            <span className="text-[12px] text-[var(--dim)]">상위 50개 표시 · 종목 클릭 시 10년 차트</span>
          </div>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full border-collapse text-[13px] sm:min-w-[760px] sm:text-sm">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">종목</th>
                  <th className="hidden px-2 py-1.5 lg:table-cell">섹터</th>
                  <th className="px-2 py-1.5 text-right">종가</th>
                  <th className="px-2 py-1.5 text-right">1일</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">1주</th>
                  <th className="px-2 py-1.5 text-right">1개월</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">3개월</th>
                  <th className="px-2 py-1.5 text-right">1년</th>
                  <th className="hidden px-2 py-1.5 text-right lg:table-cell">시가총액</th>
                  <th className="hidden px-2 py-1.5 text-right lg:table-cell">60일 거래대금</th>
                  <th className="hidden px-2 py-1.5 text-right sm:table-cell">등급</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((m) => (
                  <tr key={m.symbol} className={`border-b border-[var(--border)] ${selected === m.symbol ? "bg-[var(--surface-alt)]" : ""}`}>
                    <td className="px-2 py-1.5">
                      <button type="button" onClick={() => setSelected(m.symbol)} className="text-left" aria-label={`${m.symbol} 차트 선택`}>
                        <span className="font-mono font-bold">{m.symbol}</span>{" "}
                        <span className="hidden text-[12px] text-[var(--dim)] sm:inline">{m.name}</span>
                        <span className="block text-[11px] font-black text-[var(--dim)] sm:hidden">{m.gradeLabelKo}</span>
                        {!m.backfilled && <span className="ml-1 text-[11px] font-bold text-[var(--warn)]">소급 전</span>}
                        {m.priceError && <span className="ml-1 text-[11px] font-bold text-[var(--bad)]" title={m.priceError}>수집 실패</span>}
                      </button>
                    </td>
                    <td className="hidden px-2 py-1.5 text-[12px] text-[var(--dim)] lg:table-cell">
                      {m.sector ? (GICS_KO[m.sector] ?? m.sector) : "—"}
                    </td>
                    <td className="tnum px-2 py-1.5 text-right font-mono">{m.close !== null ? fmtNumber(m.close, 2) : "—"}</td>
                    {([m.ret1d, m.ret1w, m.ret1m, m.ret3m, m.ret1y] as (number | null)[]).map((value, i) => (
                      <td
                        key={i}
                        className={`tnum px-2 py-1.5 text-right font-mono ${i === 1 || i === 3 ? "hidden md:table-cell" : ""}`}
                      >
                        {value !== null ? <DeltaText tone="market" value={value} label={fmtSigned(value, 2, "%")} /> : "—"}
                      </td>
                    ))}
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono text-[12px] lg:table-cell">
                      {fmtCap(m.marketCap)}
                      {m.marketCapSource === "shares_x_price" && (
                        <span className="block text-[10px] text-[var(--dim)]">주식수×가격 보완</span>
                      )}
                    </td>
                    <td className="tnum hidden px-2 py-1.5 text-right font-mono text-[12px] lg:table-cell">{fmtDollarVolume(m.dollarVolume60)}</td>
                    <td className="hidden px-2 py-1.5 text-right text-[12px] font-black sm:table-cell" title={m.gradeReasonKo}>{m.gradeLabelKo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {visible.length === 0 && <p className="py-4 text-sm text-[var(--dim)]">조건에 맞는 종목이 없습니다.</p>}

          {selected && (
            <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h4 className="headline text-[16px] font-black">
                  {selected}{" "}
                  <span className="text-[12px] font-bold text-[var(--dim)]">
                    {members.find((m) => m.symbol === selected)?.name ?? ""}
                    {(() => {
                      const m = members.find((x) => x.symbol === selected);
                      return m ? ` · ${m.gradeLabelKo} (${m.gradeReasonKo})` : "";
                    })()}
                    {chartItem ? ` · 종가 ${chartItem.latestClose !== null ? fmtNumber(chartItem.latestClose, 2) : "—"} (${chartItem.sampleTo ?? "—"}) · 표본 ${chartItem.sampleFrom ?? "—"}~ · ${fmtNumber(chartItem.sampleCount, 0)}거래일` : ""}
                  </span>
                </h4>
                <button type="button" onClick={() => setSelected(null)} className="text-sm font-bold text-[var(--accent)] underline">
                  차트 닫기
                </button>
              </div>
              {chart.isPending ? (
                <p className="py-6 text-sm text-[var(--dim)]">일봉을 불러오는 중입니다…</p>
              ) : chartItem && chartItem.points.length > 0 ? (
                <SeriesChart title={`${selected} 일봉 종가 (최근 약 10년)`} unit="달러" points={chartItem.points} sourceLabel="Nasdaq 공식 API" />
              ) : (
                <p className="py-6 text-sm text-[var(--dim)]">저장된 일봉이 없습니다. 소급 수집 후 표시됩니다.</p>
              )}
            </div>
          )}

          <ul className="mt-3 list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-[var(--dim)]">
            {data.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
          <p className="mt-2 text-[12px] text-[var(--dim)]">
            출처:{" "}
            {data.sources.map((source, i) => (
              <span key={source.url}>
                {i > 0 ? " · " : ""}
                <a href={source.url} target="_blank" rel="noreferrer" className="font-bold text-[var(--accent)] underline">
                  {source.labelKo}
                </a>
              </span>
            ))}
          </p>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- Markets

function MarketsScreen({ data, setNotice, extras, initialSymbol }: { data: Dashboard; setNotice: (m: string) => void; extras: () => ReactNode; initialSymbol?: string }) {
  const [range, setRange] = useState("1년");
  const [selected, setSelected] = useState(initialSymbol ?? "SPY");
  const [group, setGroup] = useState("all");
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<"return" | "vol" | "mdd">("return");
  const symbols = useMemo(() => data.quotes.map((q) => q.symbol), [data.quotes]);
  const panel = useQuery({
    queryKey: ["pricePanel", symbols.join(","), range],
    queryFn: () => api.getPricePanel({ symbols, days: daysOf(range) }),
    enabled: symbols.length > 0,
    staleTime: 5 * 60_000,
  });
  const items = panel.data?.items ?? [];
  const bySymbol = new Map(items.map((i) => [i.symbol, i]));
  const quoteOf = (s: string) => data.quotes.find((q) => q.symbol === s);
  const active = bySymbol.get(selected) ?? items[0];
  const indexSymbols = ["SPY", "QQQ", "DIA", "IWM"].filter((s) => bySymbol.has(s));
  const sectors = data.quotes.filter((q) => q.groupName === "sector");
  const groupLabel: Record<string, string> = {
    index: "지수 추종 ETF",
    sector: "업종 ETF",
    stock: "개별 종목",
    macro: "채권·원자재 ETF",
    watchlist: "관심 종목",
  };
  const visible = data.quotes.filter(
    (q) =>
      (group === "all" || q.groupName === group) &&
      (query.trim() === "" ||
        q.symbol.toLowerCase().includes(query.trim().toLowerCase()) ||
        q.labelKo.includes(query.trim())),
  );
  const sortedVisible = [...visible].sort((x, y) => {
    const a = bySymbol.get(x.symbol);
    const b = bySymbol.get(y.symbol);
    const av = sortKey === "return" ? a?.periodReturnPct : sortKey === "vol" ? a?.volatilityPct : a?.maxDrawdownPct;
    const bv = sortKey === "return" ? b?.periodReturnPct : sortKey === "vol" ? b?.volatilityPct : b?.maxDrawdownPct;
    return (bv ?? -Infinity) - (av ?? -Infinity);
  });

  // Relative indexed chart for the four index ETFs.
  const relDates = useMemo(() => {
    const dates = new Set<string>();
    for (const s of indexSymbols) for (const p of bySymbol.get(s)?.points ?? []) dates.add(p.date);
    return [...dates].sort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.data]);
  const relRows = relDates.map((date) => {
    const row: Record<string, string | number | null> = { x: date, period: date };
    for (const s of indexSymbols) {
      const pts = bySymbol.get(s)?.points ?? [];
      const base = pts[0]?.value;
      const point = pts.find((p) => p.date === date);
      row[s] = base && point ? ((point.value - base) / base) * 100 : null;
    }
    return row;
  });

  return (
    <div>
      <ScreenHead
        eyebrow="EXPLORE · 금융시장 분석"
        title="시장 워크스테이션"
        sub="전체 상장종목을 시가총액·유동성으로 분류하고 등급 순으로 일봉·재무를 수집합니다. 상위 500종목(S&P 500 구성종목)은 그 부분집합으로 시장 폭을 따로 봅니다. 모든 수익률은 배당 제외 가격수익률이며 총수익률로 표시하지 않습니다."
      />
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <RangeChips value={range} onChange={setRange} label="시장 분석 기간" />
        <span className="text-[12px] text-[var(--dim)]">
          기간을 바꾸면 차트·상대 수익률·변동성·최대 낙폭이 실제 일봉으로 다시 계산됩니다.
        </span>
      </div>
      {panel.isPending ? (
        <p className="py-10 text-sm text-[var(--dim)]">일봉 이력을 불러오는 중입니다…</p>
      ) : panel.isError ? (
        <div className="mt-4">
          <EmptyState>
            일봉 패널을 불러오지 못했습니다. 저장 데이터는 그대로입니다.
            <button type="button" onClick={() => void panel.refetch()} className="ml-2 font-bold text-[var(--accent)] underline">
              다시 시도
            </button>
          </EmptyState>
        </div>
      ) : (
        <>
          <div className="mt-4 grid items-start gap-6 xl:grid-cols-2">
            <div className="min-w-0">
              {active && (
                <>
                  <div className="flex flex-wrap items-baseline gap-x-3">
                    <h3 className="headline text-[20px] font-black">
                      {active.symbol} <span className="text-[14px] font-bold text-[var(--dim)]">{quoteOf(active.symbol)?.labelKo ?? active.labelKo}</span>
                    </h3>
                    <span className="tnum font-mono text-sm">
                      종가 {active.latestClose !== null ? fmtNumber(active.latestClose, 2) : "—"} ({active.sampleTo ?? "—"})
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-3 gap-px border border-[var(--border)] bg-[var(--border)] text-center">
                    {[
                      [`${range} 가격수익률`, active.periodReturnPct !== null ? fmtSigned(active.periodReturnPct, 2, "%") : "—"],
                      ["연율 변동성", active.volatilityPct !== null ? `${fmtNumber(active.volatilityPct, 1)}%` : "—"],
                      ["최대 낙폭", active.maxDrawdownPct !== null ? fmtSigned(active.maxDrawdownPct, 1, "%") : "—"],
                    ].map(([label, value]) => (
                      <div key={label} className="bg-[var(--surface)] px-2 py-2">
                        <p className="text-[11px] font-bold text-[var(--dim)]">{label}</p>
                        <p className="tnum mt-0.5 font-mono text-[16px] font-semibold">{value}</p>
                      </div>
                    ))}
                  </div>
                  <p className="mt-1.5 text-[12px] text-[var(--dim)]">
                    표본 <span className="nowrap font-mono">{active.sampleFrom ?? "—"} ~ {active.sampleTo ?? "—"}</span> ·{" "}
                    {fmtNumber(active.sampleCount, 0)}개 거래일
                    {active.drawdownPeakDate ? ` · 낙폭 고점 ${active.drawdownPeakDate} → 저점 ${active.drawdownTroughDate ?? ""}` : ""}
                    {active.limitation ? ` · ${active.limitation}` : ""}
                  </p>
                  <div className="mt-2">
                    <SeriesChart
                      title={`${active.symbol} 일봉 종가`}
                      unit="달러"
                      points={active.points}
                      sourceLabel="Nasdaq 공식 API"
                    />
                  </div>
                </>
              )}
            </div>
            <div className="min-w-0">
              <h3 className="headline text-[20px] font-black">추종 ETF 상대 수익률</h3>
              <p className="mt-0.5 text-[12px] text-[var(--dim)]">
                SPY·QQQ·DIA·IWM 각 기간 시작 종가를 0%로 맞춘 누적 가격 변화(배당 제외).
              </p>
              <div className="mt-2">
                <MultiSeriesChart
                  title={`${range} 누적 가격 변화`}
                  unitLabel="%"
                  rows={relRows}
                  height={260}
                  series={indexSymbols.map((s, i) => ({
                    key: s,
                    label: s,
                    color: SERIES_COLORS[i] ?? "var(--accent)",
                    axis: "left" as const,
                  }))}
                  note="실제 일봉 종가로 계산했습니다. ETF 가격이며 지수 수준이 아닙니다."
                />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-4">
                {indexSymbols.map((s) => {
                  const item = bySymbol.get(s);
                  return (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setSelected(s)}
                      aria-pressed={selected === s}
                      className={`px-2 py-2 text-left ${selected === s ? "bg-[var(--surface-alt)] shadow-[inset_0_0_0_2px_var(--bronze)]" : "bg-[var(--surface)]"}`}
                    >
                      <span className="font-mono text-[12px] font-bold">{s}</span>
                      <span className="tnum block font-mono text-[15px] font-semibold">
                        {item?.periodReturnPct !== null && item?.periodReturnPct !== undefined ? (
                          <DeltaText tone="market" value={item.periodReturnPct} label={fmtSigned(item.periodReturnPct, 2, "%")} />
                        ) : (
                          "—"
                        )}
                      </span>
                      <span className="block text-[10px] text-[var(--dim)]">
                        변동성 {item?.volatilityPct != null ? `${fmtNumber(item.volatilityPct, 1)}%` : "—"} · 낙폭{" "}
                        {item?.maxDrawdownPct != null ? fmtSigned(item.maxDrawdownPct, 1, "%") : "—"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <MarketImpact
            title="기간 성과 결과의 시장 영향"
            items={[
              active && has(active.periodReturnPct) ? {
                label: `${active.symbol} ${range} 수익률 ${sPct(active.periodReturnPct, 2)}`,
                text: active.periodReturnPct > 20
                  ? "기간 중 큰 상승이 있었습니다. 추세가 강한 자산은 자금 유입이 이어질 수 있지만, 기대가 가격에 많이 반영된 상태라 악재에 대한 되돌림 폭도 커집니다. 수익률만으로 앞으로의 기대수익을 읽을 수는 없습니다."
                  : active.periodReturnPct < -15
                    ? "기간 중 큰 하락이 있었습니다. 악재가 상당 부분 반영됐을 수 있지만, 하락 원인이 구조적이면 저점 매수가 더 큰 낙폭으로 이어질 수 있습니다."
                    : "기간 성과가 극단적이지 않아, 방향은 이익 전망과 금리 경로 같은 앞으로의 요인이 정하기 쉽습니다.",
              } : null,
              active ? volatilityImpact(`${active.symbol} 변동성`, active.volatilityPct) : null,
              active ? drawdownImpact(`${active.symbol} 최대 낙폭`, active.maxDrawdownPct) : null,
              (() => {
                const rows = indexSymbols
                  .map((sym) => ({ sym, item: bySymbol.get(sym) }))
                  .filter((r) => has(r.item?.periodReturnPct));
                if (rows.length < 2) return null;
                const sorted = [...rows].sort(
                  (a, b) => (b.item?.periodReturnPct ?? 0) - (a.item?.periodReturnPct ?? 0));
                const best = sorted[0];
                const worst = sorted[sorted.length - 1];
                if (!best || !worst) return null;
                const spread = (best.item?.periodReturnPct ?? 0) - (worst.item?.periodReturnPct ?? 0);
                return {
                  label: `지수 ETF 격차 ${best.sym} vs ${worst.sym} · ${fmtNumber(spread, 1)}%p`,
                  text: best.sym === "QQQ"
                    ? "성장주 중심 지수가 앞서는 구조로, 시장이 성장·AI 같은 장기 이익 기대에 프리미엄을 주는 국면입니다. 이런 구조에서는 실질금리 상승이 상대 성과를 빠르게 뒤집을 수 있습니다."
                    : best.sym === "IWM"
                      ? "소형주가 앞서는 구조로, 경기·신용 여건 개선 기대가 자금 흐름에 반영되는 국면입니다. 소형주는 차입 의존도가 높아 신용 스프레드가 벌어지면 상대 강세가 꺾이기 쉽습니다."
                      : best.sym === "DIA"
                        ? "대형 우량주가 앞서는 구조로, 시장이 방어·현금흐름에 프리미엄을 주는 국면입니다. 위험 선호가 회복되면 성장·소형주로 자금이 이동할 수 있습니다."
                        : "대형주 지수가 앞서는 구조로, 소수 대형주의 이익과 자금 집중이 시장을 이끄는 국면입니다. 지수와 개별 종목 체감의 괴리가 커질 수 있습니다.",
                };
              })(),
            ]}
            caution="기간 수익률은 배당 제외 가격수익률이며 시작점 선택에 민감합니다. 과거 성과가 강했다는 사실은 기대수익이 높다는 뜻이 아니라, 오히려 기대가 가격에 반영됐다는 뜻일 수 있습니다."
          />

          <h3 className="headline mt-8 border-t-2 border-[var(--text)] pt-2 text-[20px] font-black">업종 ETF (11종)</h3>
          <div className="mt-2">
            <SectorHeatmap sectors={sectors} onSelect={(q) => setSelected(q.symbol)} selectedSymbol={selected} />
          </div>
          {(() => {
            const rows = sectors.filter((q) => has(q.changePercent));
            if (rows.length === 0) return null;
            const sorted = [...rows].sort((a, b) => (b.changePercent ?? 0) - (a.changePercent ?? 0));
            const best = sorted[0];
            const worst = sorted[sorted.length - 1];
            const advancers = rows.filter((q) => (q.changePercent ?? 0) > 0).length;
            if (!best || !worst) return null;
            return (
              <MarketImpact
                title="업종 등락의 시장 영향"
                items={[
                  {
                    label: `상승 업종 ${advancers}/${rows.length} · 최강 ${best.labelKo} ${sPct(best.changePercent, 2)} · 최약 ${worst.labelKo} ${sPct(worst.changePercent, 2)}`,
                    text: advancers >= rows.length * 0.8
                      ? "대부분 업종이 함께 오르는 넓은 상승으로, 지수 상승의 질이 좋은 구조입니다. 다만 과열이 쌓이면 차익 매물이 넓게 나올 수 있습니다."
                      : advancers <= rows.length * 0.2
                        ? "대부분 업종이 함께 내리는 넓은 하락으로, 업종 선별보다 시장 전체 요인(금리·정책·위험선호)이 지배하는 국면입니다. 이런 날은 분산 효과가 약해집니다."
                        : "업종 간 방향이 갈리는 로테이션 국면입니다. 금리·원자재·정책 뉴스가 업종별 이익 전망을 다르게 건드리고 있다는 뜻이라, 지수보다 업종 선택이 성과를 좌우합니다.",
                  },
                ]}
                caution="당일 등락은 뉴스와 포지셔닝의 단기 반응입니다. 업종 로테이션이 추세인지 하루짜리 되돌림인지는 기간 수익률과 이익 전망 수정 방향으로 확인해야 합니다."
              />
            );
          })()}

          <FullUniversePanel setNotice={setNotice} />

          <Top500Panel setNotice={setNotice} />

          <h3 className="headline mt-8 border-t-2 border-[var(--text)] pt-2 text-[20px] font-black">
            추적 24종목 기간 성과 <span className="text-[13px] font-bold text-[var(--dim)]">{range} · 가격수익률 기준</span>
          </h3>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              aria-label="종목 검색"
              placeholder="티커·이름 검색"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-44 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm sm:max-w-64"
            />
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="종목 분류">
              <Chip label="전체" active={group === "all"} onClick={() => setGroup("all")} />
              {Object.entries(groupLabel).map(([id, label]) => (
                <Chip key={id} label={label} active={group === id} onClick={() => setGroup(id)} />
              ))}
            </div>
            <label className="flex items-center gap-1.5 text-[13px] font-bold">
              정렬
              <select
                aria-label="성과 정렬 기준"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as typeof sortKey)}
                className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="return">기간 수익률</option>
                <option value="vol">변동성</option>
                <option value="mdd">최대 낙폭</option>
              </select>
            </label>
          </div>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full border-collapse text-sm sm:min-w-[640px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">종목</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">현재가 (Finnhub)</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">당일</th>
                  <th className="px-2 py-1.5 text-right">{range} 수익률</th>
                  <th className="px-2 py-1.5 text-right">변동성</th>
                  <th className="px-2 py-1.5 text-right">최대 낙폭</th>
                  <th className="hidden px-2 py-1.5 text-right md:table-cell">표본</th>
                </tr>
              </thead>
              <tbody>
                {sortedVisible.map((q) => {
                  const item = bySymbol.get(q.symbol);
                  return (
                    <tr key={q.symbol} className={`border-b border-[var(--border)] ${selected === q.symbol ? "bg-[var(--surface-alt)]" : ""}`}>
                      <td className="px-2 py-1.5">
                        <button type="button" onClick={() => setSelected(q.symbol)} className="text-left" aria-label={`${q.symbol} 차트 선택`}>
                          <span className="font-mono font-bold">{q.symbol}</span>{" "}
                          <span className="text-[12px] text-[var(--dim)]">{q.labelKo}</span>
                        </button>
                      </td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono md:table-cell">{q.price !== null ? fmtNumber(q.price, 2) : "—"}</td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono md:table-cell">
                        {q.changePercent !== null ? (
                          <DeltaText tone="market" value={q.changePercent} label={fmtSigned(q.changePercent, 2, "%")} />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="tnum px-2 py-1.5 text-right font-mono font-semibold">
                        {item?.periodReturnPct != null ? (
                          <DeltaText tone="market" value={item.periodReturnPct} label={fmtSigned(item.periodReturnPct, 2, "%")} />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">
                        {item?.volatilityPct != null ? `${fmtNumber(item.volatilityPct, 1)}%` : "—"}
                      </td>
                      <td className="tnum px-2 py-1.5 text-right font-mono">
                        {item?.maxDrawdownPct != null ? fmtSigned(item.maxDrawdownPct, 1, "%") : "—"}
                      </td>
                      <td className="tnum hidden px-2 py-1.5 text-right font-mono text-[12px] text-[var(--dim)] md:table-cell">
                        {item ? `${item.sampleFrom ?? "—"}~` : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {sortedVisible.length === 0 && <p className="py-4 text-sm text-[var(--dim)]">조건에 맞는 종목이 없습니다.</p>}
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">{panel.data?.note}</p>
          <button
            type="button"
            className="mt-3 border border-[var(--border-strong)] px-3 py-2 text-sm font-bold"
            onClick={() => setNotice("시세 새로고침은 상단 데이터 갱신 메뉴에서 실행할 수 있습니다. 실패해도 기존 저장 시세는 유지됩니다.")}
          >
            시세 갱신 안내
          </button>
        </>
      )}
      {extras()}
    </div>
  );
}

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

function IndicatorsScreen({
  data,
  initialId,
  extras,
}: {
  data: Dashboard;
  initialId: string | null;
  extras: (indicatorId: string | null) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("all");
  const [category, setCategory] = useState("all");
  const [range, setRange] = useState("10년");
  const [mode, setMode] = useState<"level" | "index" | "yoy">("level");
  const [selected, setSelected] = useState<string[]>(
    initialId ? [initialId] : ["bea:PCE_PRICE_M", "bls:CUSR0000SA0"],
  );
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
  const toggle = (id: string) =>
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= 4 ? prev : [...prev, id],
    );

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

  const { chartRows, alignFrequency, mixedFrequency } = useMemo(() => {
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

    const bucketMaps = prepared.map((p) => {
      const map = new Map<string, number | null>();
      const indexBase = p.inRange[0]?.value;
      for (const point of p.chartPoints) {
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
    return { chartRows, alignFrequency, mixedFrequency };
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
                  unitLabel={mode === "index" ? "지수 (기간 시작=100)" : mode === "yoy" ? "전년 대비 %" : units.join(" · ")}
                  rows={chartRows}
                  height={300}
                  series={prepared.map((p, i) => ({
                    key: p.id,
                    label: `${p.summary?.titleKo ?? p.id} (${p.summary?.seriesId ?? ""})`,
                    color: SERIES_COLORS[i] ?? "var(--accent)",
                    axis: "left" as const,
                  }))}
                  note={
                    (mode === "yoy"
                      ? "각 관측을 12개월 전 관측과 비교한 변화율입니다(기준 관측이 없거나 오래된 구간은 비웁니다). 금리·스프레드는 % 변화보다 %p 변화가 적절하므로 수준 보기를 함께 확인하세요."
                      : "점은 실제 관측값이며 결측 구간에서는 선이 끊깁니다. 보간값은 만들지 않습니다.") +
                    (mixedFrequency
                      ? ` 관측 빈도가 달라 ${FREQ_LABEL[alignFrequency] ?? alignFrequency} 기간으로 맞추고 각 기간의 마지막 관측값을 표시합니다.`
                      : "")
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

function RegimesScreen({ extras }: { extras: () => ReactNode }) {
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

// ---------------------------------------------------------------- Connect

interface Relation {
  id: string;
  title: string;
  kind: "회계적 근사" | "관측된 관계" | "경제학적 가설";
  fromId: string;
  toId: string;
  fromKind: "indicator" | "price";
  toKind: "indicator" | "price";
  explain: string;
  caution: string;
}

const RELATIONS: Relation[] = [
  {
    id: "nominal-real-be",
    title: "명목금리 ≈ 실질금리 + 손익분기 인플레이션",
    kind: "회계적 근사",
    fromId: "fred:DFII10",
    toId: "fred:T10YIE",
    fromKind: "indicator",
    toKind: "indicator",
    explain: "같은 만기 국채의 명목수익률은 실질수익률과 손익분기 인플레이션의 합에 가깝습니다. 아래에서 공통 관측일의 세 값과 잔차를 직접 대조합니다.",
    caution: "잔차의 원인을 유동성 프리미엄 등으로 단정하지 않습니다. 측정 방식과 시장 유동성이 다른 별도 시계열의 차이일 뿐입니다.",
  },
  {
    id: "policy-10y",
    title: "정책금리와 국채 10년물",
    kind: "관측된 관계",
    fromId: "fred:DFF",
    toId: "fred:DGS10",
    fromKind: "indicator",
    toKind: "indicator",
    explain: "연방기금 실효금리와 10년물 수익률의 수준 상관을 공통 관측일로 계산합니다. 장기금리는 향후 정책 경로 기대와 기간 프리미엄을 함께 반영합니다.",
    caution: "상관은 인과가 아닙니다. 두 시리즈 모두 추세를 가지면 수준 상관이 과장될 수 있습니다.",
  },
  {
    id: "real-spy",
    title: "실질금리와 주가 (SPY)",
    kind: "경제학적 가설",
    fromId: "fred:DFII10",
    toId: "SPY",
    fromKind: "indicator",
    toKind: "price",
    explain: "실질금리 상승은 할인율을 높여 주가에 부담이 될 수 있다는 가설을, 저장 일봉과의 관측 상관으로만 점검합니다.",
    caution: "주가에는 이익·위험선호 등 다른 요인이 함께 작용합니다. 이 화면의 상관은 가설의 검증이 아닙니다.",
  },
  {
    id: "credit-spy",
    title: "신용 스프레드와 주가 (SPY)",
    kind: "관측된 관계",
    fromId: "fred:BAA10YM",
    toId: "SPY",
    fromKind: "indicator",
    toKind: "price",
    explain: "Baa-국채10년 스프레드(1953년 이후 월별)와 SPY 일봉을 월말 값으로 맞춰 상관을 계산합니다.",
    caution: "빈도가 달라 월말 집계 후 공통 월로 계산합니다. 보간은 하지 않습니다.",
  },
  {
    id: "dollar-wti",
    title: "달러지수와 WTI 유가",
    kind: "관측된 관계",
    fromId: "fred:DTWEXBGS",
    toId: "fred:DCOILWTICO",
    fromKind: "indicator",
    toKind: "indicator",
    explain: "무역가중 달러지수와 WTI 현물가의 공통 관측일 상관을 계산합니다.",
    caution: "공급 충격과 수요 요인이 함께 움직이므로 방향을 하나의 원인으로 설명하지 않습니다.",
  },
  {
    id: "nfci-spy",
    title: "금융여건지수 NFCI와 주가 (SPY)",
    kind: "관측된 관계",
    fromId: "fred:NFCI",
    toId: "SPY",
    fromKind: "indicator",
    toKind: "price",
    explain: "NFCI(1971년 이후, 0보다 크면 평균보다 긴축적)와 SPY의 월말 기준 상관을 계산합니다.",
    caution: "NFCI 자체가 주가·스프레드 등 시장 변수를 포함하므로 기계적 상관이 섞여 있습니다.",
  },
];

function ConnectScreen({ data, openIndicator }: { data: Dashboard; openIndicator: (id: string) => void }) {
  const [relationId, setRelationId] = useState(RELATIONS[0]?.id ?? "");
  const relation = RELATIONS.find((r) => r.id === relationId) ?? RELATIONS[0];
  const analysis = useQuery({ queryKey: ["analysis"], queryFn: () => api.getAnalysis({}) });
  const stats = useQuery({
    queryKey: ["connect-stats", relation?.id],
    queryFn: () =>
      api.getHistoricalStats({
        kind: relation?.fromKind ?? "indicator",
        id: relation?.fromId ?? "fred:DGS10",
        correlateKind: relation?.toKind ?? "indicator",
        correlateId: relation?.toId ?? "fred:T10YIE",
      }),
    enabled: Boolean(relation),
  });
  const nodes: { id: string; label: string; ind?: Indicator }[] = [
    { id: "fred:DFF", label: "정책금리 (실효 연방기금)", ind: byId(data, "fred:DFF") },
    { id: "fred:DGS10", label: "국채 10년물 명목금리", ind: byId(data, "fred:DGS10") },
    { id: "fred:DFII10", label: "실질금리 10년", ind: byId(data, "fred:DFII10") },
    { id: "fred:T10YIE", label: "손익분기 인플레이션 10년", ind: byId(data, "fred:T10YIE") },
    { id: "fred:BAA10YM", label: "Baa 신용 스프레드", ind: byId(data, "fred:BAA10YM") },
    { id: "fred:NFCI", label: "금융여건 NFCI", ind: byId(data, "fred:NFCI") },
    { id: "fred:DTWEXBGS", label: "달러지수", ind: byId(data, "fred:DTWEXBGS") },
    { id: "fred:DCOILWTICO", label: "WTI 유가", ind: byId(data, "fred:DCOILWTICO") },
  ];
  const spy = data.quotes.find((q) => q.symbol === "SPY");
  const a = analysis.data;

  return (
    <div>
      <ScreenHead
        eyebrow="CONNECT · 경제 관계 탐색"
        title="관계의 종류를 구분해 봅니다"
        sub="회계적 근사, 관측된 상관, 경제학적 가설은 서로 다른 증거 수준입니다. 단순 직렬 인과로 연결하지 않으며, 각 관계의 계산 기간과 표본 수를 함께 표시합니다."
      />
      <div className="mt-4 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
        {nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            onClick={() => openIndicator(node.id)}
            className="bg-[var(--surface)] px-3 py-2.5 text-left hover:bg-[var(--surface-alt)]"
            aria-label={`${node.label} 장기 지표에서 보기`}
          >
            <span className="block text-[12px] font-bold leading-snug">{node.label}</span>
            <span className="tnum mt-1 block font-mono text-[17px] font-semibold">
              {node.ind?.latestValue != null
                ? `${fmtNumber(node.ind.latestValue, 2)}${node.ind.unit === "%" || node.ind.unit === "%p" ? node.ind.unit : ""}`
                : "—"}
            </span>
            <span className="block text-[11px] text-[var(--dim)]">관측 {node.ind?.latestPeriod ?? "없음"}</span>
          </button>
        ))}
        <div className="bg-[var(--surface)] px-3 py-2.5">
          <span className="block text-[12px] font-bold leading-snug">주가 SPY (추종 ETF)</span>
          <span className="tnum mt-1 block font-mono text-[17px] font-semibold">
            {spy?.price != null ? fmtNumber(spy.price, 2) : "—"}
          </span>
          <span className="block text-[11px] text-[var(--dim)]">
            {spy?.changePercent != null ? fmtSigned(spy.changePercent, 2, "%") : ""} · 지수 수준 아님
          </span>
        </div>
      </div>

      <div className="mt-5 grid items-start gap-6 lg:grid-cols-[340px_minmax(0,1fr)]">
        <div>
          <h3 className="headline text-[18px] font-black">관계 선택</h3>
          <ul className="mt-2 border border-[var(--border)]">
            {RELATIONS.map((r) => (
              <li key={r.id} className="border-b border-[var(--border)] last:border-b-0">
                <button
                  type="button"
                  onClick={() => setRelationId(r.id)}
                  aria-pressed={relation?.id === r.id}
                  className={`block w-full px-3 py-2.5 text-left ${relation?.id === r.id ? "bg-[var(--surface-alt)] shadow-[inset_3px_0_0_var(--bronze)]" : "bg-[var(--surface)]"}`}
                >
                  <span className="block text-sm font-bold leading-snug">{r.title}</span>
                  <span className="mt-0.5 inline-block border border-[var(--border-strong)] px-1.5 py-px text-[11px] font-bold text-[var(--dim)]">
                    {r.kind}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0">
          {relation && (
            <>
              <h3 className="headline text-[22px] font-black leading-tight">{relation.title}</h3>
              <p className="mt-1 inline-block border border-[var(--bronze)] px-2 py-0.5 text-[12px] font-bold text-[var(--accent)]">
                {relation.kind}
              </p>
              <p className="mt-2 text-sm leading-relaxed">{relation.explain}</p>
              {relation.id === "nominal-real-be" && a && (
                <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
                  <p className="text-[12px] font-bold text-[var(--dim)]">
                    공통 관측일 <span className="nowrap font-mono">{a.rates.decompositionDate ?? "—"}</span>
                  </p>
                  <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
                    {[
                      ["명목금리 DGS10", a.rates.nominal10],
                      ["실질금리 DFII10", a.rates.real10],
                      ["손익분기 T10YIE", a.rates.breakeven],
                      ["잔차 (명목 − 실질 − 손익분기)", a.rates.identityDiff],
                    ].map(([label, value]) => (
                      <div key={label as string}>
                        <p className="text-[11px] font-bold text-[var(--dim)]">{label}</p>
                        <p className="tnum mt-0.5 font-mono text-[18px] font-semibold">
                          {typeof value === "number" ? `${fmtNumber(value, 2)}%` : "—"}
                        </p>
                      </div>
                    ))}
                  </div>
                  <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">{a.rates.formula}</p>
                </div>
              )}
              <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3" aria-live="polite">
                {stats.isPending ? (
                  <p className="text-sm text-[var(--dim)]">공통 관측 구간에서 상관을 계산 중입니다…</p>
                ) : stats.data?.correlation ? (
                  <>
                    <p className="text-[12px] font-bold text-[var(--dim)]">관측 상관 (수준값)</p>
                    <p className="tnum mt-1 font-mono text-[26px] font-semibold leading-none">
                      {stats.data.correlation.value !== null ? fmtNumber(stats.data.correlation.value, 3) : "계산 불가"}
                    </p>
                    <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                      공통 구간{" "}
                      <span className="nowrap font-mono">
                        {stats.data.correlation.commonFrom ?? "—"} ~ {stats.data.correlation.commonTo ?? "—"}
                      </span>{" "}
                      · 표본 {fmtNumber(stats.data.correlation.n, 0)}개 · {stats.data.correlation.method}
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-[var(--dim)]">공통 관측이 부족해 상관을 계산하지 않았습니다.</p>
                )}
              </div>
              <MarketImpact
                title="이 관계가 시장에 전달되는 경로"
                items={[
                  stats.data?.correlation
                    ? correlationImpact(
                        relation.title.split("와 ")[0] ?? relation.title,
                        relation.title,
                        stats.data.correlation.value,
                        stats.data.correlation.n,
                      )
                    : null,
                  {
                    label: relation.kind,
                    text: relation.id === "nominal-real-be"
                      ? "명목금리 변화가 실질금리 주도인지 손익분기 주도인지에 따라 주식 반응이 갈립니다. 실질금리 주도 상승은 할인율 부담으로, 손익분기 주도 상승은 물가 우려와 정책 긴축 기대로 전달됩니다. 분해해서 읽는 것이 이 관계의 시장 활용법입니다."
                      : relation.id === "policy-10y"
                        ? "정책금리 기대가 장기금리를 움직이면 할인율과 차입 비용이 함께 변해 배수와 신용에 전달됩니다. 장기금리가 정책 기대와 다르게 움직이면 기간 프리미엄·발행 수급이 원인일 수 있어, 주식 반응도 달라집니다."
                        : relation.id === "real-spy"
                          ? "실질금리 상승은 미래 이익의 현재가치를 낮춰 고배수 종목부터 압박합니다. 다만 실질금리 상승의 배경이 성장 개선이면 이익 상향이 이를 상쇄할 수 있어, 상승 원인 구분이 핵심입니다."
                          : relation.id === "credit-spy"
                            ? "스프레드 확대는 차입 비용 상승과 위험 회피를 동시에 뜻해, 주식 하락과 겹치면 강제 매도가 증폭될 수 있습니다. 스프레드가 먼저 벌어지는지 주가가 먼저 내리는지가 충격의 성격을 가릅니다."
                            : relation.id === "dollar-wti"
                              ? "달러와 유가의 관계는 물가·해외 이익·원자재 섹터로 전달됩니다. 달러 강세와 유가 하락이 겹치면 물가 부담은 줄지만 신흥국·원자재 자산에는 부담이 됩니다."
                              : "금융여건이 조여지면 차입·발행 비용이 올라 이익과 자사주 여력이 줄고, 완화되면 배수와 스프레드가 함께 지지됩니다. 지수 자체가 시장 변수를 포함하므로 기계적 연동을 감안해야 합니다.",
                  },
                ]}
              />
              <p className="mt-3 border-l-2 border-[var(--warn)] pl-3 text-sm leading-relaxed">
                <strong>해석의 한계</strong> · {relation.caution}
              </p>
              <p className="mt-2 text-[12px] text-[var(--dim)]">
                관측 사실(저장 수치와 상관), 경제적 해석(전달 경로 설명), 미검증 가설을 위 배지와 문단으로 구분합니다.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Politics

function PoliticsScreen(props: ShellProps) {
  const [branch, setBranch] = useState<"all" | "exec" | "congress" | "fed" | "world">("all");
  const policy = useQuery({ queryKey: ["policy", "all"], queryFn: () => api.getPolicy({ kind: "all" }) });
  const news = useQuery({
    queryKey: ["news-politics"],
    queryFn: () => api.getNews({ category: "politics", limit: 30 }),
  });
  const worldNews = useQuery({
    queryKey: ["news-world"],
    queryFn: () => api.getNews({ category: "world", limit: 20 }),
  });
  const items = policy.data?.items ?? props.data.policy;
  const branchOf = (kind: string) =>
    kind === "executive_order" || kind === "presidential" || kind === "rule" || kind === "proposed_rule" || kind === "notice"
      ? "exec"
      : kind === "bill"
        ? "congress"
        : kind.startsWith("fed") || kind.startsWith("fomc")
          ? "fed"
          : "world";
  const visiblePolicy = items.filter((i) => branch === "all" || branchOf(i.kind) === branch);
  const visibleNews =
    branch === "world"
      ? (worldNews.data?.items ?? [])
      : branch === "all"
        ? [...(news.data?.items ?? []), ...(worldNews.data?.items ?? [])].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
        : (news.data?.items ?? []);

  return (
    <div>
      <ScreenHead
        eyebrow="READ · 정치 및 정책"
        title="행정부 · 의회 · 연준 · 국제정세"
        sub="검증된 정치 뉴스와 공식 정책 문서, Congress.gov 법안 진행 단계를 한 화면에서 추적합니다. 발의·위원회·본회의 통과·서명·법률 발효를 구분합니다."
      />
      <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label="정치 분야">
        {(
          [
            ["all", "전체"],
            ["exec", "행정부·규제"],
            ["congress", "의회·입법"],
            ["fed", "연준"],
            ["world", "국제정세"],
          ] as [typeof branch, string][]
        ).map(([id, label]) => (
          <Chip key={id} label={label} active={branch === id} onClick={() => setBranch(id)} />
        ))}
      </div>
      <div className="mt-4 grid items-start gap-x-10 lg:grid-cols-2">
        <section aria-label="정치 뉴스" className="min-w-0">
          <h3 className="headline border-t-2 border-[var(--text)] pt-2 text-[19px] font-black">주요 뉴스</h3>
          {visibleNews.length === 0 ? (
            <p className="py-4 text-sm text-[var(--dim)]">이 분야의 저장 뉴스가 없습니다. 뉴스 수집·검증을 실행하세요.</p>
          ) : (
            visibleNews.slice(0, 12).map((item) => (
              <NewsRow key={item.id} item={item} onOpen={props.onOpenNews} onToggleBookmark={props.onToggleBookmark} />
            ))
          )}
        </section>
        <section aria-label="공식 정책 문서" className="min-w-0">
          <h3 className="headline border-t-2 border-[var(--text)] pt-2 text-[19px] font-black">
            공식 문서·정책 타임라인
          </h3>
          {visiblePolicy.length === 0 ? (
            <p className="py-4 text-sm text-[var(--dim)]">저장된 공식 문서가 없습니다.</p>
          ) : (
            <ul>
              {visiblePolicy.slice(0, 30).map((item) => (
                <li key={item.id} className="border-b border-[var(--border)] py-2.5">
                  <p className="flex flex-wrap gap-x-2 text-[11px] font-bold text-[var(--dim)]">
                    <span className="text-[var(--accent)]">{POLICY_KIND_LABELS[item.kind] ?? item.kind}</span>
                    {item.agency && <span>{item.agency}</span>}
                    <span className="nowrap font-mono">{item.publishedAt ? fmtDateOnly(item.publishedAt) : "날짜 미제공"}</span>
                    {item.effectiveDate && <span>발효 {item.effectiveDate}</span>}
                    {item.commentCloseDate && <span>의견 마감 {item.commentCloseDate}</span>}
                  </p>
                  <a href={item.url} target="_blank" rel="noreferrer" className="mt-0.5 block text-sm font-bold leading-snug hover:underline">
                    {item.title}
                  </a>
                  {item.summary && <p className="mt-0.5 line-clamp-2 text-[13px] leading-relaxed text-[var(--dim)]">{item.summary}</p>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <div className="mt-6">
        <BillsPanel onOpenNews={(id) => {
          const item = [...(news.data?.items ?? []), ...props.data.news].find((n) => n.id === id);
          if (item) props.onOpenNews(item);
        }} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Companies

function CompaniesScreen(props: ShellProps & { initialTicker?: string }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [ticker, setTicker] = useState(props.initialTicker ?? "NVDA");
  const [range, setRange] = useState("5년");
  const [newTicker, setNewTicker] = useState("");
  const [addError, setAddError] = useState("");
  const stocks = props.data.quotes.filter(
    (q) => q.groupName === "stock" || q.groupName === "watchlist" || ["AAPL", "NVDA", "MSFT"].includes(q.symbol),
  );
  // Financial analysis covers the full listed-equity universe, not just
  // the core/watchlist chips: search runs over every listed common/ADR
  // company and any of them can be opened (financials auto-collect).
  const coverage = useQuery({
    queryKey: ["financialCoverage"],
    queryFn: () => api.getFinancialCoverage({}),
    staleTime: 5 * 60_000,
  });
  const members = coverage.data?.members ?? [];
  const member = members.find((m) => m.symbol === ticker);
  const searchResults = query.trim() === ""
    ? []
    : members
        .filter(
          (m) =>
            m.symbol.toLowerCase().includes(query.trim().toLowerCase()) ||
            m.name.toLowerCase().includes(query.trim().toLowerCase()),
        )
        .slice(0, 30);
  // Repeated bulk collection: run missing-only batches of 25 back to back
  // until every constituent has financials, showing progress each round.
  // Each company is saved as it finishes, so stopping (or closing the
  // page) loses nothing; the next run resumes from the remaining ones.
  const [collecting, setCollecting] = useState(false);
  const [collectRound, setCollectRound] = useState(0);
  const collectStopRef = useRef(false);
  async function runCollectRepeatedly() {
    if (collecting) return;
    collectStopRef.current = false;
    setCollecting(true);
    setCollectRound(0);
    let rounds = 0;
    let collectedCompanies = 0;
    let collectedFacts = 0;
    let lastWith = coverage.data?.withFinancials ?? 0;
    try {
      while (!collectStopRef.current && rounds < 40) {
        const result = await api.collectFinancialsBatch({
          maxCompanies: 25,
          maxBatches: 1,
          onlyMissing: true,
        });
        rounds += 1;
        collectedCompanies += result.attempted;
        collectedFacts += result.total;
        setCollectRound(rounds);
        await queryClient.invalidateQueries({ queryKey: ["financialCoverage"] });
        if (result.complete) {
          props.setNotice(
            `일괄 수집 반복 완료: ${rounds}회 반복해 ${collectedCompanies}개 기업 재무 ${fmtNumber(collectedFacts, 0)}건을 수집했습니다. 재무 보유 ${result.withFinancials}/${result.memberCount}개 기업으로 전 기업 완료입니다.`,
          );
          break;
        }
        if (result.attempted === 0) {
          props.setNotice(result.message);
          break;
        }
        props.setNotice(
          `일괄 수집 반복 중… ${rounds}회차 완료, 재무 보유 ${result.withFinancials}/${result.memberCount}개 기업 (미수집 ${result.remaining}개)`,
        );
        // No coverage gain and every attempt failed: remaining companies
        // are persistent failures; stop instead of retrying them forever.
        if (result.withFinancials <= lastWith && result.failures.length >= result.attempted) {
          props.setNotice(
            `일괄 수집 반복을 멈췄습니다. 남은 ${result.remaining}개 기업은 수집에 실패하고 있습니다: ${result.failures[0] ?? "사유는 기업 검색에서 확인하세요."}`,
          );
          break;
        }
        lastWith = result.withFinancials;
      }
      if (collectStopRef.current) {
        props.setNotice(
          `일괄 수집 반복을 중단했습니다. ${rounds}회 반복해 ${collectedCompanies}개 기업을 수집했고, 다시 실행하면 남은 기업부터 이어서 수집합니다.`,
        );
      }
    } catch (error) {
      props.setNotice(
        `재무 일괄 수집 실패: ${error instanceof Error ? error.message : String(error)} (이미 수집된 기업은 저장됐고, 다시 실행하면 남은 기업부터 이어서 수집합니다.)`,
      );
    } finally {
      setCollecting(false);
      await queryClient.invalidateQueries();
    }
  }
  const quote = props.data.quotes.find((q) => q.symbol === ticker);
  const pricePanel = useQuery({
    queryKey: ["pricePanel", ticker, range],
    queryFn: () => api.getPricePanel({ symbols: [ticker], days: daysOf(range) }),
    staleTime: 5 * 60_000,
  });
  const secState = useQuery({ queryKey: ["secState", ticker], queryFn: () => api.getState({ ticker }) });
  const filings = (secState.data?.filings ?? []).filter((f) => f.ticker === ticker).slice(0, 12);
  const companyNews = useQuery({
    queryKey: ["news-companies", ticker],
    queryFn: () => api.getNews({ category: "companies", query: ticker, limit: 10 }),
  });
  const calendar = useQuery({
    queryKey: ["calendar", "companies"],
    queryFn: () => api.getCalendar({ pastDays: 0, futureDays: 180 }),
  });
  const earnings = (calendar.data?.items ?? []).filter(
    (i) => i.kind === "earnings" && i.titleKo.startsWith(`${ticker} `),
  );
  const addWatch = useMutation({
    mutationFn: (symbol: string) => api.addWatch({ ticker: symbol }),
    onSuccess: (_result, symbol) => {
      setAddError("");
      setNewTicker("");
      setTicker(symbol);
      props.setNotice(`${symbol}을(를) 관심 기업에 추가했습니다. 시세·공시는 다음 수집부터 반영됩니다.`);
    },
    onError: (error) => setAddError(error instanceof Error ? error.message : "관심 기업 추가에 실패했습니다."),
    onSettled: () => queryClient.invalidateQueries(),
  });
  const removeWatch = useMutation({
    mutationFn: (symbol: string) => api.removeWatch({ ticker: symbol }),
    onSuccess: (_result, symbol) => props.setNotice(`${symbol} 관심 기업을 해제했습니다. 저장된 공시·재무·일봉 이력은 유지됩니다.`),
    onSettled: () => queryClient.invalidateQueries(),
  });
  const panel = pricePanel.data?.items[0];
  const isWatch = props.data.watchlist.includes(ticker);

  return (
    <div>
      <ScreenHead
        eyebrow="EXPLORE · 기업 재무 분석"
        title="기업 검색과 재무제표"
        sub="전체 상장 보통주·ADR을 검색해 주가·SEC XBRL 정규화 재무·공시·실적 일정을 함께 봅니다. 재무가 아직 없는 기업을 열면 SEC에서 자동으로 수집합니다. 재무 수치는 원래 XBRL 개념·공시 번호·제출일을 보존합니다."
      />
      <div className="mt-4 flex flex-wrap items-start gap-2">
        <input
          aria-label="전체종목 기업 검색"
          placeholder="전체종목 티커·기업명 검색 (예: JPM, Pfizer)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-44 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm sm:max-w-96"
        />
        <form
          className="flex flex-wrap items-start gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const symbol = newTicker.trim().toUpperCase();
            if (!symbol) {
              setAddError("추가할 티커를 입력하세요.");
              return;
            }
            addWatch.mutate(symbol);
          }}
        >
          <label className="sr-only" htmlFor="add-ticker">관심 기업 티커</label>
          <input
            id="add-ticker"
            placeholder="관심 기업 티커 (예: AMZN)"
            value={newTicker}
            onChange={(e) => setNewTicker(e.target.value)}
            className="w-48 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm uppercase"
          />
          <button type="submit" disabled={addWatch.isPending} className="bg-[var(--text)] px-3 py-2 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {addWatch.isPending ? "추가 중…" : "관심 기업 추가"}
          </button>
          {addError && <p className="w-full text-[13px] font-bold text-[var(--bad)]" role="alert">{addError}</p>}
        </form>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-[var(--dim)]">
        <span>
          {coverage.data
            ? `재무 보유 ${fmtNumber(coverage.data.withFinancials, 0)}/${fmtNumber(coverage.data.memberCount, 0)}개 기업 · XBRL 사실 ${fmtNumber(coverage.data.totalFacts, 0)}건`
            : "재무 커버리지 확인 중…"}
          {coverage.data && coverage.data.withFinancials < coverage.data.memberCount
            ? " · 일괄 수집 반복 실행으로 미수집 기업을 한 번에 채울 수 있고, 평일 SEC 정기 수집도 10개 기업씩 이어서 수집합니다"
            : coverage.data
              ? " · 전 기업 재무 보유 완료"
              : ""}
        </span>
        <button
          type="button"
          disabled={collecting || (coverage.data !== undefined && coverage.data.withFinancials >= coverage.data.memberCount)}
          onClick={() => void runCollectRepeatedly()}
          className="border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-1 text-[12px] font-bold text-[var(--text)] disabled:opacity-50"
        >
          {collecting
            ? `일괄 수집 반복 중… (${collectRound}회차 완료)`
            : coverage.data && coverage.data.withFinancials >= coverage.data.memberCount
              ? "전 기업 재무 보유 완료"
              : "빈 재무 일괄 수집 반복 실행"}
        </button>
        {collecting && (
          <button
            type="button"
            onClick={() => { collectStopRef.current = true; }}
            className="border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-1 text-[12px] font-bold text-[var(--bad)]"
          >
            반복 중단
          </button>
        )}
      </div>
      {query.trim() !== "" && (
        <ul className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]" aria-label="기업 검색 결과">
          {searchResults.map((m) => (
            <li key={m.symbol}>
              <button
                type="button"
                onClick={() => { setTicker(m.symbol); setQuery(""); }}
                className="flex w-full flex-wrap items-baseline gap-x-2 px-2 py-2 text-left text-sm hover:bg-[var(--surface-alt)]"
                aria-label={`${m.symbol} ${m.name} 재무 분석 열기`}
              >
                <span className="font-mono font-bold">{m.symbol}</span>
                <span>{m.name}</span>
                <span className="text-[12px] text-[var(--dim)]">
                  {m.gradeLabelKo}{m.inSp500 ? " · S&P 500" : ""} · {m.sector ?? ""}
                  {m.factCount > 0
                    ? ` · 재무 ${fmtNumber(m.factCount, 0)}건 보유`
                    : " · 재무 미수집 (열면 자동 수집)"}
                  {m.financialError ? ` · 최근 수집 오류: ${m.financialError}` : ""}
                </span>
              </button>
            </li>
          ))}
          {searchResults.length === 0 && (
            <li className="px-2 py-2 text-sm text-[var(--dim)]">
              {coverage.isPending ? "전체종목 목록을 불러오는 중입니다…" : "전체 상장종목에 없는 티커·기업명입니다."}
            </li>
          )}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="기업 선택">
        {stocks.map((q) => (
          <Chip
            key={q.symbol}
            label={`${q.symbol} ${q.price !== null ? fmtNumber(q.price, 2) : ""}`}
            active={ticker === q.symbol}
            onClick={() => setTicker(q.symbol)}
          />
        ))}
      </div>

      <div className="mt-5 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b-2 border-[var(--text)] pb-2">
        <h3 className="headline text-[26px] font-black">
          {ticker} <span className="text-[15px] font-bold text-[var(--dim)]">{quote?.name ?? member?.name ?? quote?.labelKo ?? ""}</span>
        </h3>
        {quote?.price != null && (
          <span className="tnum font-mono text-[18px] font-semibold">
            {fmtNumber(quote.price, 2)} {quote.currency ?? "USD"}{" "}
            {quote.changePercent !== null && (
              <DeltaText tone="market" value={quote.changePercent} label={fmtSigned(quote.changePercent, 2, "%")} />
            )}
          </span>
        )}
        <span className="text-[12px] text-[var(--dim)]">
          {quote?.asOf ? `기준 ${fmtKst(quote.asOf)} 한국 시간 · Finnhub` : "시세 기준 시각 미제공"}
          {isWatch ? " · 관심 기업" : ""}
        </span>
        {isWatch && (
          <button
            type="button"
            onClick={() => removeWatch.mutate(ticker)}
            disabled={removeWatch.isPending}
            className="border border-[var(--border-strong)] px-2.5 py-1 text-[12px] font-bold disabled:opacity-50"
          >
            관심 해제
          </button>
        )}
      </div>

      <div className="mt-3">
        <RangeChips value={range} onChange={setRange} label="기업 주가 기간" />
      </div>
      {pricePanel.isPending ? (
        <p className="py-6 text-sm text-[var(--dim)]">일봉을 불러오는 중입니다…</p>
      ) : panel && panel.points.length >= 2 ? (
        <>
          <p className="mt-2 text-[13px] text-[var(--dim)]">
            {range} 가격수익률{" "}
            <strong className="tnum font-mono text-[var(--text)]">
              {panel.periodReturnPct !== null ? fmtSigned(panel.periodReturnPct, 2, "%") : "—"}
            </strong>{" "}
            · 변동성 {panel.volatilityPct !== null ? `${fmtNumber(panel.volatilityPct, 1)}%` : "—"} · 최대 낙폭{" "}
            {panel.maxDrawdownPct !== null ? fmtSigned(panel.maxDrawdownPct, 1, "%") : "—"} · 표본{" "}
            <span className="nowrap font-mono">{panel.sampleFrom} ~ {panel.sampleTo}</span> ({fmtNumber(panel.sampleCount, 0)}거래일)
            {panel.limitation ? ` · ${panel.limitation}` : ""}
          </p>
          <div className="mt-2">
            <SeriesChart title={`${ticker} 일봉 종가 (배당 제외)`} unit="달러" points={panel.points} sourceLabel="Nasdaq 공식 API" />
          </div>
          <MarketImpact
            title={`${ticker} 가격 결과의 시장 영향`}
            items={[
              has(panel.periodReturnPct) ? {
                label: `${range} 가격수익률 ${sPct(panel.periodReturnPct, 2)}`,
                text: panel.periodReturnPct > 30
                  ? "기간 중 큰 상승이 있었습니다. 이익 전망 상향이 동반됐는지, 배수 확장만으로 올랐는지에 따라 지속성이 다릅니다. 배수 주도 상승은 금리 상승에 취약합니다."
                  : panel.periodReturnPct < -30
                    ? "기간 중 큰 하락이 있었습니다. 시장이 이익 전망 하향이나 구조적 위험을 반영한 것인지, 과잉 반응인지가 반등 가능성을 가릅니다."
                    : "기간 성과가 극단적이지 않아, 방향은 실적·가이던스와 금리 경로가 정하기 쉽습니다.",
              } : null,
              volatilityImpact(`${ticker} 변동성`, panel.volatilityPct),
              drawdownImpact(`${ticker} 최대 낙폭`, panel.maxDrawdownPct),
              quote && has(quote.changePercent) && Math.abs(quote.changePercent) >= 3 ? {
                label: `당일 등락 ${sPct(quote.changePercent, 2)}`,
                text: "하루 움직임이 커 종목 고유 뉴스나 시장 전체 충격이 반영되고 있습니다. 거래량과 섹터 동반 여부를 확인하면 종목 요인과 시장 요인을 구분할 수 있습니다. 큰 등락 뒤에는 변동성이 이어지는 경향이 있어 비중 관리가 중요합니다.",
              } : null,
            ]}
          />
        </>
      ) : (
        <div className="mt-3">
          <EmptyState>{ticker}의 저장 일봉이 아직 없습니다. 전체 새로고침의 Nasdaq 수집 후 표시됩니다.</EmptyState>
        </div>
      )}

      {earnings.length > 0 && (
        <section aria-label="실적 일정" className="mt-5">
          <h4 className="headline text-[17px] font-black">실적 일정</h4>
          <ul className="mt-1">
            {earnings.map((item) => (
              <li key={item.id} className="flex flex-wrap gap-x-3 border-b border-[var(--border)] py-2 text-sm">
                <span className="nowrap font-mono font-bold">{item.eventDate}</span>
                <span className="font-bold">{item.titleKo}</span>
                <span className="text-[var(--dim)]">
                  {item.confirmed ? "확정" : "벤더 일정 · IR 확정 전"}
                  {item.consensusValue !== null
                    ? ` · EPS 예상 ${fmtNumber(item.consensusValue, 2)} (Finnhub 비GAAP 컨센서스)`
                    : " · EPS 예상 미제공"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="mt-6">
        <CompanyFinancialsPanel ticker={ticker} />
      </div>

      <div className="mt-6 grid items-start gap-x-10 lg:grid-cols-2">
        <section aria-label="SEC 공시" className="min-w-0">
          <h4 className="headline border-t-2 border-[var(--text)] pt-2 text-[17px] font-black">최근 SEC 공시</h4>
          {filings.length === 0 ? (
            <p className="py-3 text-sm text-[var(--dim)]">
              {ticker}의 저장 공시가 없습니다. SEC 수집 대상은 추적·관심 기업이며, 수집 후 원문 링크와 함께 표시됩니다.
            </p>
          ) : (
            <ul>
              {filings.map((f) => (
                <li key={f.accessionNumber} className="border-b border-[var(--border)] py-2">
                  <p className="text-[11px] font-bold text-[var(--dim)]">
                    <span className="font-mono">{f.form}</span> · 제출 {f.filingDate}
                    {f.reportDate ? ` · 보고기간 ${f.reportDate}` : ""}
                  </p>
                  <a
                    href={f.documentUrl ?? f.indexUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm font-bold leading-snug hover:underline"
                  >
                    {f.primaryDocDescription ?? f.form} 원문
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-label="기업 뉴스" className="min-w-0">
          <h4 className="headline border-t-2 border-[var(--text)] pt-2 text-[17px] font-black">관련 뉴스</h4>
          {(companyNews.data?.items ?? []).length === 0 ? (
            <p className="py-3 text-sm text-[var(--dim)]">{ticker} 관련 저장 뉴스가 없습니다.</p>
          ) : (
            (companyNews.data?.items ?? []).map((item) => (
              <NewsRow key={item.id} item={item} onOpen={props.onOpenNews} onToggleBookmark={props.onToggleBookmark} />
            ))
          )}
        </section>
      </div>
      {props.renderCompaniesExtras(ticker)}
    </div>
  );
}

// ---------------------------------------------------------------- Reports

function ReportsScreen(props: ShellProps) {
  const [query, setQuery] = useState("");
  const workspace = useQuery({
    queryKey: ["researchWorkspace"],
    queryFn: () => api.getResearchWorkspace({}),
  });
  const reports = workspace.data?.workspace.reports ?? [];
  const q = query.trim().toLowerCase();
  const matches = q
    ? reports.flatMap((report) =>
        report.findings
          .filter(
            (f) =>
              f.heading.toLowerCase().includes(q) ||
              f.body.toLowerCase().includes(q) ||
              report.title.toLowerCase().includes(q),
          )
          .map((f) => ({ reportId: report.id as ResearchReportId, reportTitle: report.title, title: f.heading, body: f.body })),
      )
    : [];
  return (
    <div>
      <ScreenHead
        eyebrow="READ · 종합 연구 보고서"
        title="리서치 보고서와 아카이브"
        sub="저장 데이터로 계산한 세 보고서와 자체 감사 결과를 열람합니다. 검색어로 보고서 발견 항목을 찾을 수 있습니다."
      />
      <div className="mt-4 flex flex-wrap gap-2">
        <input
          aria-label="보고서 검색"
          placeholder="보고서 내용 검색 (예: 실질금리, 신용)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-52 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm sm:max-w-md"
        />
        {q && <span className="self-center text-[13px] text-[var(--dim)]">발견 항목 {matches.length}건</span>}
      </div>
      {q && (
        <ul className="mt-2 border border-[var(--border)]" aria-label="보고서 검색 결과">
          {matches.slice(0, 20).map((m, i) => (
            <li key={`${m.reportId}-${i}`} className="border-b border-[var(--border)] last:border-b-0">
              <button
                type="button"
                onClick={() => props.onResearchReportIdChange(m.reportId)}
                className="block w-full bg-[var(--surface)] px-3 py-2.5 text-left hover:bg-[var(--surface-alt)]"
              >
                <span className="block text-[11px] font-bold text-[var(--accent)]">{m.reportTitle}</span>
                <span className="block text-sm font-bold leading-snug">{m.title}</span>
                <span className="mt-0.5 line-clamp-2 block text-[13px] leading-relaxed text-[var(--dim)]">{m.body}</span>
              </button>
            </li>
          ))}
          {matches.length === 0 && <li className="px-3 py-4 text-sm text-[var(--dim)]">검색 결과가 없습니다.</li>}
        </ul>
      )}
      <ResearchView
        setNotice={props.setNotice}
        reportId={props.researchReportId}
        onReportIdChange={props.onResearchReportIdChange}
      />
    </div>
  );
}

// ---------------------------------------------------------------- Calendar

const CAL_SOURCE_LABEL: Record<string, string> = {
  bls: "BLS 노동통계국",
  bea: "BEA 경제분석국",
  fed: "연방준비제도",
  census: "센서스국",
  eia: "EIA 에너지정보청",
  treasury: "재무부",
  congress: "의회",
  earnings: "기업 IR",
  finnhub: "Finnhub (벤더)",
  fedreg: "Federal Register",
  fred: "FRED 릴리스",
};
const CAL_KIND_LABEL: Record<string, string> = {
  indicator: "경제지표 발표",
  fomc: "FOMC",
  fomc_minutes: "FOMC 의사록",
  auction: "국채 입찰",
  hearing: "의회 청문회",
  earnings: "기업 실적",
  deadline: "의견 제출 마감",
};

function CalendarScreen({ data, setNotice }: { data: Dashboard; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState("all");
  const [horizon, setHorizon] = useState<7 | 30 | 90>(30);
  const [scope, setScope] = useState<"major" | "watch" | "all">("major");
  const [search, setSearch] = useState("");
  const calendar = useQuery({
    queryKey: ["calendar", "screen"],
    queryFn: () => api.getCalendar({ pastDays: 14, futureDays: 120 }),
  });
  const refresh = useMutation({
    mutationFn: () => api.refreshProvider({ provider: "calendar", force: true }),
    onSuccess: (result) =>
      setNotice(
        result.result.ok
          ? (result.result.message ?? "캘린더 수집을 완료했습니다.")
          : `캘린더 수집 실패: ${result.result.error ?? ""} 기존 일정은 유지됩니다.`,
      ),
    onError: () => setNotice("캘린더 수집 요청이 실패했습니다. 기존 일정은 유지됩니다."),
    onSettled: () => queryClient.invalidateQueries(),
  });
  const tracked = [...new Set(["AAPL", "NVDA", "MSFT", ...data.watchlist])];
  const todayEt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const horizonDate = (() => {
    const d = new Date(`${todayEt}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + horizon);
    return d.toISOString().slice(0, 10);
  })();
  const isTracked = (titleKo: string) => tracked.some((s) => titleKo.startsWith(`${s} `));
  const items = (calendar.data?.items ?? []).filter((item) => {
    if (item.eventDate < todayEt || item.eventDate > horizonDate) return false;
    if (kind !== "all" && item.kind !== kind) return false;
    if (kind === "all" && scope === "major" && !(item.kind === "indicator" || item.kind === "fomc" || item.kind === "fomc_minutes" || (item.kind === "earnings" && isTracked(item.titleKo)))) return false;
    if (scope === "watch" && !(item.kind === "earnings" && isTracked(item.titleKo))) return false;
    if (search.trim() && !item.titleKo.includes(search.trim())) return false;
    return true;
  });
  const byDate = new Map<string, typeof items>();
  for (const item of items) {
    const list = byDate.get(item.eventDate) ?? [];
    list.push(item);
    byDate.set(item.eventDate, list);
  }
  const kstOf = (iso: string | null) =>
    iso
      ? new Intl.DateTimeFormat("ko-KR", {
          timeZone: "Asia/Seoul",
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).format(new Date(iso))
      : null;

  return (
    <div>
      <ScreenHead
        eyebrow="EXPLORE · 경제 일정"
        title="날짜별 경제 · 정치 · 실적 일정"
        sub="공식 기관 일정과 벤더 예정 일정을 구분합니다. 동부시간 원본과 한국 시간을 함께 표시하고, 예상치가 없는 일정은 미제공으로 남깁니다."
      />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="flex gap-1.5" role="group" aria-label="일정 범위">
          <Chip label="주요 일정" active={scope === "major"} onClick={() => setScope("major")} />
          <Chip label="관심 기업 실적" active={scope === "watch"} onClick={() => setScope("watch")} />
          <Chip label="전체 일정" active={scope === "all"} onClick={() => setScope("all")} />
        </div>
        <div className="flex gap-1.5" role="group" aria-label="일정 기간">
          {([7, 30, 90] as const).map((d) => (
            <Chip key={d} label={`${d}일`} active={horizon === d} onClick={() => setHorizon(d)} />
          ))}
        </div>
        <input
          aria-label="일정 검색"
          placeholder="일정 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="min-w-40 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm sm:max-w-60"
        />
        <button
          type="button"
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending}
          className="border border-[var(--border-strong)] px-3 py-2 text-sm font-bold disabled:opacity-50"
        >
          {refresh.isPending ? "수집 중…" : "일정 새로고침"}
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="일정 종류">
        <Chip label="전체 종류" active={kind === "all"} onClick={() => setKind("all")} />
        {Object.entries(CAL_KIND_LABEL).map(([id, label]) => (
          <Chip key={id} label={label} active={kind === id} onClick={() => setKind(id)} />
        ))}
      </div>
      {calendar.isPending ? (
        <p className="py-10 text-sm text-[var(--dim)]">저장 일정을 불러오는 중입니다…</p>
      ) : items.length === 0 ? (
        <div className="mt-4">
          <EmptyState>조건에 맞는 일정이 없습니다. 범위·기간을 넓히거나 일정 새로고침을 실행하세요.</EmptyState>
        </div>
      ) : (
        <>
          <p className="mt-3 text-[13px] text-[var(--dim)]">
            {todayEt} (동부)부터 {horizon}일간 {items.length}건 · 공식 일정과 벤더 예정 일정 구분 표시
          </p>
          {[...byDate.entries()].map(([date, dayItems]) => (
            <section key={date} aria-label={`${date} 일정`} className="mt-4">
              <h3 className="headline border-t-2 border-[var(--text)] pt-1.5 text-[17px] font-black">
                <span className="nowrap font-mono">{date}</span>
                <span className="ml-2 text-[12px] font-bold text-[var(--dim)]">
                  {new Intl.DateTimeFormat("ko-KR", { weekday: "long", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`))} · {dayItems.length}건
                </span>
              </h3>
              <ul>
                {dayItems.map((item) => {
                  const kst = kstOf(item.startsAtUtc);
                  const vendor = item.source === "finnhub" || (item.kind === "earnings" && !item.confirmed);
                  return (
                    <li key={item.id} className="grid gap-x-4 gap-y-0.5 border-b border-[var(--border)] py-2.5 sm:grid-cols-[170px_minmax(0,1fr)]">
                      <p className="tnum font-mono text-[13px] font-bold">
                        {item.eventTimeEt ? `${item.eventTimeEt} ET` : "시간 미제공"}
                        {kst && <span className="block font-sans text-[12px] font-semibold text-[var(--dim)]">한국 {kst}</span>}
                      </p>
                      <div className="min-w-0">
                        <p className="flex flex-wrap gap-x-2 gap-y-1 text-[11px] font-bold">
                          <span
                            className="border px-1.5 py-px"
                            style={{ borderColor: vendor ? "var(--warn)" : "var(--ok)", color: vendor ? "var(--warn)" : "var(--ok)" }}
                          >
                            {vendor ? "벤더 예정 일정" : item.kind === "earnings" ? "기업 IR 확정" : "공식 일정"}
                          </span>
                          <span className="text-[var(--dim)]">
                            {CAL_SOURCE_LABEL[item.source] ?? item.source} · {CAL_KIND_LABEL[item.kind] ?? item.kind}
                          </span>
                          {!item.confirmed && <span className="text-[var(--warn)]">미확정</span>}
                        </p>
                        {item.sourceUrl.includes("finnhub.io/pricing") ? (
                          <p className="mt-0.5 text-sm font-bold leading-snug">{item.titleKo}</p>
                        ) : (
                          <a href={item.sourceUrl} target="_blank" rel="noreferrer" className="mt-0.5 block text-sm font-bold leading-snug hover:underline">
                            {item.titleKo}
                          </a>
                        )}
                        <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
                          {item.referencePeriod ? `측정 기간·대상 ${item.referencePeriod} · ` : ""}
                          {item.actualLabel ?? "실제치 미발표"}
                          {item.previousLabel ? ` · ${item.previousLabel}` : ""} ·{" "}
                          {item.consensusValue !== null
                            ? `예상치 ${fmtNumber(item.consensusValue, 3)}${item.consensusNote ? ` (${item.consensusNote})` : ""}`
                            : item.kind === "earnings"
                              ? "EPS 예상 미제공"
                              : "예상치 미제공 (검증된 제공처 없음)"}
                          {item.changeNote ? ` · 일정 변경: ${item.previousDate ?? ""} → ${item.eventDate} ${item.changeNote}` : ""}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Shell

const SCREEN_IDS: ScreenId[] = [
  "home", "markets", "indicators", "regimes", "connect", "politics",
  "companies", "reports", "institute", "calendar", "terminal", "archive", "alerts", "sources",
];

function storedWorkspace(): { screen: ScreenId; ticker: string; indicatorId: string | null; marketSymbol: string } {
  const fallback = { screen: "home" as ScreenId, ticker: "NVDA", indicatorId: null, marketSymbol: "SPY" };
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem("fm-workspace") ?? "null");
    if (typeof parsed !== "object" || parsed === null) return fallback;
    const w = parsed as Record<string, unknown>;
    return {
      screen: SCREEN_IDS.includes(w.screen as ScreenId) ? (w.screen as ScreenId) : fallback.screen,
      ticker: typeof w.ticker === "string" && w.ticker !== "" ? w.ticker : fallback.ticker,
      indicatorId: typeof w.indicatorId === "string" ? w.indicatorId : null,
      marketSymbol: typeof w.marketSymbol === "string" && w.marketSymbol !== "" ? w.marketSymbol : fallback.marketSymbol,
    };
  } catch {
    return fallback;
  }
}

export function FinancialMonitorShell(props: ShellProps) {
  const [initialWorkspace] = useState(storedWorkspace);
  const [screen, setScreen] = useState<ScreenId>(initialWorkspace.screen);
  const [menuOpen, setMenuOpen] = useState(false);
  const [indicatorId, setIndicatorId] = useState<string | null>(initialWorkspace.indicatorId);
  const [companyTicker, setCompanyTicker] = useState(initialWorkspace.ticker);
  const [marketSymbol, setMarketSymbol] = useState(initialWorkspace.marketSymbol);
  const [terminalTab, setTerminalTab] = useState<TerminalTab>("screener");
  useEffect(() => {
    try {
      localStorage.setItem(
        "fm-workspace",
        JSON.stringify({ screen, ticker: companyTicker, indicatorId, marketSymbol }),
      );
    } catch {
      // Remembering the last screen is a convenience only.
    }
  }, [screen, companyTicker, indicatorId, marketSymbol]);
  // Desktop group dropdowns: hovering READ / EXPLORE / CONNECT slides that
  // group's sub-items down; clicking pins the panel open (clicking the
  // pinned group again, pressing Escape, or choosing an item closes it).
  // Only one group is open at a time.
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [pinnedGroup, setPinnedGroup] = useState<string | null>(null);
  const closeTimer = useRef<number | null>(null);
  // Mobile menu sheet: the same groups as an accordion.
  const [openMobileGroup, setOpenMobileGroup] = useState<string>("read");
  const openGroupNow = (id: string) => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
    setOpenGroup(id);
  };
  const closeGroupSoon = () => {
    if (pinnedGroup !== null && pinnedGroup === openGroup) return;
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpenGroup(null), 160);
  };
  const toggleGroupPin = (id: string) => {
    if (pinnedGroup === id) {
      setPinnedGroup(null);
      setOpenGroup(null);
    } else {
      setPinnedGroup(id);
      openGroupNow(id);
    }
  };
  const go = (next: ScreenId) => {
    setScreen(next);
    setMenuOpen(false);
    setOpenGroup(null);
    setPinnedGroup(null);
    window.scrollTo({ top: 0 });
  };
  const openIndicator = (id: string) => {
    setIndicatorId(id);
    go("indicators");
  };
  const runCommand = (target: CommandTarget) => {
    if (target.kind === "company") {
      setCompanyTicker(target.ticker);
      go("companies");
    } else if (target.kind === "market") {
      setMarketSymbol(target.symbol);
      go("markets");
    } else if (target.kind === "indicator") {
      openIndicator(target.id);
    } else if (target.screen.startsWith("terminal:")) {
      const tab = target.screen.slice("terminal:".length) as TerminalTab;
      if (["screener", "overlay", "portfolio", "yield", "practitioner", "marketPractitioner"].includes(tab)) setTerminalTab(tab);
      go("terminal");
    } else if (SCREEN_IDS.includes(target.screen as ScreenId)) {
      go(target.screen as ScreenId);
    }
  };
  const activeGroup = GROUPS.find((g) => g.screens.some((s) => s.id === screen));
  const alertsQuery = useAlerts();
  const openAlert = (alert: AlertItem) => {
    if (alert.kind === "news" && alert.newsId !== null) {
      const item = props.data.news.find((n) => n.id === alert.newsId);
      if (item) {
        props.onOpenNews(item);
        return;
      }
      go("archive");
    } else if (alert.kind === "price" && alert.symbol) {
      if (["SPY", "QQQ", "DIA", "IWM"].includes(alert.symbol)) {
        setMarketSymbol(alert.symbol);
        go("markets");
      } else {
        setCompanyTicker(alert.symbol);
        go("companies");
      }
    } else if (alert.kind === "release") {
      go("calendar");
    } else {
      go("sources");
    }
  };

  return (
    <div className="pb-24 lg:pb-14">
      {/* Masthead: same nameplate/typography as the approved design. */}
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 pt-3">
        <div className="min-w-0">
          <p className="headline text-[24px] font-black leading-none tracking-tight sm:text-[30px]">
            Financial <span className="text-[var(--bronze)]">Monitor</span>
          </p>
          <p className="mt-1.5 text-[12px] font-semibold text-[var(--dim)]">
            {new Intl.DateTimeFormat("ko-KR", {
              timeZone: "Asia/Seoul",
              year: "numeric",
              month: "long",
              day: "numeric",
              weekday: "long",
            }).format(new Date())}{" "}
            · 미국 증시 · 거시경제 · 정치 · 국제정세
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <AlertButton
            unseenCount={alertsQuery.data?.unseenCount ?? 0}
            marketOpen={alertsQuery.data?.marketOpen ?? false}
            onClick={() => go("alerts")}
          />
          <details className="relative">
            <summary
              className="flex min-h-11 cursor-pointer list-none items-center border border-[var(--border-strong)] bg-[var(--surface)] px-3 text-[13px] font-bold [&::-webkit-details-marker]:hidden"
              aria-label="데이터 갱신 메뉴"
            >
              데이터 갱신
            </summary>
            <div className="absolute right-0 z-40 mt-1 w-64 border border-[var(--border-strong)] bg-[var(--surface)] p-2 shadow-lg">
              <button
                type="button"
                onClick={props.onCollectNews}
                disabled={props.collectingNews}
                className="block w-full border border-[var(--border-strong)] px-3 py-2 text-left text-sm font-bold disabled:opacity-50"
              >
                {props.collectingNews ? "뉴스 수집 시작 중…" : "뉴스 수집·검증"}
                <span className="block text-[11px] font-medium text-[var(--dim)]">탐색·검증·중복 제거·편집·감사</span>
              </button>
              <button
                type="button"
                onClick={props.onRefreshAll}
                disabled={props.refreshingAll}
                className="mt-2 block w-full bg-[var(--text)] px-3 py-2 text-left text-sm font-bold text-[var(--bg)] disabled:opacity-50"
              >
                {props.refreshingAll ? "전체 수집 중…" : "전체 새로고침"}
                <span className="block text-[11px] font-medium opacity-80">실패한 제공처는 기존 저장 데이터 유지</span>
              </button>
            </div>
          </details>
        </div>
      </div>

      <CommandBar data={props.data} onTarget={runCommand} />

      {/* Desktop: READ / EXPLORE / CONNECT dropdowns. Hovering or clicking
          a group slides its sub-items down from under the header; the
          sub-items are not shown until the group is opened. */}
      <nav
        aria-label="주요 메뉴"
        className="relative z-40 mt-3 hidden border-y border-[var(--border-strong)] lg:block"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setOpenGroup(null);
            setPinnedGroup(null);
          }
        }}
      >
        <div className="flex items-stretch">
          {GROUPS.map((group) => {
            const active = activeGroup?.id === group.id;
            const open = openGroup === group.id;
            const pinned = pinnedGroup === group.id;
            return (
              <div
                key={group.id}
                className="relative"
                onMouseEnter={() => openGroupNow(group.id)}
                onMouseLeave={closeGroupSoon}
                onBlur={(e) => {
                  if (
                    pinnedGroup !== group.id &&
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    setOpenGroup((cur) => (cur === group.id ? null : cur));
                  }
                }}
              >
                <button
                  type="button"
                  onClick={() => toggleGroupPin(group.id)}
                  onFocus={() => openGroupNow(group.id)}
                  aria-expanded={open}
                  aria-haspopup="true"
                  aria-label={`${group.ko} 세부 항목 ${pinned ? "닫기" : "열기"}`}
                  className={`flex h-full items-center gap-2.5 border-r border-[var(--border)] px-5 py-2 text-left transition-colors ${
                    active
                      ? "bg-[var(--text)] text-[var(--bg)]"
                      : open
                        ? "bg-[var(--surface-alt)]"
                        : "hover:bg-[var(--surface-alt)]"
                  }`}
                >
                  <span>
                    <span className={`block text-[10px] font-black tracking-[0.18em] ${active ? "text-[var(--bronze)]" : "text-[var(--accent)]"}`}>
                      {group.en}
                    </span>
                    <span className="block text-sm font-black">{group.ko}</span>
                  </span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 12 12"
                    className={`h-3 w-3 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""} ${active ? "text-[var(--bronze)]" : "text-[var(--dim)]"}`}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M2.5 4.5 6 8l3.5-3.5" />
                  </svg>
                </button>
                {open && (
                  <div
                    aria-label={`${group.ko} 세부 항목`}
                    className="menu-drop absolute left-0 top-full z-40 w-[340px] border border-[var(--border-strong)] border-t-[3px] border-t-[var(--bronze)] bg-[var(--surface)] shadow-[0_22px_44px_rgba(25,43,50,0.20)]"
                  >
                    {group.screens.map((item) => {
                      const current = screen === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => go(item.id)}
                          aria-current={current ? "page" : undefined}
                          className={`group flex w-full items-center gap-3 border-b border-[var(--border)] px-4 py-3 text-left last:border-b-0 hover:bg-[var(--surface-alt)] ${
                            current ? "shadow-[inset_3px_0_0_var(--bronze)]" : ""
                          }`}
                        >
                          <span className="min-w-0 flex-1">
                            <span className={`block text-[15px] leading-snug ${current ? "font-black" : "font-bold"}`}>
                              {item.label}
                            </span>
                            <span className="mt-0.5 block text-[12px] leading-snug text-[var(--dim)]">{item.desc}</span>
                          </span>
                          <span
                            aria-hidden="true"
                            className={`shrink-0 text-sm transition-all ${current ? "font-black text-[var(--accent)]" : "text-[var(--dim)] opacity-0 group-hover:translate-x-0.5 group-hover:opacity-100"}`}
                          >
                            {current ? "현재" : "→"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          <div className="ml-auto flex items-center gap-1 px-2">
            {MORE_SCREENS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => go(item.id)}
                aria-current={screen === item.id ? "page" : undefined}
                className={`px-3 py-2 text-[13px] font-bold ${screen === item.id ? "underline decoration-[var(--bronze)] decoration-[3px] underline-offset-4" : "text-[var(--dim)] hover:text-[var(--text)]"}`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </nav>

      {/* Mobile: one compact current-screen bar; full menu in a sheet. */}
      <div className="mt-3 flex items-center gap-2 border-y border-[var(--border-strong)] py-1.5 lg:hidden">
        <p className="min-w-0 flex-1 truncate text-sm font-black">
          {activeGroup ? `${activeGroup.en} · ` : ""}
          {SCREEN_LABEL[screen]}
        </p>
        <button
          type="button"
          onClick={() => {
            setOpenMobileGroup(activeGroup?.id ?? "read");
            setMenuOpen((v) => !v);
          }}
          aria-expanded={menuOpen}
          className="shrink-0 border border-[var(--border-strong)] px-3 py-1.5 text-[13px] font-black"
        >
          {menuOpen ? "메뉴 닫기" : "전체 메뉴"}
        </button>
      </div>
      {menuOpen && (
        <nav aria-label="전체 메뉴" className="border-b border-[var(--border-strong)] py-1 lg:hidden">
          {GROUPS.map((group) => {
            const open = openMobileGroup === group.id;
            return (
              <div key={group.id} className="border-b border-[var(--border)] last:border-b-0">
                <button
                  type="button"
                  onClick={() => setOpenMobileGroup(open ? "" : group.id)}
                  aria-expanded={open}
                  aria-label={`${group.ko} 세부 항목 ${open ? "닫기" : "열기"}`}
                  className="flex w-full items-center justify-between py-2.5 text-left"
                >
                  <span className="text-sm font-black">
                    <span className="mr-2 text-[11px] font-black tracking-[0.14em] text-[var(--accent)]">{group.en}</span>
                    {group.ko}
                  </span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 12 12"
                    className={`h-3.5 w-3.5 shrink-0 text-[var(--dim)] transition-transform duration-200 ${open ? "rotate-180" : ""}`}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M2.5 4.5 6 8l3.5-3.5" />
                  </svg>
                </button>
                {open && (
                  <div className="menu-drop grid grid-cols-2 gap-1.5 pb-2.5" aria-label={`${group.ko} 세부 항목`}>
                    {group.screens.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => go(item.id)}
                        aria-current={screen === item.id ? "page" : undefined}
                        className={`border px-3 py-2.5 text-left ${screen === item.id ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--border-strong)]"}`}
                      >
                        <span className="block text-sm font-bold leading-snug">{item.label}</span>
                        <span className="mt-0.5 block text-[11px] leading-snug opacity-75">{item.desc}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          <div className="grid grid-cols-1 gap-1.5 py-1.5">
            {MORE_SCREENS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => go(item.id)}
                className={`border px-3 py-2.5 text-left ${screen === item.id ? "border-[var(--text)] bg-[var(--text)] text-[var(--bg)]" : "border-[var(--border-strong)]"}`}
              >
                <span className="block text-sm font-bold">{item.label}</span>
                <span className="block text-[11px] opacity-75">{item.sub}</span>
              </button>
            ))}
          </div>
        </nav>
      )}

      {props.data.providers.some((p) => providerState(p).tone === "bad") && (
        <p className="mt-3 bg-[var(--bad-bg)] px-3 py-2 text-[12px] leading-relaxed text-[var(--bad)]" role="alert">
          수집 실패 중인 제공처:{" "}
          {props.data.providers.filter((p) => providerState(p).tone === "bad").map((p) => p.labelKo).join(", ")} —
          표시 중인 값은 마지막으로 성공한 저장본입니다. 출처·설정에서 사유를 확인하세요.
        </p>
      )}
      <main>
        {screen === "home" && <HomeScreen {...props} go={go} openIndicator={openIndicator} />}
        {screen === "markets" && (
          <MarketsScreen key={marketSymbol} data={props.data} setNotice={props.setNotice} extras={props.renderMarketsExtras} initialSymbol={marketSymbol} />
        )}
        {screen === "indicators" && (
          <IndicatorsScreen key={indicatorId ?? "default"} data={props.data} initialId={indicatorId} extras={props.renderIndicatorsExtras} />
        )}
        {screen === "regimes" && <RegimesScreen extras={props.renderRegimesExtras} />}
        {screen === "connect" && <ConnectScreen data={props.data} openIndicator={openIndicator} />}
        {screen === "politics" && <PoliticsScreen {...props} />}
        {screen === "companies" && <CompaniesScreen key={companyTicker} {...props} initialTicker={companyTicker} />}
        {screen === "reports" && <ReportsScreen {...props} />}
        {screen === "calendar" && <CalendarScreen data={props.data} setNotice={props.setNotice} />}
        {screen === "terminal" && (
          <TerminalScreen
            data={props.data}
            initialTab={terminalTab}
            onOpenCompany={(ticker) => { setCompanyTicker(ticker); go("companies"); }}
          />
        )}
        {screen === "institute" && (
          <Suspense fallback={<p className="py-12 text-sm text-[var(--dim)]">연구 화면을 불러오는 중입니다…</p>}>
            <InstituteView setNotice={props.setNotice} />
          </Suspense>
        )}
        {screen === "alerts" && (
          <div>
            <ScreenHead
              eyebrow="실시간 · 알림"
              title="가격 급변 · 중요 뉴스 · 발표 예고"
              sub="저장된 시세·뉴스·일정에서 계산한 알림입니다. 기준을 바꾸면 즉시 다시 계산됩니다."
            />
            <AlertsPanel onOpenAlert={openAlert} setNotice={props.setNotice} />
          </div>
        )}
        {screen === "archive" && (
          <div>
            <ScreenHead
              eyebrow="READ · 아카이브"
              title="뉴스 검색과 저장 기사"
              sub="저장된 검증 뉴스를 검색하고, 북마크와 읽음 상태, 사건·게시·갱신 정렬 기준으로 탐색합니다."
            />
            {props.renderArchive()}
          </div>
        )}
        {screen === "sources" && (
          <div>
            <ScreenHead
              eyebrow="운영 · 출처와 설정"
              title="시스템 최적화와 데이터 커버리지"
              sub="4단계 최적화 진단과 로드맵, 제공처 연결 상태와 마지막 성공·실패, 데이터 커버리지 감사, 자동 갱신 작업과 장애 기록을 확인합니다."
            />
            {props.renderSources()}
          </div>
        )}
      </main>

      {/* Mobile bottom bar: four thumb-reach destinations only. */}
      <nav
        aria-label="하단 메뉴"
        className="pb-safe fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border-strong)] bg-[var(--bg)]/97 backdrop-blur lg:hidden"
      >
        <div className="grid grid-cols-4">
          {(
            [
              ["home", "홈"],
              ["markets", "시장"],
              ["indicators", "지표"],
            ] as [ScreenId, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => go(id)}
              aria-current={screen === id ? "page" : undefined}
              className={`py-3 text-sm ${screen === id ? "font-black text-[var(--text)] shadow-[inset_0_3px_0_var(--bronze)]" : "font-semibold text-[var(--dim)]"}`}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setOpenMobileGroup(activeGroup?.id ?? "read");
              setMenuOpen(true);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            aria-expanded={menuOpen}
            className={`py-3 text-sm ${menuOpen ? "font-black text-[var(--text)] shadow-[inset_0_3px_0_var(--bronze)]" : "font-semibold text-[var(--dim)]"}`}
          >
            더보기
          </button>
        </div>
      </nav>
    </div>
  );
}
