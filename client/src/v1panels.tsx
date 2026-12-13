// V1.0 panels: Congress.gov bills, official calendar, ALFRED vintages,
// sector returns, auto-refresh plan, live acceptance checks.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { Chip, EmptyState, SectionTitle } from "./components";
import { fmtNumber, fmtSigned, type Quote } from "./lib";

const FIELDS = actionFields<typeof Actions>();

type Bill = ApiResponse<typeof api, "getBills">["items"][number];
type CalendarItem = ApiResponse<typeof api, "getCalendar">["items"][number];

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

const SOURCE_LABELS: Record<string, string> = {
  bls: "BLS",
  bea: "BEA",
  fed: "연준",
  census: "센서스국",
  eia: "EIA",
  treasury: "재무부",
  congress: "의회",
  earnings: "실적 (IR)",
  finnhub: "실적 (Finnhub)",
  fedreg: "Federal Register",
};
const KIND_LABELS: Record<string, string> = {
  indicator: "경제지표 발표",
  fomc: "FOMC",
  fomc_minutes: "FOMC 의사록",
  auction: "국채 입찰",
  hearing: "의회 청문회",
  earnings: "기업 실적",
  deadline: "의견 제출 마감",
};

function fmtKstFromUtc(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function CalendarRow({ item }: { item: CalendarItem }) {
  const kst = fmtKstFromUtc(item.startsAtUtc);
  const isVendor = item.source === "finnhub" || (item.kind === "earnings" && !item.confirmed);
  const sourceBadge = isVendor
    ? "벤더 예정 일정"
    : item.kind === "earnings"
      ? "기업 IR 확정 일정"
      : "공식 일정";
  return (
    <li className="px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="tnum font-mono text-xs font-bold">
          {item.eventTimeEt ? `${item.eventTimeEt} ET` : "시간 미제공"}
          {kst ? <span className="font-sans font-semibold text-[var(--dim)]"> · 한국 {kst}</span> : null}
        </span>
        <span
          className="border px-1.5 py-0.5 text-[11px] font-bold"
          style={{
            borderColor: isVendor ? "var(--warn)" : "var(--ok)",
            color: isVendor ? "var(--warn)" : "var(--ok)",
          }}
        >
          {sourceBadge}
        </span>
        <span className="text-[11px] font-semibold text-[var(--dim)]">
          {SOURCE_LABELS[item.source] ?? item.source} · {KIND_LABELS[item.kind] ?? item.kind}
        </span>
        {!item.confirmed && (
          <span className="border border-[var(--warn)] px-1.5 py-0.5 text-[11px] font-black text-[var(--warn)]">
            미확정
          </span>
        )}
      </div>
      {item.sourceUrl.includes("finnhub.io/pricing") ? (
        <p className="mt-1 text-sm font-bold leading-snug">{item.titleKo}</p>
      ) : (
        <a
          href={item.sourceUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-1 block text-sm font-bold leading-snug text-[var(--accent)] underline-offset-2 hover:underline"
        >
          {item.titleKo}
        </a>
      )}
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        {item.referencePeriod ? `측정 기간·대상: ${item.referencePeriod} · ` : ""}
        {item.actualLabel ?? "실제치 미발표"}
        {item.previousLabel ? ` · ${item.previousLabel}` : ""}
        {" · "}
        {item.consensusValue !== null
          ? `예상치 ${fmtNumber(item.consensusValue, 3)}${item.consensusNote ? ` (${item.consensusNote})` : ""}`
          : item.kind === "earnings"
            ? "EPS 예상 미제공"
            : "예상치: 검증된 제공처 없음 (미제공)"}
      </p>
      {item.changeNote && (
        <p className="mt-1 text-xs font-semibold text-[var(--warn)]">
          일정 변경: {item.previousDate ? `이전 ${item.previousDate} → 현재 ${item.eventDate}. ` : ""}{item.changeNote}
        </p>
      )}
    </li>
  );
}

export function CalendarPanel({
  setNotice,
  watchlist = [],
}: {
  setNotice: (message: string) => void;
  watchlist?: string[];
}) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState("all");
  const [scope, setScope] = useState<"major" | "watch" | "all">("major");
  const [horizon, setHorizon] = useState<7 | 30 | 60>(30);
  const calendar = useQuery({
    queryKey: ["calendar"],
    queryFn: () => api.getCalendar({ pastDays: 14, futureDays: 90 }),
  });
  const refresh = useMutation({
    mutationFn: () => api.refreshProvider({ provider: "calendar", force: true }),
    onSuccess: (result) =>
      setNotice(
        result.result.ok
          ? (result.result.message ?? "캘린더 수집을 완료했습니다.")
          : `캘린더 수집 실패: ${result.result.error ?? ""} 기존 일정은 유지됩니다.`,
      ),
    onSettled: () => queryClient.invalidateQueries(),
  });
  const tracked = [...new Set(["AAPL", "NVDA", "MSFT", ...watchlist])];
  const isTrackedEarnings = (item: CalendarItem) =>
    item.kind === "earnings" && tracked.some((symbol) => item.titleKo.startsWith(`${symbol} `));
  const isMajor = (item: CalendarItem) =>
    item.kind === "fomc" ||
    item.kind === "fomc_minutes" ||
    item.kind === "indicator" ||
    isTrackedEarnings(item);
  const todayEt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const horizonDate = (() => {
    const date = new Date(`${todayEt}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + horizon);
    return date.toISOString().slice(0, 10);
  })();
  const scoped = (calendar.data?.items ?? []).filter((item) => {
    if (kind !== "all" && item.kind !== kind) return false;
    if (scope === "major") return isMajor(item);
    if (scope === "watch") return isTrackedEarnings(item);
    return true;
  });
  const upcoming = scoped.filter((item) => item.eventDate >= todayEt && item.eventDate <= horizonDate);
  const past = scoped.filter((item) => item.eventDate < todayEt).reverse();
  const grouped = [...upcoming.reduce((map, item) => {
    const list = map.get(item.eventDate) ?? [];
    list.push(item);
    map.set(item.eventDate, list);
    return map;
  }, new Map<string, CalendarItem[]>())];
  const kinds: [string, string][] = [
    ["all", "전체 종류"],
    ["indicator", "경제지표"],
    ["fomc", "FOMC"],
    ["auction", "국채 입찰"],
    ["hearing", "청문회"],
    ["earnings", "실적"],
    ["deadline", "마감"],
  ];
  const dateHeading = (date: string) => {
    const label = new Intl.DateTimeFormat("ko-KR", {
      timeZone: "UTC",
      month: "long",
      day: "numeric",
      weekday: "long",
    }).format(new Date(`${date}T12:00:00Z`));
    return date === todayEt ? `오늘 · ${label}` : label;
  };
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
            {refresh.isPending ? "수집 중…" : "일정 새로고침"}
          </button>
        }
      >
        경제·정치 캘린더
      </SectionTitle>
      <details className="border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
        <summary className="text-xs font-bold text-[var(--dim)]">일정 출처와 시간 기준</summary>
        <p className="pb-1.5 text-xs leading-relaxed text-[var(--dim)]">
          BLS·BEA·연준·센서스국·EIA·재무부·의회 공식 일정과 기업 IR 확정 실적은 공식 일정으로, Finnhub 실적
          캘린더는 벤더 예정 일정으로 구분합니다. 미확정 일정은 확정으로 바꾸지 않습니다. 시간은 미국 동부시간
          (ET, 서머타임 반영)과 한국 시간을 함께 표시하고, 일정이 바뀌면 이전 날짜를 남깁니다.
        </p>
      </details>
      <div className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-label="일정 범위 필터">
        <span className="text-xs font-bold text-[var(--dim)]">범위</span>
        <Chip label="주요 일정" active={scope === "major"} onClick={() => setScope("major")} />
        <Chip label="관심 기업" active={scope === "watch"} onClick={() => setScope("watch")} />
        <Chip label="전체 일정" active={scope === "all"} onClick={() => setScope("all")} />
        <span className="mx-1 hidden h-4 w-px bg-[var(--border)] sm:inline-block" aria-hidden />
        <span className="text-xs font-bold text-[var(--dim)]">기간</span>
        <Chip label="앞으로 7일" active={horizon === 7} onClick={() => setHorizon(7)} />
        <Chip label="앞으로 30일" active={horizon === 30} onClick={() => setHorizon(30)} />
        <Chip label="앞으로 60일" active={horizon === 60} onClick={() => setHorizon(60)} />
      </div>
      <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="일정 종류 필터">
        {kinds.map(([value, label]) => (
          <Chip key={value} label={label} active={kind === value} onClick={() => setKind(value)} />
        ))}
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        기본값은 앞으로 30일 주요 일정입니다. 주요 일정은 경제지표·FOMC·추적 기업 실적이며, 관심 기업은 {tracked.join(", ")} 실적만 표시합니다.
      </p>
      {calendar.isPending ? (
        <p className="py-6 text-sm text-[var(--dim)]">일정을 불러오는 중입니다…</p>
      ) : upcoming.length === 0 && past.length === 0 ? (
        <div className="mt-3">
          <EmptyState>
            선택한 범위와 기간에 저장된 일정이 없습니다. 기간을 넓히거나 전체 일정으로 바꾸거나, 일정 새로고침을 실행하세요.
          </EmptyState>
        </div>
      ) : (
        <>
          <h3 className="mt-4 text-sm font-black">
            다가오는 일정 {upcoming.length}건 · {todayEt} ~ {horizonDate} (미국 동부 날짜)
          </h3>
          {grouped.length === 0 ? (
            <div className="mt-2"><EmptyState>선택한 기간 안에 다가오는 일정이 없습니다.</EmptyState></div>
          ) : (
            grouped.map(([date, items]) => (
              <section key={date} aria-label={`${date} 일정`} className="mt-4">
                <h4 className="flex flex-wrap items-baseline justify-between gap-2 border-t-2 border-[var(--text)] pt-2 text-sm font-black">
                  <span>{dateHeading(date)}</span>
                  <span className="nowrap font-mono text-[11px] font-semibold text-[var(--dim)]">{date} ET · {items.length}건</span>
                </h4>
                <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
                  {items.map((item) => (
                    <CalendarRow key={item.id} item={item} />
                  ))}
                </ul>
              </section>
            ))
          )}
          {past.length > 0 && (
            <details className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
              <summary className="text-sm font-bold">최근 지난 일정 {Math.min(past.length, 20)}건 보기</summary>
              <ul className="mt-2 divide-y divide-[var(--border)] opacity-85">
                {past.slice(0, 20).map((item) => (
                  <CalendarRow key={item.id} item={item} />
                ))}
              </ul>
            </details>
          )}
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
    mutationFn: () => api.refreshVintages({}),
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

export function AcceptancePanel() {
  const acceptance = useQuery({
    queryKey: ["acceptance"],
    queryFn: () => api.getAcceptance({}),
  });
  return (
    <>
      <SectionTitle right={<span className="text-xs text-[var(--dim)]">저장 데이터에서 실시간 계산</span>}>
        최종 인수 시험 (라이브 점검)
      </SectionTitle>
      {acceptance.isPending ? (
        <p className="py-4 text-sm text-[var(--dim)]">점검 중입니다…</p>
      ) : !acceptance.data ? (
        <p className="py-4 text-sm text-[var(--bad)]">점검 결과를 불러오지 못했습니다.</p>
      ) : (
        <ul className="divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
          {acceptance.data.checks.map((check) => (
            <li key={check.label} className="px-4 py-3">
              <p className="text-sm font-bold">
                <span style={{ color: check.ok ? "var(--ok)" : "var(--warn)" }}>
                  {check.ok ? "● 통과" : "● 미충족"}
                </span>{" "}
                {check.label}
              </p>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">{check.evidence}</p>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        수동 갱신, API 장애 후 복구(모의 HTTP 500 시험 버튼), 재접속 후 상태 유지는 위 제공처 카드와 호출
        기록에서 직접 확인할 수 있습니다.
      </p>
    </>
  );
}
