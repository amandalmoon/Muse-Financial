// V1.0 panels: Congress.gov bills, ALFRED vintages, sector returns,
// auto-refresh plan. (Calendar and acceptance panels were retired in
// the 2026-12-17 optimization: the calendar lives in design.tsx and
// live checks in getOperations.)
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { Chip, EmptyState, SectionTitle } from "./components";
import { MarketImpact, has, sPct } from "./impact";
import { fmtNumber, fmtSigned, type Quote } from "./lib";

const FIELDS = actionFields<typeof Actions>();

type Bill = ApiResponse<typeof api, "getBills">["items"][number];

const STAGE_FILTERS: [string, string][] = [
  ["all", "전체 단계"],
  ["introduced", "발의"],
  ["committee", "위원회 심의"],
  ["passed_house", "하원 통과"],
  ["passed_senate", "상원 통과"],
  ["passed_both", "양원 통과"],
  ["presented", "대통령 송부"],
  ["signed", "서명"],
  ["law", "법률 발효"],
  ["vetoed", "거부권"],
];

const STAGE_TONE: Record<string, string> = {
  law: "var(--ok)",
  signed: "var(--ok)",
  vetoed: "var(--bad)",
  passed_both: "var(--accent)",
  presented: "var(--accent)",
};

function BillRow({ bill, onOpenNews }: { bill: Bill; onOpenNews: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="bg-[var(--surface-alt)] px-1.5 py-0.5 font-mono text-xs font-black">
          {bill.label}
        </span>
        <span
          className="border px-2 py-0.5 text-[11px] font-black"
          style={{ color: STAGE_TONE[bill.stage] ?? "var(--dim)", borderColor: "var(--border)" }}
        >
          {bill.stageLabel}
        </span>
        {bill.policyArea && <span className="text-[11px] font-semibold text-[var(--dim)]">{bill.policyArea}</span>}
        <span className="ml-auto font-mono text-[11px] text-[var(--dim)]">
          {bill.latestActionDate ?? ""}
        </span>
      </div>
      <a
        href={bill.url}
        target="_blank"
        rel="noreferrer"
        className="mt-1 block text-sm font-bold leading-snug text-[var(--accent)] underline-offset-2 hover:underline"
      >
        {bill.title}
      </a>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        발의 {bill.introducedDate ?? "미확인"}
        {bill.sponsorName
          ? ` · 발의자 ${bill.sponsorName}${bill.sponsorParty ? ` (${bill.sponsorParty}${bill.sponsorState ? `-${bill.sponsorState}` : ""})` : ""}`
          : ""}
        {bill.cosponsorsCount !== null ? ` · 공동발의 ${bill.cosponsorsCount}명` : ""}
        {bill.committees.length > 0
          ? ` · 소관 ${bill.committees.map((c) => c.name).filter(Boolean).join(", ")}`
          : ""}
      </p>
      {bill.latestActionText && (
        <p className="mt-1 text-xs leading-relaxed">
          <span className="font-bold">최신 활동</span> {bill.latestActionText}
        </p>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="mt-1.5 border border-[var(--border)] px-3 py-1 text-xs font-bold"
      >
        {open ? "입법 이력·관련 사건 접기" : "입법 이력·관련 사건 보기"}
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          {bill.actions.length > 0 && (
            <ol className="space-y-1 border-l-2 border-[var(--border)] pl-3">
              {bill.actions.map((action, i) => (
                <li key={`${action.actionDate}-${i}`} className="text-xs leading-relaxed">
                  <span className="font-mono font-semibold text-[var(--dim)]">{action.actionDate}</span>{" "}
                  {action.text}
                </li>
              ))}
            </ol>
          )}
          {bill.relatedPolicy.length > 0 && (
            <p className="text-xs leading-relaxed">
              <span className="font-bold">관련 Federal Register 문서</span>{" "}
              {bill.relatedPolicy.map((p, i) => (
                <span key={p.url}>
                  {i > 0 ? " · " : ""}
                  <a href={p.url} target="_blank" rel="noreferrer" className="font-semibold text-[var(--accent)] underline underline-offset-2">
                    {p.title.slice(0, 70)}
                  </a>
                </span>
              ))}
            </p>
          )}
          {bill.relatedNews.length > 0 && (
            <p className="text-xs leading-relaxed">
              <span className="font-bold">관련 정치 뉴스</span>{" "}
              {bill.relatedNews.map((n, i) => (
                <span key={n.id}>
                  {i > 0 ? " · " : ""}
                  <button
                    type="button"
                    onClick={() => onOpenNews(n.id)}
                    className="font-semibold text-[var(--accent)] underline underline-offset-2"
                  >
                    {n.titleKo}
                  </button>
                </span>
              ))}
            </p>
          )}
          {bill.relatedPolicy.length === 0 && bill.relatedNews.length === 0 && (
            <p className="text-xs text-[var(--dim)]">
              저장된 Federal Register 문서·정치 뉴스 중 이 법안과 연결된 사건이 아직 없습니다.
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export function BillsPanel({ onOpenNews }: { onOpenNews: (id: number) => void }) {
  const [stage, setStage] = useState("all");
  const [query, setQuery] = useState("");
  const bills = useQuery({
    queryKey: ["bills", stage, query],
    queryFn: () => api.getBills({ stage, query }),
  });
  return (
    <>
      <SectionTitle
        right={<span className="text-xs text-[var(--dim)]">Congress.gov 공식 API · 원문과 입법 이력 연결</span>}
      >
        의회 법안 (입법 단계 구분)
      </SectionTitle>
      <div className="flex flex-wrap gap-2">
        <input
          {...FIELDS.getBills.query}
          aria-label="법안 검색"
          placeholder="법안 번호·제목·발의자·정책 분야 검색"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-52 flex-1 border border-[var(--border)] bg-[var(--surface)] px-4 py-2 text-sm"
        />
      </div>
      <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="입법 단계 필터">
        {STAGE_FILTERS.map(([value, label]) => (
          <Chip key={value} label={label} active={stage === value} onClick={() => setStage(value)} />
        ))}
      </div>
      {bills.isPending ? (
        <p className="py-6 text-sm text-[var(--dim)]">법안을 불러오는 중입니다…</p>
      ) : !bills.data || bills.data.items.length === 0 ? (
        <div className="mt-3">
          <EmptyState>
            조건에 맞는 법안이 없습니다. 전체 새로고침을 실행하면 Congress.gov에서 최근 법안과 입법 단계를
            수집합니다. 발의·위원회 심의·본회의 통과·대통령 서명·법률 발효는 전체 입법 활동 이력으로 구분합니다.
          </EmptyState>
        </div>
      ) : (
        <>
          <p className="mt-3 text-xs text-[var(--dim)]">조건에 맞는 법안 총 {bills.data.total}건</p>
          {(() => {
            const items = bills.data.items;
            if (items.length === 0) return null;
            const late = items.filter((b) => ["passed_both", "presented", "signed", "law"].includes(b.stage)).length;
            const early = items.filter((b) => ["introduced", "committee"].includes(b.stage)).length;
            const vetoed = items.filter((b) => b.stage === "vetoed").length;
            return (
              <MarketImpact
                title="입법 단계 분포의 시장 영향"
                items={[
                  {
                    label: `표시 ${items.length}건 중 후기 단계(양원 통과 이후) ${late}건 · 초기 단계(발의·위원회) ${early}건`,
                    text: late > 0
                      ? "후기 단계 법안은 규제 비용·보조금·세제 같은 현금흐름 효과가 현실화될 확률이 높아, 시장은 관련 섹터의 이익 전망에 통과 확률을 곱해 반영하기 시작합니다. 서명·발효 시점과 시행 규칙이 확정될수록 반영 폭이 커집니다."
                      : "표시된 법안이 모두 초기 단계라, 현금흐름 효과보다 헤드라인에 따른 섹터 변동성이 먼저 나타나는 구간입니다. 시장은 통과 확률을 낮게 할인하므로 발의 자체의 가격 영향은 제한적인 경우가 많습니다.",
                  },
                  vetoed > 0
                    ? {
                        label: `거부권 ${vetoed}건`,
                        text: "거부권이 행사된 법안은 재의결로 뒤집히지 않는 한 정책 효과가 사라지므로, 통과 기대가 반영됐던 섹터에서는 되돌림이 나타날 수 있습니다.",
                      }
                    : null,
                ]}
                caution="위 분포는 현재 필터로 표시된 법안 기준입니다. 개별 법안의 시장 영향은 정책 분야와 적용 대상 기업의 매출·비용 구조에 따라 갈리므로, 단계만으로 방향을 단정하지 않습니다."
              />
            );
          })()}
          <ul className="mt-2 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
            {bills.data.items.map((bill) => (
              <BillRow key={bill.id} bill={bill} onOpenNews={onOpenNews} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}





const VINTAGE_OPTIONS: [string, string][] = [
  ["fred:GDPC1", "실질 GDP 수준"],
  ["fred:INDPRO", "산업생산"],
  ["fred:RSAFS", "소매판매"],
  ["fred:HOUST", "주택착공"],
  ["fred:M2SL", "M2 통화량"],
  ["fred:UMCSENT", "소비자심리"],
  ["fred:ICSA", "신규 실업수당 청구"],
  ["fred:WALCL", "연준 총자산"],
  ["fred:NFCI", "금융여건지수"],
  ["fred:STLFSI4", "금융스트레스지수"],
];

export function VintagePanel({ setNotice }: { setNotice: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [seriesId, setSeriesId] = useState("fred:GDPC1");
  const vintages = useQuery({
    queryKey: ["vintages", seriesId],
    queryFn: () => api.getVintages({ id: seriesId }),
  });
  const refresh = useMutation({
    mutationFn: () => api.refreshProvider({ provider: "fred-vintages", force: true }),
    onSuccess: (result) =>
      setNotice(result.result.message ?? result.result.error ?? "빈티지 수집을 시작했습니다."),
    onSettled: () => queryClient.invalidateQueries(),
  });
  return (
    <>
      <SectionTitle
        right={
          <button
            type="button"
            disabled={refresh.isPending}
            onClick={() => refresh.mutate()}
            className="border border-[var(--border)] bg-[var(--surface)] px-4 py-1.5 text-[13px] font-bold disabled:opacity-50"
          >
            {refresh.isPending ? "시작 중…" : "빈티지 수집"}
          </button>
        }
      >
        경제지표 수정치 이력 (ALFRED 빈티지)
      </SectionTitle>
      <p className="text-xs leading-relaxed text-[var(--dim)]">
        최초 발표값과 이후 수정값, 수정 시점을 구분합니다. 뉴스 기사 시점에 알려진 값은 기사 상세의 공식 데이터
        대조에서 이 이력으로 확인하며, 당시 값을 확보하지 못하면 현재 값을 당시 값처럼 표시하지 않습니다.
      </p>
      <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="빈티지 시리즈 선택">
        {VINTAGE_OPTIONS.map(([value, label]) => (
          <Chip key={value} label={label} active={seriesId === value} onClick={() => setSeriesId(value)} />
        ))}
      </div>
      {vintages.isPending ? (
        <p className="py-6 text-sm text-[var(--dim)]">빈티지 이력을 불러오는 중입니다…</p>
      ) : !vintages.data || vintages.data.periods.length === 0 ? (
        <div className="mt-3">
          <EmptyState>
            이 시리즈의 빈티지 이력이 아직 수집되지 않았습니다. 빈티지 수집을 실행하면 FRED ALFRED에서 최초
            발표값부터 최신 수정값까지 가져옵니다.
          </EmptyState>
        </div>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          <table className="w-full text-xs sm:text-sm">
            <thead>
              <tr className="border-b border-[var(--border)] text-left text-xs text-[var(--dim)]">
                <th className="px-2 py-2 font-bold sm:px-4">관측 기간</th>
                <th className="px-2 py-2 font-bold sm:px-4">최초 발표값</th>
                <th className="px-2 py-2 font-bold sm:px-4">최신 수정값</th>
                <th className="px-2 py-2 font-bold sm:px-4">수정 폭</th>
                <th className="px-2 py-2 font-bold sm:px-4">수정 횟수</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]">
              {vintages.data.periods.map((p) => (
                <tr key={p.periodDate}>
                  <td className="px-4 py-2 font-mono text-xs">{p.periodDate}</td>
                  <td className="px-2 py-2 sm:px-4">
                    <span className="font-mono font-semibold">{fmtNumber(p.firstValue, 3)}</span>
                    <span className="block text-[11px] text-[var(--dim)]">{p.firstReleaseDate} 발표</span>
                  </td>
                  <td className="px-4 py-2 font-mono font-semibold">{fmtNumber(p.latestValue, 3)}</td>
                  <td className="px-4 py-2 font-mono text-xs">
                    {fmtSigned(p.revisionAbs, 3)}
                    {p.revisionPct !== null ? ` (${fmtSigned(p.revisionPct, 2, "%")})` : ""}
                  </td>
                  <td className="px-4 py-2 font-mono text-xs">{p.revisionCount}회</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="px-4 py-2 text-[11px] text-[var(--dim)]">
            단위: {vintages.data.unit}. 같은 값의 재발표는 수정으로 세지 않습니다.
          </p>
          {(() => {
            const periods = vintages.data.periods;
            const latest = [...periods].sort((a, b) => a.periodDate.localeCompare(b.periodDate)).at(-1);
            if (!latest) return null;
            const revised = periods.filter((p) => p.revisionCount > 0);
            const up = revised.filter((p) => p.revisionAbs > 0).length;
            const down = revised.filter((p) => p.revisionAbs < 0).length;
            const avgAbsPct = (() => {
              const vals = periods.map((p) => p.revisionPct).filter(has).map((v) => Math.abs(v));
              return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
            })();
            return (
              <div className="px-3 pb-3">
                <MarketImpact
                  title={`${vintages.data.titleKo} 수정 결과의 시장 영향`}
                  items={[
                    {
                      label: `최근 관측 ${latest.periodDate} 수정 폭 ${fmtSigned(latest.revisionAbs, 3)}${latest.revisionPct !== null ? ` (${fmtSigned(latest.revisionPct, 2, "%")})` : ""}`,
                      text: latest.revisionAbs > 0
                        ? "최초 발표보다 실제 수준이 높게 수정됐습니다. 시장은 발표 시점에 낮은 값을 기준으로 금리·이익 전망을 세웠으므로, 상향 수정이 누적되면 경기 판단과 정책 경로 기대가 뒤늦게 조정될 수 있습니다."
                        : latest.revisionAbs < 0
                          ? "최초 발표보다 실제 수준이 낮게 수정됐습니다. 발표 시점의 시장 반응이 과대했을 가능성이 있어, 하향 수정이 누적되면 성장·정책 기대가 뒤늦게 낮아질 수 있습니다."
                          : "최근 관측은 수정이 없어 최초 발표값이 그대로 유지되고 있습니다. 이 지표는 발표 시점 정보의 신뢰도가 상대적으로 높다는 뜻입니다.",
                    },
                    revised.length > 0
                      ? {
                          label: `표시 ${periods.length}개 기간 중 수정 ${revised.length}개 (상향 ${up} · 하향 ${down})`,
                          text: `${has(avgAbsPct) ? `평균 수정 폭은 최초값의 ${fmtNumber(avgAbsPct, 2)}%입니다. ` : ""}수정이 한쪽으로 치우치면 최초 발표에 체계적 편향이 있다는 뜻이라, 시장은 발표값을 그 방향으로 할인해 읽기 시작합니다. 수정 폭이 큰 지표일수록 발표 당일 반응보다 수정 이후의 추세가 더 중요합니다.`,
                        }
                      : null,
                  ]}
                />
              </div>
            );
          })()}
        </div>
      )}
    </>
  );
}

function pctChange(history: { date: string; close: number }[], daysAgo: number): number | null {
  if (history.length === 0) return null;
  const latest = history[history.length - 1];
  if (!latest) return null;
  const target = new Date(`${latest.date}T00:00:00Z`).getTime() - daysAgo * 24 * 3600 * 1000;
  let base: { date: string; close: number } | null = null;
  for (const point of history) {
    if (new Date(`${point.date}T00:00:00Z`).getTime() <= target) base = point;
    else break;
  }
  if (!base || base.close === 0) return null;
  return ((latest.close - base.close) / base.close) * 100;
}

export function SectorReturnsTable({ sectors }: { sectors: Quote[] }) {
  const rows = sectors
    .map((q) => ({
      symbol: q.symbol,
      label: q.labelKo,
      d1: q.changePercent,
      w1: pctChange(q.history, 7),
      m1: pctChange(q.history, 30),
      ytd: (() => {
        if (q.history.length === 0) return null;
        const latest = q.history[q.history.length - 1];
        if (!latest) return null;
        const yearStart = q.history.find((p) => p.date.startsWith(latest.date.slice(0, 4)));
        if (!yearStart || yearStart.close === 0) return null;
        return ((latest.close - yearStart.close) / yearStart.close) * 100;
      })(),
    }))
    .sort((a, b) => (b.m1 ?? -999) - (a.m1 ?? -999));
  if (rows.length === 0) return null;
  const cell = (value: number | null) => (
    <span
      className="font-mono font-semibold"
      style={{ color: value === null ? "var(--dim)" : value >= 0 ? "var(--up)" : "var(--down)" }}
    >
      {value === null ? "—" : fmtSigned(value, 2, "%")}
    </span>
  );
  return (
    <div className="mt-3 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
      <table className="w-full text-xs sm:text-sm">
        <thead>
          <tr className="border-b border-[var(--border)] text-left text-xs text-[var(--dim)]">
            <th className="px-2 py-2 font-bold sm:px-4">업종 ETF (1개월 수익률순)</th>
            <th className="px-2 py-2 font-bold sm:px-4">1일</th>
            <th className="px-2 py-2 font-bold sm:px-4">1주</th>
            <th className="px-2 py-2 font-bold sm:px-4">1개월</th>
            <th className="px-2 py-2 font-bold sm:px-4">연초 이후</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border)]">
          {rows.map((row) => (
            <tr key={row.symbol}>
              <td className="px-4 py-2 font-semibold">{row.label}</td>
              <td className="px-2 py-2 sm:px-4">{cell(row.d1)}</td>
              <td className="px-2 py-2 sm:px-4">{cell(row.w1)}</td>
              <td className="px-2 py-2 sm:px-4">{cell(row.m1)}</td>
              <td className="px-2 py-2 sm:px-4">{cell(row.ytd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="px-4 py-2 text-[11px] text-[var(--dim)]">
        저장된 일봉 종가로 계산한 가격 수익률입니다 (배당 제외). 지수 자체가 아닌 섹터 ETF 수익률입니다.
      </p>
      {(() => {
        const withM1 = rows.filter((r) => has(r.m1));
        if (withM1.length < 2) return null;
        const best = withM1[0];
        const worst = withM1[withM1.length - 1];
        if (!best || !worst) return null;
        const advancers = withM1.filter((r) => (r.m1 ?? 0) > 0).length;
        return (
          <div className="px-3 pb-3">
            <MarketImpact
              title="섹터 수익률 결과의 시장 영향"
              items={[
                {
                  label: `1개월 최강 ${best.label} ${sPct(best.m1, 2)} · 최약 ${worst.label} ${sPct(worst.m1, 2)}`,
                  text: `섹터 간 격차가 ${fmtNumber((best.m1 ?? 0) - (worst.m1 ?? 0), 1)}%p입니다. 격차가 벌어지는 국면에서는 금리·원자재·정책 뉴스가 업종별 이익 전망을 다르게 건드리고 있어, 지수 방향보다 섹터 배분이 성과를 좌우합니다. 격차가 좁아지면 시장 전체 요인이 다시 지배합니다.`,
                },
                {
                  label: `1개월 상승 섹터 ${advancers}/${withM1.length}`,
                  text: advancers >= withM1.length * 0.8
                    ? "대부분 섹터가 함께 오른 넓은 상승으로 지수 상승의 질이 좋은 구조입니다. 과열이 쌓이면 차익 매물이 넓게 나올 수 있습니다."
                    : advancers <= withM1.length * 0.2
                      ? "대부분 섹터가 함께 내린 넓은 하락으로, 섹터 선별보다 시장 전체 요인이 지배하는 국면입니다. 분산 효과가 약해지는 구간입니다."
                      : "섹터 방향이 갈리는 로테이션 국면입니다. 자금이 어느 섹터에서 어느 섹터로 이동하는지가 다음 국면의 단서가 됩니다.",
                },
              ]}
            />
          </div>
        );
      })()}
    </div>
  );
}

export function AutoRefreshPlanPanel() {
  const rows: [string, string, string, string][] = [
    ["뉴스 수집·검증 (LLM)", "장중 1시간 · 장외 3시간 · 휴장일 4시간, 발표·마감 별도", "에이전트 작업 1회 (탐색·검증·편집·감사)", "스킬 5종 지침 사용, 중복 제거로 기존 기사·북마크·읽음 상태 보존"],
    ["시세·실적 (Finnhub 커넥터 Python 헬퍼)", "정규장 중 5분 + 마감 최종 1회", "종목당 1회 + 실적 약 5회, 분당 60회 한도 내", "ETF 대리지표와 지수 구분 라벨 유지, 실패 종목은 기존 값 유지"],
    ["일봉 이력 (Muse finance)", "마감 최종 수집과 함께 하루 1회", "종목당 1회, 약 25회", "차트·기간 수익률용 이력만 보완, Finnhub 현재가를 덮어쓰지 않음"],
    ["BLS·Treasury·Federal Register·연준 RSS (Python/서버)", "연준 RSS 30분, 나머지 하루 1회", "제공처당 1~3회", "단순 API·RSS 수집은 LLM 없이 서버 코드로 실행"],
    ["FRED·BEA·Congress.gov (커넥터 Python 헬퍼)", "FRED 하루 최대 2회, BEA 발표일, Congress 2시간", "FRED 30회, BEA 4회, Congress 약 130회", "Secure Vault 키는 헬퍼 경유로만 사용, Space에 저장 안 함"],
    ["캘린더 (서버 + 일정 에이전트)", "하루 1회", "공식 페이지 4곳 + FRED 발표일정 10회 + 에이전트 1회", "일정 변경은 이전 날짜와 함께 기록"],
    ["ALFRED 빈티지", "캘린더 수집과 함께 주기적", "시리즈 10회", "수정 이력 누적, 기존 행은 upsert로 보존"],
    ["SEC 공시", "평일 30분 (연락 이메일 입력 전 비활성화)", "기업당 1회, 3회", "Accession Number 중복 제거"],
  ];
  return (
    <>
      <SectionTitle right={<span className="text-xs font-bold text-[var(--ok)]">정기 작업 등록됨</span>}>
        자동 갱신 실행 계획
      </SectionTitle>
      <div className="overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
        <table className="w-full text-xs sm:text-sm">
          <thead>
            <tr className="border-b border-[var(--border)] text-left text-xs text-[var(--dim)]">
              <th className="px-2 py-2 font-bold sm:px-4">작업</th>
              <th className="px-2 py-2 font-bold sm:px-4">제안 주기</th>
              <th className="px-2 py-2 font-bold sm:px-4">예상 호출량</th>
              <th className="px-2 py-2 font-bold sm:px-4">비고</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border)]">
            {rows.map(([job, cadence, calls, note]) => (
              <tr key={job}>
                <td className="px-4 py-2 font-semibold">{job}</td>
                <td className="px-4 py-2 text-[var(--dim)]">{cadence}</td>
                <td className="px-4 py-2 text-[var(--dim)]">{calls}</td>
                <td className="px-4 py-2 text-[var(--dim)]">{note}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        구조 원칙: 단순 API 호출·RSS·데이터 비교·중복 제거는 Python 헬퍼와 서버 코드가 맡고, LLM은 뉴스
        탐색·의미 분석·검증·편집과 BLS·실적 일정 확인에만 씁니다. 모든 수집은 upsert 방식이라 자동 갱신이 기존
        기사, 북마크, 읽음 상태, 수정치 이력을 지우지 않습니다. 인증정보는 Secure Vault 커넥터 경유로만 접근
        가능하고 정기 작업에서도 같은 경로를 씁니다. 실제 등록 일정, 최근·다음 실행, 성공률과 작업별 일시 중지는
        위 운영 모니터링에서 실행 기록 기준으로 확인할 수 있습니다.
      </p>
    </>
  );
}

