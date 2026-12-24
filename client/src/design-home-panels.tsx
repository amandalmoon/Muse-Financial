// Home-screen panels split from design.tsx (giant-file budget):
// news rows, the index-ETF strip and report-head buttons. Same
// Editorial Intelligence rendering; data comes from the dashboard
// payload and the lightweight report-heads read.

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import {
  CATEGORY_LABELS, fmtDateOnly, fmtKst, fmtNumber, fmtSigned,
  relativeTime, type Dashboard, type NewsItem,
} from "./lib";
import {
  DeltaText, EmptyState, ImportanceDots, Sparkline, StaleBadge,
  VerificationBadge,
} from "./components";
import { PanelMeta } from "./design-shared";
import type { ResearchReportId } from "./research";

export function BookmarkButton({ item, onToggle }: { item: NewsItem; onToggle: (item: NewsItem) => void }) {
  return (
    <button
      type="button"
      onClick={() => onToggle(item)}
      aria-pressed={item.bookmarked}
      aria-label={item.bookmarked ? `저장 해제: ${item.titleKo}` : `기사 저장: ${item.titleKo}`}
      className={
        item.bookmarked
          ? "shrink-0 border border-[var(--accent)] bg-[var(--accent)] px-2.5 py-1 text-[12px] font-bold text-[var(--on-accent)]"
          : "shrink-0 border border-[var(--border-strong)] px-2.5 py-1 text-[12px] font-bold text-[var(--dim)] hover:text-[var(--text)]"
      }
    >
      {item.bookmarked ? "저장됨" : "저장"}
    </button>
  );
}

export function NewsRow({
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
          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--dim)]">
            출처{" "}
            {item.sourceNames.length > 0
              ? item.sourceNames.slice(0, 3).join(" · ")
                + (item.sourceNames.length > 3 ? ` 외 ${item.sourceNames.length - 3}곳` : "")
              : `${item.sourceCount}곳`}
            {" · 최근 갱신 "}
            {fmtKst(item.updatedAt)} 한국 시간
            {item.tickerTags.length > 0 && (
              <>
                {" · 관련 종목 "}
                {item.tickerTags.map((t) => (
                  <span key={t} className="mr-1 border border-[var(--border-strong)] px-1 font-mono font-bold text-[var(--text)]">
                    {t}
                  </span>
                ))}
              </>
            )}
            <span className="block">
              중요도 {item.importance}/5는 사회적·경제적 중요성 판정입니다
              (정치 성향·조회수·자극적 제목은 기준에서 제외, 기사별 판정 근거는 저장되지 않음).
            </span>
          </p>
        </div>
        <BookmarkButton item={item} onToggle={onToggleBookmark} />
      </div>
    </article>
  );
}

export function EtfStrip({ data, onPick }: { data: Dashboard; onPick?: (symbol: string) => void }) {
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
              <span className="tnum block font-mono text-[11px] text-[var(--dim)]">
                전일 종가 {q.prevClose !== null ? fmtNumber(q.prevClose, 2) : "—"}
                {" · 당일 고저 "}
                {q.dayLow !== null && q.dayHigh !== null
                  ? `${fmtNumber(q.dayLow, 2)}–${fmtNumber(q.dayHigh, 2)}`
                  : "—"}
              </span>
              {q.spark30.length >= 2 && (
                <span className="mt-1 block" aria-hidden>
                  <Sparkline
                    points={q.spark30}
                    up={q.changePercent !== null ? q.changePercent >= 0 : null}
                    tone="market"
                    label={`${q.symbol} 최근 저장 종가 추이`}
                  />
                </span>
              )}
              <span className="block text-[11px] leading-relaxed text-[var(--dim)]">
                <span className="nowrap">추종 ETF 가격</span>{" "}
                <span className="nowrap">(지수 수준 아님)</span>
                {q.source ? ` · 제공처 ${q.source}` : ""}
                {q.asOf ? ` · ${fmtKst(q.asOf)} KST` : ""}
              </span>
              {q.asOf && (
                <span className="mt-0.5 block">
                  <StaleBadge asOf={q.asOf} budgetMinutes={24 * 60} labelKo="시세" />
                </span>
              )}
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


// Home report buttons carry each stored report's as-of date and
// first summary line (lightweight heads read; never generates).
export function ReportHeads({ onOpen }: { onOpen: (id: ResearchReportId) => void }) {
  const heads = useQuery({
    queryKey: ["research-report-heads"],
    queryFn: () => api.getResearchReportHeads({}),
    staleTime: 5 * 60_000,
  });
  const labels: [ResearchReportId, string][] = [
    ["daily", "A · 일간 시장 인텔리전스"],
    ["macro", "B · 거시경제 역사 검토"],
    ["risk", "C · 금융 리스크 평가"],
  ];
  return (
    <div className="mt-2 grid gap-1.5">
      {labels.map(([id, label]) => {
        const head = heads.data?.heads.find((h) => h.id === id);
        return (
          <button
            key={id}
            type="button"
            onClick={() => onOpen(id)}
            className="border border-[var(--border-strong)] px-3 py-2 text-left hover:border-[var(--text)]"
          >
            <span className="block text-sm font-bold">{label}</span>
            {head ? (
              <>
                <span className="mt-0.5 block text-[11px] font-bold text-[var(--dim)]">
                  기준일 <span className="nowrap font-mono">{head.asOf}</span>
                  {heads.data?.generatedAt
                    ? ` · 생성 ${fmtKst(heads.data.generatedAt)} 한국 시간`
                    : ""}
                </span>
                {head.summaryLine && (
                  <span className="mt-0.5 line-clamp-2 block text-[12px] leading-relaxed text-[var(--dim)]">
                    {head.summaryLine}
                  </span>
                )}
              </>
            ) : (
              <span className="mt-0.5 block text-[11px] text-[var(--dim)]">
                {heads.isPending
                  ? "저장 보고서 기준일 확인 중…"
                  : "저장된 보고서 없음 — 열면 현재 데이터로 생성합니다"}
              </span>
            )}
          </button>
        );
      })}
      <PanelMeta limitKo="보고서 수치는 생성 시점 스냅샷이며 이후 데이터 변경은 재생성 전까지 반영되지 않습니다" />
    </div>
  );
}

