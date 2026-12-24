// Markets screen (P2-1 split from design.tsx): full-universe and
// top-500 panels plus ETF/sector market analysis. Renders stored
// values only; provenance and gate badges come from design-shared.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { invalidateKeys } from "./query-scope";
import { fmtKst, fmtNumber, fmtSigned, type Dashboard } from "./lib";
import {
  Chip, DeltaText, EmptyState, GateBadge, MultiSeriesChart, PriceChart,
  SectorHeatmap,
} from "./components";
import { FIELDS, RangeChips, SERIES_COLORS, ScreenHead, daysOf, priceSourceLabel } from "./design-shared";
import { MarketImpact, drawdownImpact, has, sPct, volatilityImpact, type ImpactItem } from "./impact";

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
    queryFn: () => api.getPriceChart({ symbol: selected ?? "SPY", days: null }),
    enabled: selected !== null,
    staleTime: 5 * 60_000,
  });
  const collectList = useMutation({
    mutationFn: () => api.collectFullUniverse({ mode: "list", maxSymbols: 1, maxSeconds: 120, idempotencyKey: crypto.randomUUID() }),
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
          idempotencyKey: crypto.randomUUID(),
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
      await invalidateKeys(queryClient, ["fullUniverse", "top500", "financialCoverage", "screener", "dashboard", "alerts", "pricePanel", "fullUniverseChart", "top500Chart", "practitionerMarket"]);
    }
  }

  const data = full.data;
  const chartItem = chart.data;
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
              ) : chartItem && chartItem.bars.length > 0 ? (
                <PriceChart
                  title={`${selected} 가격`}
                  bars={chartItem.bars}
                  events={chartItem.events}
                  sourceLabel={priceSourceLabel(chartItem.sources)}
                  adjustedLabel={chartItem.adjustedCount > 0 ? `${fmtNumber(chartItem.adjustedCount, 0)}거래일 보유` : undefined}
                  showRangeControls
                />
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
    queryFn: () => api.getPriceChart({ symbol: selected ?? "SPY", days: null }),
    enabled: selected !== null,
    staleTime: 5 * 60_000,
  });
  const collect = useMutation({
    mutationFn: (args: { mode: "backfill" | "recent" | "list"; maxSymbols: number }) =>
      api.collectTop500({ ...args, idempotencyKey: crypto.randomUUID() }),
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
  const chartItem = chart.data;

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
              ) : chartItem && chartItem.bars.length > 0 ? (
                <PriceChart
                  title={`${selected} 가격`}
                  bars={chartItem.bars}
                  events={chartItem.events}
                  sourceLabel={priceSourceLabel(chartItem.sources)}
                  adjustedLabel={chartItem.adjustedCount > 0 ? `${fmtNumber(chartItem.adjustedCount, 0)}거래일 보유` : undefined}
                  showRangeControls
                />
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

export function MarketsScreen({ data, setNotice, extras, initialSymbol, onSelectSymbol }: { data: Dashboard; setNotice: (m: string) => void; extras: () => ReactNode; initialSymbol?: string; onSelectSymbol?: (symbol: string) => void }) {
  const [range, setRange] = useState("1년");
  const [selected, setSelectedState] = useState(initialSymbol ?? "SPY");
  // P1-4: selection changes update the shell route (hash + canonical
  // state) without remounting this screen.
  const setSelected = (symbol: string) => {
    setSelectedState(symbol);
    onSelectSymbol?.(symbol);
  };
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
  const activeSymbol = (bySymbol.get(selected) ?? items[0])?.symbol;
  const priceChart = useQuery({
    queryKey: ["priceChart", activeSymbol, range],
    queryFn: () => api.getPriceChart({ symbol: activeSymbol ?? "SPY", days: daysOf(range) }),
    enabled: activeSymbol !== undefined,
    staleTime: 5 * 60_000,
  });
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

  // Relative indexed chart for the four index ETFs. Every series is
  // rebased to a COMMON start date (the latest first bar among the
  // four): rebasing each ETF to its own first bar would compare
  // cumulative returns over different spans whenever one history
  // starts later (e.g. DIA gaps), which is exactly the distortion a
  // rebased comparison chart exists to prevent.
  const relBaseDate = useMemo(() => {
    const firsts = indexSymbols
      .map((s) => [...(bySymbol.get(s)?.points ?? [])].sort((a, b) => a.date.localeCompare(b.date))[0]?.date)
      .filter((d): d is string => Boolean(d))
      .sort();
    return firsts[firsts.length - 1] ?? null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.data]);
  const relDates = useMemo(() => {
    const dates = new Set<string>();
    for (const s of indexSymbols) {
      for (const p of bySymbol.get(s)?.points ?? []) {
        if (!relBaseDate || p.date >= relBaseDate) dates.add(p.date);
      }
    }
    return [...dates].sort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel.data, relBaseDate]);
  const relRows = relDates.map((date) => {
    const row: Record<string, string | number | null> = { x: date, period: date };
    for (const s of indexSymbols) {
      const pts = [...(bySymbol.get(s)?.points ?? [])].sort((a, b) => a.date.localeCompare(b.date));
      const base = pts.find((p) => !relBaseDate || p.date >= relBaseDate)?.value;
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
                    {priceChart.isPending ? (
                      <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-10 text-sm text-[var(--dim)]">가격 차트(OHLCV)를 불러오는 중입니다…</p>
                    ) : priceChart.isError || !priceChart.data ? (
                      <p className="border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-sm text-[var(--dim)]">
                        가격 차트를 불러오지 못했습니다. 저장 일봉은 그대로입니다.
                        <button type="button" onClick={() => void priceChart.refetch()} className="ml-2 font-bold text-[var(--accent)] underline">다시 시도</button>
                      </p>
                    ) : (
                      <PriceChart
                        title={`${active.symbol} 가격`}
                        bars={priceChart.data.bars}
                        events={priceChart.data.events}
                        sourceLabel={priceSourceLabel(priceChart.data.sources)}
                        adjustedLabel={priceChart.data.adjustedCount > 0 ? `${fmtNumber(priceChart.data.adjustedCount, 0)}거래일 보유` : undefined}
                      />
                    )}
                  </div>
                </>
              )}
            </div>
            <div className="min-w-0">
              <h3 className="headline text-[20px] font-black">추종 ETF 상대 수익률</h3>
              <p className="mt-0.5 text-[12px] text-[var(--dim)]">
                SPY·QQQ·DIA·IWM 공통 시작일{relBaseDate ? ` (${relBaseDate})` : ""} 종가를 0%로 맞춘 누적 가격 변화(배당 제외).
              </p>
              <div className="mt-2">
                <MultiSeriesChart
                  title={`${range} 누적 가격 변화`}
                  unitLabel="%"
                  rows={relRows}
                  height={260}
                  endLabels
                  series={indexSymbols.map((s, i) => ({
                    key: s,
                    label: s,
                    color: SERIES_COLORS[i] ?? "var(--accent)",
                    axis: "left" as const,
                  }))}
                  note={`실제 일봉 종가로 계산했습니다. ETF 가격이며 지수 수준이 아닙니다.${relBaseDate ? ` 네 ETF 모두 ${relBaseDate} 이후 첫 종가를 0%로 맞췄습니다.` : ""}`}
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

