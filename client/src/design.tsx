// Financial Monitor's sole design: Editorial Intelligence base with the
// analysis/verification structure and economic-relations exploration
// integrated under READ / EXPLORE / CONNECT. Every panel renders stored
// values with their observation/release dates and limits; archive,
// sources, and the economy/risk analysis panels are passed in from
// App.tsx so no existing function is lost.

import { Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { WATCHLIST_KEYS, invalidateKeys } from "./query-scope";
import { ScreenErrorBoundary } from "./error-boundary";
import {
  POLICY_KIND_LABELS,
  fmtDateOnly,
  fmtKst,
  fmtNumber,
  fmtSigned,
  providerState, type Dashboard,
  type Indicator,
  type NewsItem
} from "./lib";
import {
  Chip,
  ContributionWaterfall,
  DeltaText,
  EmptyState, PriceChart, StaleBadge
} from "./components";
import type { ResearchReportId } from "./research";
import { CommandBar, type CommandTarget } from "./command";
import { AlertButton, AlertsPanel, useAlerts, type AlertItem } from "./alerts";
import type { TerminalTab } from "./terminal";
import {
  formatHash, isScreenId, isTerminalTabId, parseHash,
  routeFromRecord, type ReportId, type ScreenId, type ShellRoute,
} from "./routing";
import {
  RESTORE_GATE_MS, prefetchedShellState, readShellCache, sameRoute,
  writeShellCache,
} from "./shell-restore";
import {
  MarketImpact, correlationImpact, drawdownImpact, has,
  sPct, volatilityImpact,
} from "./impact";
import { FIELDS, PanelMeta, RangeChips, ScreenHead, byId, daysOf, priceSourceLabel } from "./design-shared";
import { EtfStrip, NewsRow, ReportHeads } from "./design-home-panels";

export type { ScreenId } from "./routing";

// the home/market/indicator screens.
// P2-3: frozen research layer loads through its boundary entry only.
const InstituteView = lazy(() =>
  import("./research-layer").then((m) => ({ default: m.InstituteView })),
);
// Heavy non-home screens load on first open only, so their module
// evaluation (terminal/practitioner/derivatives, workspace, free-data,
// research reports) never weighs on first paint.
const TerminalScreen = lazy(() =>
  import("./terminal").then((m) => ({ default: m.TerminalScreen })),
);
const WorkspaceScreen = lazy(() =>
  import("./roadmap").then((m) => ({ default: m.WorkspaceScreen })),
);
const FreeDataScreen = lazy(() =>
  import("./freedata").then((m) => ({ default: m.FreeDataScreen })),
);
const TickerFreeDataPanel = lazy(() =>
  import("./freedata").then((m) => ({ default: m.TickerFreeDataPanel })),
);
const ResearchView = lazy(() =>
  import("./research").then((m) => ({ default: m.ResearchView })),
);
// 2026-12-24 lightening: market/indicator/regime screens and the
// company-financials/bills panels join the lazy set. The platform
// bundle is a single file (no code splitting), so this defers module
// evaluation off first paint rather than download size — stated
// plainly so the bundle figure is not misread as split.
const MarketsScreen = lazy(() =>
  import("./design-markets").then((m) => ({ default: m.MarketsScreen })),
);
const IndicatorsScreen = lazy(() =>
  import("./design-indicators").then((m) => ({ default: m.IndicatorsScreen })),
);
const RegimesScreen = lazy(() =>
  import("./design-indicators").then((m) => ({ default: m.RegimesScreen })),
);
const CompanyFinancialsPanel = lazy(() =>
  import("./history").then((m) => ({ default: m.CompanyFinancialsPanel })),
);
const BillsPanel = lazy(() =>
  import("./v1panels").then((m) => ({ default: m.BillsPanel })),
);
const ForecastScreen = lazy(() =>
  import("./forecast").then((m) => ({ default: m.ForecastScreen })),
);
const screenFallback = (
  <p className="py-12 text-sm text-[var(--dim)]">화면을 불러오는 중입니다…</p>
);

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
      { id: "roadmap", label: "워크스페이스", desc: "총수익률 · 원장 · 정책/유동성 · 격리 큐 · 멀티패널" },
      { id: "freedata", label: "공매도·내부자·포지션", desc: "FINRA · Form 4 · 13F · COT · VIX 기간구조 · SOFR · 재고 · 의원 공시" },
      { id: "calendar", label: "경제 일정", desc: "경제지표 · FOMC · 기업 실적 일정" },
      { id: "forecast", label: "예측 기록·평가", desc: "규칙·판단 예측 사전 고정 · 자동 평가 · 실패 기억" },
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
  { id: "sources", label: "출처 · 설정 · 운영", sub: "데이터 커버리지 · 자동 갱신 · 장애 상태" },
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
  roadmap: "워크스페이스",
  freedata: "공매도·내부자·포지션",
  forecast: "예측 기록·평가",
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



// ---------------------------------------------------------------- Home

function HomeScreen(props: ShellProps & { go: (s: ScreenId) => void; openIndicator: (id: string) => void }) {
  const { data } = props;
  const analysis = useQuery({ queryKey: ["analysis"], queryFn: () => api.getAnalysis({}), staleTime: 5 * 60_000 });
  const calendar = useQuery({
    queryKey: ["calendar", "home"],
    queryFn: () => api.getCalendar({ pastDays: 0, futureDays: 30 }),
    staleTime: 5 * 60_000,
  });
  // A pending read that outlasts 8s is named as slow with a real
  // retry (cancel first: refetch alone returns the hung promise),
  // instead of leaving the loading line up indefinitely.
  const [calendarSlow, setCalendarSlow] = useState(false);
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!calendar.isPending) {
      setCalendarSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setCalendarSlow(true), 8_000);
    return () => window.clearTimeout(timer);
  }, [calendar.isPending]);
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
        <PanelMeta
          asOfKo={(() => {
            const latest = data.quotes
              .filter((q) => q.groupName === "index" && q.asOf)
              .map((q) => q.asOf as string).sort().at(-1);
            return latest ? `${fmtKst(latest)} KST (최신 카드 기준)` : undefined;
          })()}
          sourceKo="카드별 제공처 표기 · 미니 차트는 저장 일봉 종가 최근 약 30거래일"
          limitKo="지수 수준이 아닌 추종 ETF 가격이며, 배당 조정 총수익이 아닙니다"
        />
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
            <strong>최신성 주의:</strong> {stale.join(" · ")}.{" "}
            {quoteAsOf && <StaleBadge asOf={quoteAsOf} budgetMinutes={4 * 24 * 60} labelKo="시세 기준" />}{" "}
            정기 수집이 지연되고 있을 수 있습니다.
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
          <PanelMeta
            sourceKo="공식 발표 일정·FOMC·실적 일정 저장분"
            coverageKo={calendar.data
              ? `향후 30일 ${calendar.data.items.length}건 중 가까운 ${upcoming.length}건 표시`
              : undefined}
            limitKo="미확정 일정은 그대로 표기하며 예상치는 검증된 출처가 있을 때만 표시합니다"
          />
          {calendar.isPending ? (
            <div className="py-2" role="status" aria-live="polite">
              <p className="text-sm text-[var(--dim)]">일정을 불러오는 중입니다…</p>
              {calendarSlow && (
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                  평소보다 오래 걸리고 있습니다. 수집 작업이 동시에 실행 중이면 늦어질 수 있습니다.{" "}
                  <button
                    type="button"
                    className="font-bold text-[var(--accent)] underline underline-offset-2"
                    onClick={() => {
                      void queryClient
                        .cancelQueries({ queryKey: ["calendar", "home"] })
                        .then(() => calendar.refetch());
                    }}
                  >
                    다시 시도
                  </button>
                </p>
              )}
            </div>
          ) : calendar.isError ? (
            <p className="py-2 text-sm text-[var(--dim)]">
              일정을 불러오지 못했습니다.{" "}
              <button
                type="button"
                className="font-bold text-[var(--accent)] underline underline-offset-2"
                onClick={() => void calendar.refetch()}
              >
                다시 시도
              </button>
            </p>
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
          <ReportHeads
            onOpen={(id) => {
              props.onResearchReportIdChange(id);
              props.go("reports");
            }}
          />
          <p className="mt-4 text-[12px] leading-relaxed text-[var(--dim)]">
            저장 뉴스 {data.newsTotal}건 · 마지막 수집{" "}
            {data.newsLastIngestAt ? `${fmtKst(data.newsLastIngestAt)} 한국 시간` : "아직 없음"}
            {data.newsLastRun
              ? ` · 최근 실행 신규 ${data.newsLastRun.inserted} · 갱신 ${data.newsLastRun.updated} · 제외 ${data.newsLastRun.excluded}`
              : ""}
            {` · 서버 조립 ${data.timing.totalMs}ms`}
            <span className="block">{data.snapshot.freshnessKo}{data.detail === "lite" ? " · 경량 첫 화면 (상세 불러오는 중)" : ""}</span>
            {calendar.data?.snapshot && <span className="block">캘린더 {calendar.data.snapshot.freshnessKo}</span>}
          </p>
        </aside>
      </div>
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
          {policy.data?.snapshot && (
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">{policy.data.snapshot.freshnessKo}</p>
          )}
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
        <Suspense fallback={screenFallback}>
        <BillsPanel onOpenNews={(id) => {
          const item = [...(news.data?.items ?? []), ...props.data.news].find((n) => n.id === id);
          if (item) props.onOpenNews(item);
        }} />
        </Suspense>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- Companies

function CompaniesScreen(props: ShellProps & { initialTicker?: string; onTickerChange?: (ticker: string) => void }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [ticker, setTickerState] = useState(props.initialTicker ?? "NVDA");
  // P1-4: ticker changes update the shell route (hash + canonical
  // state) without remounting this screen.
  const setTicker = (symbol: string) => {
    setTickerState(symbol);
    props.onTickerChange?.(symbol);
  };
  const [range, setRange] = useState("5년");
  const [newTicker, setNewTicker] = useState("");
  const [addError, setAddError] = useState("");
  const [removeArming, setRemoveArming] = useState(false);
  const stocks = props.data.quotes.filter(
    (q) => q.groupName === "stock" || q.groupName === "watchlist" || ["AAPL", "NVDA", "MSFT"].includes(q.symbol),
  );
  // Financial analysis covers the full listed-equity universe, not just
  // the core/watchlist chips: search runs over every listed common/ADR
  // company and any of them can be opened (financials auto-collect).
  // P1-3: company search runs server-side (one 30-row page) instead
  // of downloading every listed-equity member; `symbol` fetches the
  // open company's member row for the header. Summary counts in the
  // response always cover the whole scope.
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const coverage = useQuery({
    queryKey: ["financialCoverage", debouncedQuery, ticker],
    queryFn: () => api.getFinancialCoverage({
      query: debouncedQuery, limit: 30, offset: 0, symbol: ticker,
    }),
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });
  const member = coverage.data?.member ?? undefined;
  const searchResults = debouncedQuery === "" ? [] : coverage.data?.members ?? [];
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
          idempotencyKey: crypto.randomUUID(),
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
      await invalidateKeys(queryClient, ["financialCoverage", "companyFinancials", "coverage", "screener", "quarantineQueue"]);
    }
  }
  const quote = props.data.quotes.find((q) => q.symbol === ticker);
  const pricePanel = useQuery({
    queryKey: ["pricePanel", ticker, range],
    queryFn: () => api.getPricePanel({ symbols: [ticker], days: daysOf(range) }),
    staleTime: 5 * 60_000,
  });
  const priceChart = useQuery({
    queryKey: ["priceChart", ticker, range],
    queryFn: () => api.getPriceChart({ symbol: ticker, days: daysOf(range) }),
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
    onSettled: () => invalidateKeys(queryClient, WATCHLIST_KEYS),
  });
  const removeWatch = useMutation({
    mutationFn: (symbol: string) => api.removeWatch({ ticker: symbol, confirm: true, idempotencyKey: crypto.randomUUID() }),
    onSuccess: (_result, symbol) => props.setNotice(`${symbol} 관심 기업을 해제했습니다. 저장된 공시·재무·일봉 이력은 유지됩니다.`),
    onSettled: () => invalidateKeys(queryClient, WATCHLIST_KEYS),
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
          {...FIELDS.getFinancialCoverage.query}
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
              {coverage.isPending || coverage.isFetching ? "전체종목에서 검색하는 중입니다…" : "전체 상장종목에 없는 티커·기업명입니다."}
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
        {isWatch && !removeArming && (
          <button
            type="button"
            onClick={() => setRemoveArming(true)}
            className="border border-[var(--border-strong)] px-2.5 py-1 text-[12px] font-bold"
          >
            관심 해제
          </button>
        )}
        {isWatch && removeArming && (
          <span className="flex items-center gap-2 text-[12px]">
            <span className="font-bold text-[var(--bad)]">저장 시세까지 삭제됩니다</span>
            <button
              type="button"
              onClick={() => { setRemoveArming(false); removeWatch.mutate(ticker); }}
              disabled={removeWatch.isPending}
              className="border border-[var(--bad)] px-2.5 py-1 font-black text-[var(--bad)] disabled:opacity-50"
            >
              해제 확정
            </button>
            <button
              type="button"
              onClick={() => setRemoveArming(false)}
              className="px-1 py-1 font-bold text-[var(--dim)]"
            >
              취소
            </button>
          </span>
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
            {priceChart.isPending ? (
              <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-10 text-sm text-[var(--dim)]">가격 차트(OHLCV)를 불러오는 중입니다…</p>
            ) : priceChart.isError || !priceChart.data ? (
              <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-sm text-[var(--dim)]">
                가격 차트를 불러오지 못했습니다. 저장 일봉은 그대로입니다.
                <button type="button" onClick={() => void priceChart.refetch()} className="ml-2 font-bold text-[var(--accent)] underline">다시 시도</button>
              </p>
            ) : (
              <PriceChart
                title={`${ticker} 가격`}
                bars={priceChart.data.bars}
                events={priceChart.data.events}
                sourceLabel={priceSourceLabel(priceChart.data.sources)}
                adjustedLabel={priceChart.data.adjustedCount > 0 ? `${fmtNumber(priceChart.data.adjustedCount, 0)}거래일 보유` : undefined}
              />
            )}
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
        <Suspense fallback={screenFallback}>
          <CompanyFinancialsPanel ticker={ticker} />
        </Suspense>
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
      <Suspense fallback={screenFallback}><TickerFreeDataPanel symbol={ticker} /></Suspense>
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
      <Suspense fallback={screenFallback}>
        <ResearchView
          setNotice={props.setNotice}
          reportId={props.researchReportId}
          onReportIdChange={props.onResearchReportIdChange}
        />
      </Suspense>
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
    onSettled: () => invalidateKeys(queryClient, ["calendar", "calendar-earnings", "alerts", "dashboard", "sources", "operations"]),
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

// Canonical-state / restore-gate rules live in shell-restore.ts;
// the component below is the state machine that applies them.

export function FinancialMonitorShell(props: ShellProps) {
  const queryClient = useQueryClient();
  const [initial] = useState(() => {
    const cache = readShellCache();
    const hashRoute = parseHash(window.location.hash, cache.route);
    // Decided here, before first paint, whenever the parallel
    // prefetch beat the dashboard (the normal case).
    const prefetched = prefetchedShellState(queryClient.getQueryData(["shellState"]));
    const restored = !hashRoute && !cache.pending && prefetched?.exists
      && prefetched.version >= cache.version
      ? prefetched
      : null;
    return {
      cache,
      hashRoute,
      route: hashRoute ?? restored?.route ?? cache.route,
      // No hash, no cache to paint, canonical read still in flight:
      // hold the content area briefly rather than paint a guess.
      gateAtInit: !hashRoute && !cache.pending && !cache.exists && !prefetched,
    };
  });
  const [route, setRoute] = useState<ShellRoute>(initial.route);
  const routeRef = useRef(initial.route);
  // Seeds remount a screen when an external navigation (command,
  // alert, back/forward, deep link) changes its param while it is
  // already open; in-page selection changes update the route only.
  const [companySeed, setCompanySeed] = useState(initial.route.ticker);
  const [marketSeed, setMarketSeed] = useState(initial.route.marketSymbol);
  const [indicatorSeed, setIndicatorSeed] = useState<string | null>(initial.route.indicatorId);
  const [menuOpen, setMenuOpen] = useState(false);
  const screen = route.screen;

  const serverVersionRef = useRef(initial.cache.version);
  const canonicalHashRef = useRef<string | null>(null);
  const userNavigatedRef = useRef(false);
  // Any engagement (scroll/touch/click/key) before the canonical
  // read settles means the painted screen is being read; adoption
  // is cancelled for this load even without a navigation.
  const interactedRef = useRef(false);
  // Canonical route arrived too late to adopt without swapping a
  // painted screen: keep the painted screen and do not overwrite
  // the canonical pointer until the user actually navigates.
  const canonicalDeferredRef = useRef(false);
  const saveFailureNoticedRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const queuedSaveRef = useRef<ShellRoute | null>(null);
  const [canonicalSettled, setCanonicalSettled] = useState(false);
  const [restoreGateOpen, setRestoreGateOpen] = useState(initial.gateAtInit);
  const restoreGateOpenRef = useRef(initial.gateAtInit);
  const closeRestoreGate = () => {
    restoreGateOpenRef.current = false;
    setRestoreGateOpen(false);
  };
  const shellStateQuery = useQuery({
    queryKey: ["shellState"],
    queryFn: () => api.getShellState({}),
    staleTime: Infinity,
    retry: 1,
  });
  const saveShellState = useMutation({
    mutationFn: (next: ShellRoute) => api.saveShellState(next),
  });

  const applyRoute = (next: ShellRoute, reseed: boolean) => {
    routeRef.current = next;
    setRoute(next);
    if (reseed) {
      setCompanySeed(next.ticker);
      setMarketSeed(next.marketSymbol);
      setIndicatorSeed(next.indicatorId);
    }
  };

  // First canonical-state response decides adoption/migration once.
  // Adoption happens only before first paint: in the initial state
  // (prefetch landed) or here while the restore gate still holds
  // the content area. A user who already navigated, interacted, or
  // is reading a painted screen is never yanked to another screen.
  const canonicalHandledRef = useRef(false);
  useEffect(() => {
    if (canonicalHandledRef.current) return;
    if (shellStateQuery.isError) {
      canonicalHandledRef.current = true;
      closeRestoreGate();
      setCanonicalSettled(true);
      return;
    }
    const data = shellStateQuery.data;
    if (!data) return;
    canonicalHandledRef.current = true;
    serverVersionRef.current = data.version;
    const serverRoute = routeFromRecord(data);
    const serverWins = !initial.hashRoute && !initial.cache.pending
      && data.exists && data.version >= initial.cache.version;
    if (serverWins && !userNavigatedRef.current && !interactedRef.current
      && restoreGateOpenRef.current) {
      // Nothing has painted yet, so adopting cannot swap a screen
      // the user is reading.
      canonicalHashRef.current = formatHash(serverRoute);
      applyRoute(serverRoute, true);
      window.history.replaceState(null, "", formatHash(serverRoute));
      writeShellCache(serverRoute, data.version, false);
    } else if (data.exists && sameRoute(serverRoute, routeRef.current)) {
      canonicalHashRef.current = formatHash(serverRoute);
      writeShellCache(serverRoute, data.version, false);
    } else if (serverWins && !userNavigatedRef.current
      && !sameRoute(serverRoute, routeRef.current)) {
      // The canonical route landed after a different screen painted
      // (stale cache, gate timeout) or after the user engaged with
      // it. Keep the painted screen; defer instead of swapping.
      // The persist effect leaves the canonical pointer untouched
      // until the user navigates, so the next open can still
      // restore this route before first paint.
      canonicalDeferredRef.current = true;
    }
    // Otherwise the current route (deep link, pending cache, the
    // user's own navigation, or a first-run cache migration) is
    // saved by the effect below.
    closeRestoreGate();
    setCanonicalSettled(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shellStateQuery.data, shellStateQuery.isError]);

  // While the canonical read is undecided, engagement cancels
  // adoption for this load, and the restore gate times out so a
  // slow read cannot hold the content area hostage. After either,
  // a late canonical route defers (above) instead of swapping the
  // screen the user is already looking at.
  useEffect(() => {
    if (canonicalSettled) return;
    const engage = () => {
      interactedRef.current = true;
      closeRestoreGate();
    };
    const onScroll = () => {
      if (window.scrollY > 8) engage();
    };
    window.addEventListener("pointerdown", engage, { passive: true });
    window.addEventListener("touchstart", engage, { passive: true });
    window.addEventListener("wheel", engage, { passive: true });
    window.addEventListener("keydown", engage);
    window.addEventListener("scroll", onScroll, { passive: true });
    const timer = restoreGateOpenRef.current
      ? window.setTimeout(closeRestoreGate, RESTORE_GATE_MS)
      : null;
    return () => {
      window.removeEventListener("pointerdown", engage);
      window.removeEventListener("touchstart", engage);
      window.removeEventListener("wheel", engage);
      window.removeEventListener("keydown", engage);
      window.removeEventListener("scroll", onScroll);
      if (timer !== null) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canonicalSettled]);

  // Saves are serialized: a navigation while a save is in flight
  // queues only the latest route, so an older save can never land
  // after a newer one and resurrect a stale canonical screen
  // (which the next open would then restore).
  const enqueueSave = (next: ShellRoute) => {
    if (saveInFlightRef.current) {
      queuedSaveRef.current = next;
      return;
    }
    saveInFlightRef.current = true;
    const hash = formatHash(next);
    saveShellState.mutate(next, {
      onSuccess: (result) => {
        serverVersionRef.current = result.version;
        canonicalHashRef.current = hash;
        if (formatHash(routeRef.current) === hash) {
          writeShellCache(routeRef.current, result.version, false);
        }
      },
      onError: () => {
        // Cache stays pending; the next navigation or load retries.
        // Say so once per session instead of failing silently (the
        // 2026-12-24 audit found no canonical state in the real
        // store and no signal that saves were not landing).
        if (!saveFailureNoticedRef.current) {
          saveFailureNoticedRef.current = true;
          props.setNotice(
            "화면 위치를 서버 정본에 저장하지 못했습니다. 이 기기에는 남아 있고 다음 이동 때 다시 시도합니다.",
          );
        }
      },
      onSettled: () => {
        saveInFlightRef.current = false;
        const queued = queuedSaveRef.current;
        queuedSaveRef.current = null;
        if (queued && formatHash(queued) !== hash) enqueueSave(queued);
      },
    });
  };

  // Persist every route change: cache immediately (pending), server
  // debounced. Saves wait for the canonical read so a stale cache
  // cannot clobber a newer state from another device. A deferred
  // canonical route (arrived after paint) is not overwritten by
  // the painted screen either — only the user's own navigation
  // replaces it.
  useEffect(() => {
    if (!canonicalSettled) return;
    if (canonicalDeferredRef.current && !userNavigatedRef.current) return;
    const hash = formatHash(route);
    if (canonicalHashRef.current === hash) {
      writeShellCache(route, serverVersionRef.current, false);
      return;
    }
    writeShellCache(route, serverVersionRef.current, true);
    const timer = window.setTimeout(() => enqueueSave(route), 500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, canonicalSettled]);

  // Back/forward and manual hash edits.
  useEffect(() => {
    const onHashChange = () => {
      const parsed = parseHash(window.location.hash, routeRef.current);
      if (!parsed) {
        window.history.replaceState(null, "", formatHash(routeRef.current));
        return;
      }
      if (formatHash(parsed) === formatHash(routeRef.current)
        && sameRoute(parsed, routeRef.current)) return;
      userNavigatedRef.current = true;
      closeRestoreGate();
      applyRoute(parsed, true);
      setMenuOpen(false);
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const navigate = (next: ShellRoute, reseed = false) => {
    userNavigatedRef.current = true;
    closeRestoreGate();
    applyRoute(next, reseed);
    const hash = formatHash(next);
    if (window.location.hash !== hash) window.location.hash = hash;
    setMenuOpen(false);
    window.scrollTo({ top: 0 });
  };
  // In-page selection change: route + hash replace, no history entry,
  // no remount, no scroll.
  const updateParam = (patch: Partial<ShellRoute>) => {
    const next = { ...routeRef.current, ...patch };
    if (sameRoute(next, routeRef.current)) return;
    userNavigatedRef.current = true;
    closeRestoreGate();
    applyRoute(next, false);
    window.history.replaceState(null, "", formatHash(next));
  };
  const go = (next: ScreenId) => {
    navigate({ ...routeRef.current, screen: next });
    setOpenGroup(null);
    setPinnedGroup(null);
  };
  const openIndicator = (id: string) => {
    navigate({ ...routeRef.current, screen: "indicators", indicatorId: id }, true);
    setOpenGroup(null);
    setPinnedGroup(null);
  };
  const runCommand = (target: CommandTarget) => {
    if (target.kind === "company") {
      navigate({ ...routeRef.current, screen: "companies", ticker: target.ticker }, true);
    } else if (target.kind === "market") {
      navigate({ ...routeRef.current, screen: "markets", marketSymbol: target.symbol }, true);
    } else if (target.kind === "indicator") {
      openIndicator(target.id);
    } else if (target.screen.startsWith("terminal:")) {
      const tab = target.screen.slice("terminal:".length);
      navigate({
        ...routeRef.current, screen: "terminal",
        terminalTab: isTerminalTabId(tab) ? tab : routeRef.current.terminalTab,
      });
    } else if (isScreenId(target.screen)) {
      go(target.screen);
    }
  };
  // Report selection lives in the route (deep-linkable); App's state
  // is superseded by this override for every screen that reads it.
  const shellProps: ShellProps = {
    ...props,
    researchReportId: route.reportId as ReportId,
    onResearchReportIdChange: (id) => updateParam({ reportId: id }),
  };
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
        navigate({ ...routeRef.current, screen: "markets", marketSymbol: alert.symbol }, true);
      } else {
        navigate({ ...routeRef.current, screen: "companies", ticker: alert.symbol }, true);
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
                <span className="block text-[11px] font-medium text-[var(--dim)]">실패한 제공처는 기존 저장 데이터 유지</span>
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
                    <span className={`block text-[10px] font-black tracking-[0.18em] ${active ? "text-[var(--bg)]" : "text-[var(--accent)]"}`}>
                      {group.en}
                    </span>
                    <span className="block text-sm font-black">{group.ko}</span>
                  </span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 12 12"
                    className={`h-3 w-3 shrink-0 transition-transform duration-200 ${open ? "rotate-180" : ""} ${active ? "text-[var(--bg)]" : "text-[var(--dim)]"}`}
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
          {restoreGateOpen
            ? "지난 화면 복원 중"
            : `${activeGroup ? `${activeGroup.en} · ` : ""}${SCREEN_LABEL[screen]}`}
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
                        <span className={`mt-0.5 block text-[11px] leading-snug ${screen === item.id ? "text-[var(--bg)]" : "text-[var(--dim)]"}`}>{item.desc}</span>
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
                <span className={`block text-[11px] ${screen === item.id ? "text-[var(--bg)]" : "text-[var(--dim)]"}`}>{item.sub}</span>
              </button>
            ))}
          </div>
        </nav>
      )}

      {props.data.providers.some((p) => providerState(p).tone === "bad") && (
        <p className="mt-3 bg-[var(--bad-bg)] px-3 py-2 text-[12px] leading-relaxed text-[var(--bad)]" role="alert">
          수집 실패 중인 제공처:{" "}
          {props.data.providers.filter((p) => providerState(p).tone === "bad").map((p) => (
            <span key={p.provider} className="mr-2 inline-flex flex-wrap items-center gap-1">
              {p.labelKo}
              {p.lastSuccessAt && (
                <StaleBadge asOf={p.lastSuccessAt} budgetMinutes={48 * 60} labelKo="마지막 성공" />
              )}
            </span>
          ))}
          — 표시 중인 값은 마지막으로 성공한 저장본입니다. 출처·설정에서 사유를 확인하세요.
        </p>
      )}
      <main>
        {restoreGateOpen ? (
          // Restore gate: no cache to paint and the canonical read
          // is still in flight. Masthead/menu above stay live; only
          // the content area waits (bounded by RESTORE_GATE_MS), so
          // a guessed screen never paints and then gets swapped.
          <p className="py-12 text-sm text-[var(--dim)]" role="status">
            지난 화면을 복원하는 중입니다…
          </p>
        ) : (
        <>
        {/* Per-screen guard: a render error in one (possibly restored)
            screen must not blank the whole page; header/menu stay alive
            and the fallback can send the user home. Keyed by screen so
            navigating away resets a failed screen. */}
        <ScreenErrorBoundary key={screen} onRecover={() => go("home")}>
        {screen === "home" && <HomeScreen {...shellProps} go={go} openIndicator={openIndicator} />}
        {screen === "markets" && (
          <Suspense fallback={screenFallback}>
            <MarketsScreen key={marketSeed} data={props.data} setNotice={props.setNotice} extras={props.renderMarketsExtras} initialSymbol={route.marketSymbol} onSelectSymbol={(symbol) => updateParam({ marketSymbol: symbol })} />
          </Suspense>
        )}
        {screen === "indicators" && (
          <Suspense fallback={screenFallback}>
            <IndicatorsScreen key={indicatorSeed ?? "default"} data={props.data} initialId={indicatorSeed} extras={props.renderIndicatorsExtras} onPrimaryChange={(id) => updateParam({ indicatorId: id })} />
          </Suspense>
        )}
        {screen === "regimes" && (
          <Suspense fallback={screenFallback}>
            <RegimesScreen extras={props.renderRegimesExtras} />
          </Suspense>
        )}
        {screen === "connect" && <ConnectScreen data={props.data} openIndicator={openIndicator} />}
        {screen === "politics" && <PoliticsScreen {...shellProps} />}
        {screen === "companies" && <CompaniesScreen key={companySeed} {...shellProps} initialTicker={route.ticker} onTickerChange={(ticker) => updateParam({ ticker })} />}
        {screen === "reports" && <ReportsScreen {...shellProps} />}
        {screen === "calendar" && <CalendarScreen data={props.data} setNotice={props.setNotice} />}
        {screen === "terminal" && (
          <Suspense fallback={screenFallback}>
          <TerminalScreen
            data={props.data}
            initialTab={route.terminalTab as TerminalTab}
            onTabChange={(tab) => updateParam({ terminalTab: tab })}
            onOpenCompany={(ticker) => navigate({ ...routeRef.current, screen: "companies", ticker }, true)}
          />
          </Suspense>
        )}
        {screen === "roadmap" && (
          <div>
            <ScreenHead
              eyebrow="EXPLORE · 워크스페이스"
              title="총수익률 · 원장 · 정책과 유동성"
              sub="배당 조정 총수익률, 실제 거래 원장, 정책·유동성·입찰, 티커 태깅 뉴스, 격리 검토 큐를 멀티패널로 봅니다."
            />
            <Suspense fallback={screenFallback}><WorkspaceScreen /></Suspense>
          </div>
        )}
        {screen === "freedata" && (
          <div>
            <ScreenHead
              eyebrow="EXPLORE · 무료 공식 데이터"
              title="공매도 · 내부자 · 기관 · 선물 포지션"
              sub="FINRA 공매도 잔고와 일별 거래량, SEC 내부자 거래와 13F, CFTC COT, CBOE VIX 기간구조, EIA 재고, 뉴욕연준 SOFR과 유동성, 하원 의원 PTR 공시를 공식 무료 소스에서 수집합니다."
            />
            <Suspense fallback={screenFallback}><FreeDataScreen /></Suspense>
          </div>
        )}
        {screen === "forecast" && (
          <div>
            <ScreenHead
              eyebrow="EXPLORE · 예측 기록·평가 루프"
              title="예측을 먼저 고정하고, 결과로 채점합니다"
              sub="시스템 규칙 예측은 매주 발행되고 기한 뒤 저장값으로 자동 평가됩니다. 판단 예측도 기한 전에 고정하면 같은 원장에서 Brier·적중률·보정으로 채점되고, 빗나간 예측은 실패 원인 검토가 닫혀야 합니다."
            />
            <Suspense fallback={screenFallback}>
              <ForecastScreen setNotice={props.setNotice} />
            </Suspense>
          </div>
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
            {/* Frozen research layer lives at archive level: reachable
                only from inside the archive, never from the header
                (2026-12-21 necessity cleanup). Records preserved. */}
            <div className="mt-10 border-t border-[var(--border)] pt-4">
              <p className="text-xs font-bold text-[var(--dim)]">동결 아카이브</p>
              <button
                type="button"
                onClick={() => go("institute")}
                className="mt-1 text-left text-sm font-bold text-[var(--dim)] underline decoration-[var(--border-strong)] underline-offset-4 hover:text-[var(--text)]"
              >
                Research · 기관 연구 엔진 (동결) — 기록 보존 · 정량 연구 A~E · 가설·전망
              </button>
            </div>
          </div>
        )}
        {screen === "sources" && (
          <div>
            <ScreenHead
              eyebrow="운영 · 출처와 설정"
              title="데이터 커버리지와 운영 상태"
              sub="제공처 연결 상태와 마지막 성공·실패, 데이터 커버리지 감사, 자동 갱신 작업과 장애 기록을 확인합니다."
            />
            {props.renderSources()}
          </div>
        )}
        </ScreenErrorBoundary>
        </>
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
