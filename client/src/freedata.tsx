// Free official data screens (2026-12-21): FINRA short interest /
// daily short volume, SEC Form 4 + 13F, CFTC COT, CBOE VIX term
// structure, EIA natural-gas storage, NY Fed SOFR/SOMA, House PTR
// filings + parsed transactions. Every figure comes from a stored row
// with its as-of date and a stale badge against the source's
// publication cadence; verified limits (CBOE option chain blocked,
// EIA petroleum via FRED, Senate PTR) are stated on screen.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { fmtNumber, fmtSigned } from "./lib";
import { EmptyState, SectionTitle, StaleBadge } from "./components";

const btnCls =
  "border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50";
const thCls = "px-2 py-1.5 text-right font-bold";
const tdCls = "tnum px-2 py-1.5 text-right font-mono";

const num = (v: number | null, digits = 2, suffix = ""): string =>
  v === null || !Number.isFinite(v) ? "—" : `${fmtNumber(v, digits)}${suffix}`;

function usdCompact(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "−" : "";
  const a = Math.abs(v);
  if (a >= 1e12) return `${sign}$${fmtNumber(a / 1e12, 2)}조`;
  if (a >= 1e9) return `${sign}$${fmtNumber(a / 1e9, 1)}B`;
  if (a >= 1e6) return `${sign}$${fmtNumber(a / 1e6, 1)}M`;
  if (a >= 1e3) return `${sign}$${fmtNumber(a / 1e3, 0)}K`;
  return `${sign}$${fmtNumber(a, 0)}`;
}

function SignedNum({ value, digits = 1, suffix = "" }: {
  value: number | null; digits?: number; suffix?: string;
}) {
  if (value === null || !Number.isFinite(value)) {
    return <span className="text-[var(--dim)]">—</span>;
  }
  const color = value > 0 ? "text-[var(--up)]" : value < 0 ? "text-[var(--down)]" : "";
  return (
    <span className={`tnum font-semibold ${color}`}>
      {fmtSigned(value, digits, suffix)}
    </span>
  );
}

const CODE_LABEL: Record<string, string> = {
  P: "시장 매수", S: "시장 매도", A: "부여", M: "옵션 행사",
  F: "세금 납부", G: "증여", D: "처분", C: "전환", X: "행사",
};

export function FreeDataScreen() {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const [cotMarket, setCotMarket] = useState("13874A");
  const [managerCik, setManagerCik] = useState("");
  const overview = useQuery({
    queryKey: ["freeDataOverview"],
    queryFn: () => api.getFreeDataOverview({}),
    staleTime: 5 * 60_000,
  });
  const cotHistory = useQuery({
    queryKey: ["cotHistory", cotMarket],
    queryFn: () => api.getCotHistory({ marketCode: cotMarket }),
    staleTime: 5 * 60_000,
  });
  const manager = useQuery({
    queryKey: ["manager13f", managerCik],
    queryFn: () => api.get13FManager({ managerCik }),
    enabled: managerCik !== "",
    staleTime: 5 * 60_000,
  });
  const collect = useMutation({
    mutationFn: async (force: boolean) =>
      api.collectFreeData({ force, only: [], symbols: [], idempotencyKey: crypto.randomUUID() }),
    onSuccess: (r) => {
      void queryClient.invalidateQueries({ queryKey: ["freeDataOverview"] });
      void queryClient.invalidateQueries({ queryKey: ["cotHistory"] });
      void queryClient.invalidateQueries({ queryKey: ["screener"] });
      setNotice(r.steps.map((s) =>
        `${s.source}: ${s.skipped ? "건너뜀" : !s.ok ? "실패" : s.complete ? "성공" : "부분 수집"} — ${s.detailKo}`,
      ).join("\n"));
    },
    onError: (e) => setNotice(`수집 실패: ${e instanceof Error ? e.message : String(e)}`),
  });

  if (overview.isPending) {
    return <p className="py-8 text-sm text-[var(--dim)]">무료 공식 데이터를 불러오는 중입니다…</p>;
  }
  if (overview.isError || !overview.data) {
    return <EmptyState>무료 공식 데이터를 불러오지 못했습니다. 잠시 후 다시 열어 보세요.</EmptyState>;
  }
  const d = overview.data;
  const cotRows = cotHistory.data?.rows ?? [];
  const cotMax = Math.max(1, ...cotRows.map((r) => Math.abs(r.noncommNet ?? 0)));

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 py-3">
        <button type="button" className={btnCls} disabled={collect.isPending}
          onClick={() => collect.mutate(false)}>
          {collect.isPending ? "수집 중…" : "주기 도래분 수집"}
        </button>
        <button type="button" className={btnCls} disabled={collect.isPending}
          onClick={() => collect.mutate(true)}>
          전체 강제 수집
        </button>
        <span className="text-[12px] text-[var(--dim)]">
          일간 스케줄이 매일 확인해 새 공시·발표만 저장합니다. 부분 수집은 다음 실행에서 이어집니다.
        </span>
      </div>
      {notice && (
        <pre className="mb-3 whitespace-pre-wrap bg-[var(--surface-alt)] px-3 py-2 text-[12px] leading-relaxed" role="status">
          {notice}
        </pre>
      )}

      <SectionTitle>소스 커버리지와 신선도</SectionTitle>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[13px] sm:min-w-[640px]">
          <thead>
            <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
              <th className="px-2 py-1.5">데이터</th>
              <th className="px-2 py-1.5">출처</th>
              <th className={thCls}>저장 행</th>
              <th className="px-2 py-1.5">수집 주기</th>
              <th className="px-2 py-1.5">기준일</th>
            </tr>
          </thead>
          <tbody>
            {d.sources.map((s) => (
              <tr key={s.source} className="border-b border-[var(--border)]">
                <td className="px-2 py-1.5 font-bold">{s.labelKo}</td>
                <td className="px-2 py-1.5 text-[var(--dim)]">{s.sourceLabelKo}</td>
                <td className={tdCls}>{fmtNumber(s.rows, 0)}</td>
                <td className="px-2 py-1.5">{s.cadenceKo}</td>
                <td className="px-2 py-1.5">
                  {s.latestAsOf ?? "미수집"}{" "}
                  {s.latestAsOf && (
                    <StaleBadge
                      asOf={`${s.latestAsOf}T00:00:00Z`}
                      budgetMinutes={s.budgetMinutes}
                      labelKo="기준"
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <SectionTitle>VIX 기간구조 (CBOE 공식 지수)</SectionTitle>
      {d.vixCurve.every((v) => v.close === null) ? (
        <EmptyState>아직 수집된 VIX 기간구조가 없습니다. 위 수집 버튼을 눌러 보세요.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                <th className="px-2 py-1.5">만기</th>
                <th className={thCls}>최신</th>
                <th className={thCls}>1주 전</th>
                <th className={thCls}>1개월 전</th>
                <th className="px-2 py-1.5">기준일</th>
              </tr>
            </thead>
            <tbody>
              {d.vixCurve.map((v) => (
                <tr key={v.tenor} className="border-b border-[var(--border)]">
                  <td className="px-2 py-1.5 font-bold">{v.tenor} ({v.labelKo})</td>
                  <td className={tdCls}>{num(v.close)}</td>
                  <td className={tdCls}>{num(v.weekAgo)}</td>
                  <td className={tdCls}>{num(v.monthAgo)}</td>
                  <td className="px-2 py-1.5">{v.date ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
            단기(9일·30일)가 장기보다 높으면 백워데이션으로, 단기 공포가 장기 기대보다
            큰 상태입니다. 옵션 체인 자체는 CBOE 지연 호가가 이 환경에서 차단돼
            제공하지 못합니다.
          </p>
        </div>
      )}

      <SectionTitle>뉴욕연준 기준금리와 유동성 (SOFR · SOMA)</SectionTitle>
      {d.nyfed.length === 0 ? (
        <EmptyState>아직 수집된 뉴욕연준 금리가 없습니다.</EmptyState>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-3 lg:grid-cols-5">
            {d.nyfed.map((r) => (
              <div key={r.rateType} className="bg-[var(--surface)] px-3 py-2.5">
                <p className="text-[12px] font-bold text-[var(--dim)]">
                  {r.rateType} · {r.date}
                </p>
                <p className="tnum mt-0.5 text-[17px] font-black">
                  {num(r.percentRate)}%
                  {r.prevRate !== null && (
                    <span className="ml-1.5 text-[12px]">
                      <SignedNum value={(r.percentRate - r.prevRate) * 100} digits={0} suffix="bp" />
                    </span>
                  )}
                </p>
                <p className="text-[12px] text-[var(--dim)]">
                  거래량 {r.volumeBillions !== null ? `$${fmtNumber(r.volumeBillions, 0)}B` : "—"}
                </p>
              </div>
            ))}
          </div>
          {d.soma && (
            <p className="mt-2 text-sm leading-relaxed">
              연준 SOMA 보유 총액 <b className="tnum">{usdCompact(d.soma.totalUsd)}</b>
              {" "}({d.soma.asOfDate} 기준, 4주 변화{" "}
              <b className="tnum">{usdCompact(d.soma.change4wUsd)}</b>) ·
              국채 노트·본드 {usdCompact(d.soma.notesBondsUsd)} · 빌 {usdCompact(d.soma.billsUsd)} ·
              MBS {usdCompact(d.soma.mbsUsd)}
            </p>
          )}
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
            SOFR은 국채 담보 익일물 환매조건부 금리로, EFFR(무담보)보다 높게 벌어지면
            담보·자금 시장의 긴장을 뜻합니다. SOMA 총액 감소는 양적긴축(QT) 진행을 보여줍니다.
          </p>
        </>
      )}

      <SectionTitle>EIA 천연가스 저장량</SectionTitle>
      {d.energy.length === 0 ? (
        <EmptyState>아직 수집된 EIA 재고가 없습니다.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px] sm:min-w-[560px]">
            <thead>
              <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                <th className="px-2 py-1.5">지역</th>
                <th className={thCls}>저장량 (Bcf)</th>
                <th className={thCls}>주간 변화</th>
                <th className={thCls}>전년 대비</th>
                <th className={thCls}>5년 평균 대비</th>
                <th className="px-2 py-1.5">기준주</th>
              </tr>
            </thead>
            <tbody>
              {d.energy.map((e) => (
                <tr key={e.seriesId} className="border-b border-[var(--border)]">
                  <td className="px-2 py-1.5 font-bold">{e.labelKo}</td>
                  <td className={tdCls}>{fmtNumber(e.value, 0)}</td>
                  <td className={tdCls}><SignedNum value={e.netChange} digits={0} /></td>
                  <td className={tdCls}><SignedNum value={e.pctVsYearAgo} suffix="%" /></td>
                  <td className={tdCls}><SignedNum value={e.pctVsFiveYearAvg} suffix="%" /></td>
                  <td className="px-2 py-1.5">{e.date}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--dim)]">
            원유·휘발유·증류유 재고는 EIA 직접 파일이 차단돼 기존 FRED 채널의 EIA
            공식 시리즈로 지표 화면에서 봅니다.
          </p>
        </div>
      )}

      <SectionTitle>CFTC COT 선물 포지션 (주간)</SectionTitle>
      {d.cot.length === 0 ? (
        <EmptyState>아직 수집된 COT 포지션이 없습니다.</EmptyState>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13px] sm:min-w-[640px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">시장</th>
                  <th className={thCls}>미결제약정</th>
                  <th className={thCls}>비상업 순포지션</th>
                  <th className={thCls}>주간 변화</th>
                  <th className={thCls}>OI 대비</th>
                  <th className={thCls}>매니지드머니 순</th>
                  <th className="px-2 py-1.5">보고일</th>
                </tr>
              </thead>
              <tbody>
                {d.cot.map((c) => (
                  <tr key={c.marketCode} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5">
                      <button type="button" onClick={() => setCotMarket(c.marketCode)}
                        aria-label={`${c.labelKo} COT 이력 보기`}
                        className={`font-bold underline decoration-[var(--bronze)] decoration-2 underline-offset-4 ${cotMarket === c.marketCode ? "text-[var(--accent)]" : ""}`}>
                        {c.labelKo}
                      </button>
                    </td>
                    <td className={tdCls}>{c.openInterest !== null ? fmtNumber(c.openInterest, 0) : "—"}</td>
                    <td className={tdCls}><SignedNum value={c.noncommNet} digits={0} /></td>
                    <td className={tdCls}><SignedNum value={c.noncommNetChange} digits={0} /></td>
                    <td className={tdCls}><SignedNum value={c.netPctOfOi} suffix="%" /></td>
                    <td className={tdCls}><SignedNum value={c.managedMoneyNet} digits={0} /></td>
                    <td className="px-2 py-1.5">{c.reportDate}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {cotRows.length > 1 && (
            <div className="mt-3">
              <p className="text-[13px] font-bold">
                {cotHistory.data?.labelKo} 비상업 순포지션 이력 ({cotRows[0]?.reportDate} ~ {cotRows[cotRows.length - 1]?.reportDate})
              </p>
              <div className="mt-1 flex h-24 items-stretch gap-px" role="img"
                aria-label={`${cotHistory.data?.labelKo} 비상업 순포지션 주간 이력 막대`}>
                {cotRows.slice(-104).map((r) => {
                  const v = r.noncommNet ?? 0;
                  const h = Math.max(2, (Math.abs(v) / cotMax) * 48);
                  return (
                    <div key={r.reportDate} className="relative flex-1"
                      title={`${r.reportDate} 순포지션 ${fmtNumber(v, 0)}`}>
                      <div className="absolute left-0 right-0 top-1/2 border-t border-[var(--border-strong)]" />
                      <div
                        className={`absolute left-0 right-0 ${v >= 0 ? "bg-[var(--up)]" : "bg-[var(--down)]"}`}
                        style={v >= 0
                          ? { bottom: "50%", height: `${h}%` }
                          : { top: "50%", height: `${h}%` }}
                      />
                    </div>
                  );
                })}
              </div>
              <p className="mt-1 text-[12px] text-[var(--dim)]">
                비상업(투기) 순포지션이 극단으로 몰리면 반대 방향 재료에 취약해집니다.
                매니지드머니는 원자재 시장의 CTA·헤지펀드 포지션으로, 금융선물은
                비상업 합계만 제공합니다.
              </p>
            </div>
          )}
        </>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-label="공매도 잔고 상위">
          <SectionTitle>공매도 잔고 상위 (days to cover)</SectionTitle>
          {d.topDaysToCover.length === 0 ? (
            <EmptyState>아직 수집된 공매도 잔고가 없습니다.</EmptyState>
          ) : (
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">종목</th>
                  <th className={thCls}>days to cover</th>
                  <th className={thCls}>잔고</th>
                  <th className={thCls}>변화율</th>
                </tr>
              </thead>
              <tbody>
                {d.topDaysToCover.map((r) => (
                  <tr key={r.symbol} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-mono font-black">{r.symbol}</td>
                    <td className={tdCls}>{num(r.daysToCover)}</td>
                    <td className={tdCls}>{fmtNumber(r.currentShort, 0)}</td>
                    <td className={tdCls}><SignedNum value={r.changePct} suffix="%" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-1.5 text-[12px] text-[var(--dim)]">
            일평균 거래량 10만 주 이상 종목만, 결제일 {d.topDaysToCover[0]?.settlementDate ?? "—"} 기준.
            days to cover가 크면 숏 커버링 수요가 가격을 밀어 올릴 여지가 큽니다.
          </p>
        </section>
        <section aria-label="일별 공매도 비율 상위">
          <SectionTitle>일별 공매도 비율 상위</SectionTitle>
          {d.topShortRatio.length === 0 ? (
            <EmptyState>아직 수집된 일별 공매도 거래량이 없습니다.</EmptyState>
          ) : (
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">종목</th>
                  <th className={thCls}>공매도 비율</th>
                  <th className={thCls}>총거래량</th>
                </tr>
              </thead>
              <tbody>
                {d.topShortRatio.map((r) => (
                  <tr key={r.symbol} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-mono font-black">{r.symbol}</td>
                    <td className={tdCls}>{num(r.shortRatioPct, 1, "%")}</td>
                    <td className={tdCls}>{fmtNumber(r.totalVolume, 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-1.5 text-[12px] text-[var(--dim)]">
            총거래량 100만 주 이상, {d.topShortRatio[0]?.date ?? "—"} 기준. 시장조성
            헤지가 섞여 있어 잔고와 같은 뜻이 아닙니다.
          </p>
        </section>
      </div>

      <SectionTitle>최근 내부자 거래 (Form 4 시장 매수·매도)</SectionTitle>
      <p className="mb-2 text-[12px] leading-relaxed text-[var(--dim)]">
        관심 종목과 핵심·확장급 순환으로 확인합니다. 핵심급 21일 내 확인{" "}
        {fmtNumber(d.insiderCoverage.coreChecked21d, 0)}/
        {fmtNumber(d.insiderCoverage.coreTotal, 0)}종목 · 확장급 확인{" "}
        {fmtNumber(d.insiderCoverage.extendedChecked21d, 0)}종목 · 거래 기록 보유{" "}
        {fmtNumber(d.insiderCoverage.symbolsWithRecords, 0)}종목. 확인했지만
        Form 4가 없는 종목과 아직 확인하지 않은 종목을 구분해 기록합니다.
      </p>
      {d.insiderRecent.length === 0 ? (
        <EmptyState>아직 수집된 내부자 거래가 없습니다. 핵심급 순환이 이어서 확인합니다.</EmptyState>
      ) : (
        <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {d.insiderRecent.map((r, i) => (
            <li key={`${r.symbol}-${r.transactionDate}-${i}`} className="flex flex-wrap items-baseline gap-x-3 py-2 text-[13px]">
              <span className="font-mono font-black">{r.symbol}</span>
              <span className={r.code === "P" ? "font-black text-[var(--up)]" : "font-black text-[var(--down)]"}>
                {CODE_LABEL[r.code] ?? r.code}
              </span>
              <span>{r.ownerName}{r.ownerTitle ? ` (${r.ownerTitle})` : r.relationship ? ` (${r.relationship})` : ""}</span>
              <span className="tnum">{r.shares !== null ? `${fmtNumber(r.shares, 0)}주` : ""} {r.price !== null ? `@ $${fmtNumber(r.price, 2)}` : ""} · {usdCompact(r.valueUsd)}</span>
              <span className="text-[var(--dim)]">{r.transactionDate}</span>
              <a href={r.sourceUrl} target="_blank" rel="noreferrer"
                className="font-bold underline decoration-[var(--bronze)] underline-offset-4">
                공시 원문
              </a>
            </li>
          ))}
        </ul>
      )}

      <SectionTitle>기관 보유 13F (추적 매니저 {d.managers13f.length}/24곳 · 기대 분기 {d.expected13fPeriod})</SectionTitle>
      <p className="mb-2 text-[12px] leading-relaxed text-[var(--dim)]">
        저장 분기 {d.holdings13fSummary.periods}개 · 2개 분기 이상 보유 매니저{" "}
        {d.holdings13fSummary.managersWithHistory}곳 · SEC FTD 확정 연결 행{" "}
        {fmtNumber(d.holdings13fSummary.confirmedRows, 0)}/
        {fmtNumber(d.holdings13fSummary.rows, 0)}
        {d.holdings13fSummary.confirmedPct !== null
          ? ` (${num(d.holdings13fSummary.confirmedPct, 1, "%")})` : ""}.
        이름 매칭 후보와 확정 연결을 구분해 표시합니다.
      </p>
      {d.managers13f.length === 0 ? (
        <EmptyState>아직 수집된 13F가 없습니다. 수집 버튼을 누르면 매니저 24곳을 한 번에 확인합니다.</EmptyState>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13px] sm:min-w-[560px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5">매니저</th>
                  <th className="px-2 py-1.5">기준 분기</th>
                  <th className={thCls}>보유 종목</th>
                  <th className={thCls}>총액</th>
                </tr>
              </thead>
              <tbody>
                {d.managers13f.map((m) => (
                  <tr key={m.managerCik} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5">
                      <button type="button" onClick={() => setManagerCik(m.managerCik)}
                        aria-label={`${m.managerName} 13F 상위 보유 보기`}
                        className={`text-left font-bold underline decoration-[var(--bronze)] decoration-2 underline-offset-4 ${managerCik === m.managerCik ? "text-[var(--accent)]" : ""}`}>
                        {m.managerName}
                      </button>
                    </td>
                    <td className="px-2 py-1.5">{m.reportPeriod}
                      <span className="block text-[11px] text-[var(--dim)]">
                        저장 {m.periodsStored}개 분기
                      </span>
                      {m.stalePeriod && (
                        <span className="ml-1 border border-[var(--border-strong)] bg-[var(--warn-bg)] px-1 text-[11px] font-black text-[var(--warn)]">
                          최신 분기 아님
                        </span>
                      )}
                    </td>
                    <td className={tdCls}>{fmtNumber(m.holdings, 0)}</td>
                    <td className={tdCls}>{usdCompact(m.totalValueUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {managerCik && manager.data && (
            <div className="mt-3">
              <p className="text-[13px] font-bold">
                {manager.data.managerName} 상위 보유 ({manager.data.reportPeriod} 기준
                {manager.data.prevPeriod ? `, 전 분기 ${manager.data.prevPeriod}와 주식수 비교` : ", 전 분기 저장본 없음"})
              </p>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-[13px] sm:min-w-[560px]">
                  <thead>
                    <tr className="border-y border-[var(--border-strong)] text-left text-[12px] text-[var(--dim)]">
                      <th className="px-2 py-1.5">종목</th>
                      <th className={thCls}>주식수</th>
                      <th className={thCls}>평가액</th>
                      <th className={thCls}>전 분기 대비 주식수</th>
                    </tr>
                  </thead>
                  <tbody>
                    {manager.data.holdings.map((h) => (
                      <tr key={`${h.cusip}-${h.putCall ?? ""}`} className="border-b border-[var(--border)]">
                        <td className="px-2 py-1.5">
                          <span className="font-bold">
                            {h.confirmedSymbol ?? h.symbol ?? h.issuerName}
                          </span>
                          {(h.confirmedSymbol ?? h.symbol) && (
                            <span className="text-[var(--dim)]"> · {h.issuerName}</span>
                          )}
                          <span className="ml-1 border border-[var(--border-strong)] px-1 text-[11px] font-black">
                            {h.linkType === "confirmed" ? "확정 연결"
                              : h.linkType === "name_match" ? "이름 매칭" : "미연결"}
                          </span>
                          {h.confirmedSymbol && h.symbol
                            && h.confirmedSymbol !== h.symbol && (
                              <span className="block text-[11px] text-[var(--dim)]">
                                이름 매칭 후보 {h.symbol}와 다름
                              </span>
                            )}
                          {h.putCall && <span className="ml-1 border border-[var(--border-strong)] px-1 text-[11px] font-black">{h.putCall}</span>}
                        </td>
                        <td className={tdCls}>{h.shares !== null ? fmtNumber(h.shares, 0) : "—"}</td>
                        <td className={tdCls}>{usdCompact(h.valueUsd)}</td>
                        <td className={tdCls}><SignedNum value={h.shareChangePct} suffix="%" /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
          <p className="mt-1.5 text-[12px] text-[var(--dim)]">
            13F는 분기말 롱 포지션을 45일 뒤 공시합니다. 현재 보유와 다를 수 있습니다. 직전 분기는 시간 예산 안에서 소급해 분기 이력을 쌓습니다.
          </p>
        </>
      )}

      <SectionTitle>하원 의원 주식 거래 공시 (PTR)</SectionTitle>
      <p className="mb-2 text-[12px] leading-relaxed text-[var(--dim)]">
        공시 {fmtNumber(d.congressParseSummary.filings, 0)}건 중 거래 상세 파싱 완료{" "}
        {fmtNumber(d.congressParseSummary.parsed, 0)}건 · 텍스트 없는 스캔본{" "}
        {fmtNumber(d.congressParseSummary.noText, 0)}건 · 실패{" "}
        {fmtNumber(d.congressParseSummary.failed, 0)}건 · 대기{" "}
        {fmtNumber(d.congressParseSummary.pending, 0)}건 · 거래 행{" "}
        {fmtNumber(d.congressParseSummary.transactions, 0)}건. 최신 공시부터
        청크로 파싱하며 금액은 공시 구간 그대로입니다.
      </p>
      {d.congressTransactions.length === 0 ? (
        <EmptyState>아직 파싱된 PTR 거래가 없습니다. 수집이 최신 공시부터 거래 상세를 채웁니다.</EmptyState>
      ) : (
        <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {d.congressTransactions.map((r, i) => (
            <li key={`${r.sourceUrl}-${r.transactionDate}-${i}`}
              className="flex flex-wrap items-baseline gap-x-3 py-2 text-[13px]">
              <span className="font-bold">{r.memberName}</span>
              {r.ownerCode && <span className="text-[var(--dim)]">{r.ownerCode}</span>}
              <span className={r.transactionType.startsWith("P")
                ? "font-black text-[var(--up)]" : "font-black text-[var(--down)]"}>
                {r.transactionType === "P" ? "매수"
                  : r.transactionType.startsWith("S") ? "매도" : "행사"}
                {r.transactionType.includes("partial") ? " (일부)" : ""}
              </span>
              <span>
                {r.ticker && <span className="font-mono font-black">{r.ticker} </span>}
                {r.assetName}
                {r.assetType ? ` [${r.assetType}]` : ""}
              </span>
              <span className="tnum">{r.amountLabel ?? "금액 구간 없음"}</span>
              <span className="text-[var(--dim)]">
                거래 {r.transactionDate ?? "—"} · 통지 {r.notificationDate ?? "—"}
                {" "}· 공시 {r.filingDate ?? "—"}
              </span>
              <a href={r.sourceUrl} target="_blank" rel="noreferrer"
                className="font-bold underline decoration-[var(--bronze)] underline-offset-4">
                PTR PDF 원문
              </a>
            </li>
          ))}
        </ul>
      )}
      {d.congressRecent.length > 0 && (
        <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
          최근 공시: {d.congressRecent.slice(0, 6).map((r) =>
            `${r.memberName} (${r.filingDate ?? "—"})`).join(" · ")}
        </p>
      )}

      <SectionTitle>한계</SectionTitle>
      <ul className="space-y-1 text-[12px] leading-relaxed text-[var(--dim)]">
        {d.limitsKo.map((l) => <li key={l}>· {l}</li>)}
      </ul>
    </div>
  );
}

export function TickerFreeDataPanel({ symbol }: { symbol: string }) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState("");
  const data = useQuery({
    queryKey: ["tickerFreeData", symbol],
    queryFn: () => api.getTickerFreeData({ symbol }),
    staleTime: 5 * 60_000,
  });
  const collect = useMutation({
    mutationFn: async () =>
      api.collectFreeData({ force: true, only: ["insider"], symbols: [symbol], idempotencyKey: crypto.randomUUID() }),
    onSuccess: (r) => {
      void queryClient.invalidateQueries({ queryKey: ["tickerFreeData", symbol] });
      setNotice(r.steps.map((s) => s.detailKo).join(" "));
    },
    onError: (e) => setNotice(`수집 실패: ${e instanceof Error ? e.message : String(e)}`),
  });
  const d = data.data;
  const latestSi = d?.shortInterest[0] ?? null;
  const latestSv = d?.shortVolume[0] ?? null;
  return (
    <section aria-label={`${symbol} 공매도·내부자·기관 보유`} className="mt-8">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-t-2 border-[var(--text)] pt-2">
        <h4 className="headline text-[17px] font-black">
          공매도 · 내부자 · 기관 보유
        </h4>
        <button type="button" className={btnCls} disabled={collect.isPending}
          onClick={() => collect.mutate()}>
          {collect.isPending ? "수집 중…" : "이 종목 내부자 거래 수집"}
        </button>
      </div>
      {notice && <p className="mt-2 text-[13px] font-semibold" role="status">{notice}</p>}
      {data.isPending ? (
        <p className="py-3 text-sm text-[var(--dim)]">불러오는 중입니다…</p>
      ) : !d ? (
        <p className="py-3 text-sm text-[var(--dim)]">데이터를 불러오지 못했습니다.</p>
      ) : (
        <>
          <div className="mt-3 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-[12px] font-bold text-[var(--dim)]">
                공매도 잔고 {latestSi ? `(${latestSi.settlementDate})` : ""}
              </p>
              <p className="tnum mt-0.5 text-[15px] font-black">
                {latestSi ? `${fmtNumber(latestSi.currentShort, 0)}주` : "미수집"}
              </p>
              {latestSi && (
                <p className="text-[12px] text-[var(--dim)]">
                  days to cover {num(latestSi.daysToCover)} · 변화{" "}
                  <SignedNum value={latestSi.changePct} suffix="%" />
                </p>
              )}
            </div>
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-[12px] font-bold text-[var(--dim)]">
                일별 공매도 비율 {latestSv ? `(${latestSv.date})` : ""}
              </p>
              <p className="tnum mt-0.5 text-[15px] font-black">
                {latestSv ? num(latestSv.shortRatioPct, 1, "%") : "미수집"}
              </p>
              {d.shortVolume.length > 1 && (
                <p className="text-[12px] text-[var(--dim)]">
                  최근 {d.shortVolume.length}일 평균{" "}
                  {num(
                    d.shortVolume.reduce((s, r) => s + (r.shortRatioPct ?? 0), 0)
                      / Math.max(1, d.shortVolume.filter((r) => r.shortRatioPct !== null).length),
                    1, "%",
                  )}
                </p>
              )}
            </div>
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-[12px] font-bold text-[var(--dim)]">내부자 순매수 90일 (P−S)</p>
              <p className="tnum mt-0.5 text-[15px] font-black">
                {usdCompact(d.insiderNet90d.buyValueUsd - d.insiderNet90d.sellValueUsd)}
              </p>
              <p className="text-[12px] text-[var(--dim)]">
                매수 {d.insiderNet90d.buyCount}건 {usdCompact(d.insiderNet90d.buyValueUsd)} ·
                매도 {d.insiderNet90d.sellCount}건 {usdCompact(d.insiderNet90d.sellValueUsd)}
              </p>
            </div>
            <div className="bg-[var(--surface)] px-3 py-2.5">
              <p className="text-[12px] font-bold text-[var(--dim)]">13F 추적 매니저 보유</p>
              <p className="tnum mt-0.5 text-[15px] font-black">
                {d.holders13f.length > 0
                  ? `${d.holders13f.length}곳 · ${usdCompact(d.holders13f.reduce((s, h) => s + (h.valueUsd ?? 0), 0))}`
                  : "연결된 보유 없음"}
              </p>
              <p className="text-[12px] text-[var(--dim)]">최신 분기 공시 · 확정 연결 우선, 이름 매칭은 후보로 표시</p>
            </div>
          </div>

          {d.insider.length > 0 && (
            <ul className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
              {d.insider.slice(0, 12).map((r, i) => (
                <li key={`${r.transactionDate}-${r.ownerName}-${i}`}
                  className="flex flex-wrap items-baseline gap-x-3 py-2 text-[13px]">
                  <span className={`font-black ${r.code === "P" ? "text-[var(--up)]" : r.code === "S" ? "text-[var(--down)]" : ""}`}>
                    {CODE_LABEL[r.code] ?? r.code}
                  </span>
                  <span>{r.ownerName}{r.ownerTitle ? ` (${r.ownerTitle})` : r.relationship ? ` (${r.relationship})` : ""}</span>
                  <span className="tnum">
                    {r.shares !== null ? `${fmtNumber(r.shares, 0)}주` : ""}
                    {r.price !== null ? ` @ $${fmtNumber(r.price, 2)}` : ""}
                    {" · "}{usdCompact(r.valueUsd)}
                  </span>
                  <span className="text-[var(--dim)]">{r.transactionDate}</span>
                  <a href={r.sourceUrl} target="_blank" rel="noreferrer"
                    className="font-bold underline decoration-[var(--bronze)] underline-offset-4">
                    Form 4 원문
                  </a>
                </li>
              ))}
            </ul>
          )}
          {d.holders13f.length > 0 && (
            <p className="mt-2 text-[13px] leading-relaxed">
              <b>13F 보유:</b>{" "}
              {d.holders13f.slice(0, 8).map((h) =>
                `${h.managerName} ${usdCompact(h.valueUsd)} (${h.reportPeriod}, ${h.linkType === "confirmed" ? "확정 연결" : "이름 매칭"})`,
              ).join(" · ")}
            </p>
          )}
          <ul className="mt-2 space-y-1 text-[12px] leading-relaxed text-[var(--dim)]">
            {d.notesKo.map((n) => <li key={n}>· {n}</li>)}
          </ul>
        </>
      )}
    </section>
  );
}
