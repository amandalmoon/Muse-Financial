// P0/P1 detail-roadmap screens: adjusted prices & total return, SEC
// all-filer stream, quarantine review queue, real portfolio ledger,
// policy/liquidity/auctions/surprises, ticker-tagged news, multi-panel
// workspace with export and chart annotations, consensus/options
// partial panels. Editorial design tokens only; every number comes
// from a stored row or a labeled calculation, missing stays —.
import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtKst, fmtNumber, fmtSigned, relativeTime } from "./lib";
import {
Chip, EmptyState, MultiSeriesChart, SectionTitle
} from "./components";

const FIELDS = actionFields<typeof Actions>();

const inputCls =
  "w-full border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 text-sm";
const labelCls = "mb-1 block text-[12px] font-bold text-[var(--dim)]";
const btnCls =
  "border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50";
const thCls = "px-2 py-1.5 text-right font-bold";
const tdCls = "tnum px-2 py-1.5 text-right font-mono";

// Destructive deletes are two-step in the UI and confirm-gated on
// the server (P1-1); the mutation sends a fresh idempotency key.
function ConfirmDeleteButton({ ariaLabel, pending, onConfirm }: {
  ariaLabel: string; pending: boolean; onConfirm: () => void;
}) {
  const [arming, setArming] = useState(false);
  if (!arming) {
    return (
      <button type="button" className="ml-auto text-[12px] font-bold text-[var(--bad)]"
        aria-label={ariaLabel} onClick={() => setArming(true)}>
        삭제
      </button>
    );
  }
  return (
    <span className="ml-auto flex items-center gap-2 text-[12px]">
      <span className="font-bold text-[var(--bad)]">정말 삭제할까요?</span>
      <button type="button" className="font-black text-[var(--bad)]" disabled={pending}
        aria-label={`${ariaLabel} 확정`} onClick={onConfirm}>
        삭제 확정
      </button>
      <button type="button" className="font-bold text-[var(--dim)]"
        aria-label="삭제 취소" onClick={() => setArming(false)}>
        취소
      </button>
    </span>
  );
}

function Notes({ notes }: { notes: string[] }) {
  return (
    <ul className="mt-3 space-y-1 text-[12px] leading-relaxed text-[var(--dim)]">
      {notes.map((n) => <li key={n}>· {n}</li>)}
    </ul>
  );
}

function Signed({ value, digits = 2, suffix = "%" }: {
  value: number | null; digits?: number; suffix?: string;
}) {
  if (value === null || !Number.isFinite(value)) {
    return <span className="text-[var(--dim)]">—</span>;
  }
  const color = value > 0 ? "text-[var(--up)]" : value < 0 ? "text-[var(--down)]" : "";
  const arrow = value > 0 ? "▲ " : value < 0 ? "▼ " : "";
  return (
    <span className={`tnum font-semibold ${color}`}>
      {arrow}{fmtSigned(value, digits, suffix)}
    </span>
  );
}

const num = (v: number | null, digits = 2, suffix = ""): string =>
  v === null || !Number.isFinite(v) ? "—" : `${fmtNumber(v, digits)}${suffix}`;

const usd = (v: number | null): string => {
  if (v === null || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "−" : "";
  return `${sign}$${fmtNumber(Math.abs(v), 2)}`;
};

const krw = (v: number | null): string => {
  if (v === null || !Number.isFinite(v)) return "—";
  const sign = v < 0 ? "−" : "";
  const a = Math.abs(v);
  if (a >= 1e8) return `${sign}${fmtNumber(a / 1e8, 2)}억원`;
  if (a >= 1e4) return `${sign}${fmtNumber(a / 1e4, 1)}만원`;
  return `${sign}${fmtNumber(a, 0)}원`;
};

function StatGrid({ items }: { items: [string, ReactNode][] }) {
  return (
    <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-3 lg:grid-cols-4">
      {items.map(([label, value]) => (
        <div key={label} className="bg-[var(--surface)] px-3 py-2.5">
          <p className="text-[12px] font-bold text-[var(--dim)]">{label}</p>
          <p className="mt-0.5 text-[15px] font-black leading-snug">{value}</p>
        </div>
      ))}
    </div>
  );
}

function useNotice() {
  const [notice, setNotice] = useState("");
  return { notice, setNotice };
}

function Notice({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p className="mt-2 bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-semibold" role="status">
      {text}
    </p>
  );
}

// ------------------------------------------------------------ adjusted
export function AdjustedPanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [symbol, setSymbol] = useState("SPY");
  const [years, setYears] = useState(5);
  const [mode, setMode] = useState<"both" | "price" | "total">("both");
  const coverage = useQuery({
    queryKey: ["adjustedCoverage"],
    queryFn: () => api.getAdjustedCoverage({}),
  });
  const totalReturn = useQuery({
    queryKey: ["totalReturn", symbol, years],
    queryFn: () => api.getTotalReturn({ symbol, years }),
    enabled: symbol.trim().length > 0,
  });
  const collect = useMutation({
    mutationFn: (scope: "tracked" | "top500" | "core-extended") =>
      api.collectAdjustedPrices({
        scope, symbols: [], maxSymbols: scope === "tracked" ? 40 : 60, range: "5y",
      }),
    onSuccess: (r) => {
      setNotice(
        `조정종가 수집: ${r.succeeded}/${r.processed}종목 · 조정 행 ${r.adjustedRows.toLocaleString()}건 · 기업행동 ${r.corporateActions}건`
        + (r.remainingIncomplete !== null
          ? ` · 남은 미완결 약 ${r.remainingIncomplete.toLocaleString()}종목 (30분 전체 수집이 순환으로 이어서 채움)`
          : "")
        + (r.failures.length > 0 ? ` · 실패 ${r.failures.length}건 (${r.failures[0]})` : ""),
      );
      void queryClient.invalidateQueries({ queryKey: ["adjustedCoverage"] });
      void queryClient.invalidateQueries({ queryKey: ["totalReturn"] });
    },
    onError: () => setNotice("조정종가 수집에 실패했습니다. 기존 저장값은 유지됩니다."),
  });
  const cov = coverage.data;
  const tr = totalReturn.data;
  const series = [
    ...(mode !== "total"
      ? [{ key: "priceIndex", label: "가격수익률 지수", shortLabel: "가격", color: "", axis: "left" as const }]
      : []),
    ...(mode !== "price"
      ? [{ key: "totalIndex", label: "총수익률 지수 (배당 재투자)", shortLabel: "총수익", color: "", axis: "left" as const }]
      : []),
  ];
  return (
    <section>
      <SectionTitle right={
        <span className="flex gap-1.5">
          <button type="button" className={btnCls} disabled={collect.isPending}
            onClick={() => collect.mutate("tracked")}>
            {collect.isPending ? "수집 중…" : "추적 종목 수집"}
          </button>
          <button type="button" className={btnCls} disabled={collect.isPending}
            onClick={() => collect.mutate("top500")}>
            상위 500 청크 수집
          </button>
          <button type="button" className={btnCls} disabled={collect.isPending}
            onClick={() => collect.mutate("core-extended")}>
            핵심·확장급 완결 청크
          </button>
        </span>
      }>
        배당·분할 조정종가와 총수익률
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        조정종가는 Yahoo chart에서 수집해 Nasdaq 종가와 분리 저장합니다. 총수익률은
        조정종가가 실제로 수집된 종목·기간에서만 계산하고, 없는 구간은 합성하지 않습니다.
        일봉은 빈 날짜만 채워 Nasdaq 장애 시 대체 소스가 됩니다. 핵심·확장급은
        미완결·노후 종목부터 30분 전체 수집이 순환으로 채우며, 완결·신선한
        종목은 건너뜁니다. 관찰급 이하는 아직 순환 범위 밖입니다.
      </p>
      <Notice text={notice} />
      {cov && (
        <div className="mt-3">
          <StatGrid items={[
            ["조정종가 커버리지", `${cov.symbolsCovered}종목 · ${cov.adjustedRows.toLocaleString()}행`],
            ["기간", `${cov.firstDate ?? "—"} ~ ${cov.lastDate ?? "—"}`],
            ["배당 이벤트", `${cov.dividendEvents.toLocaleString()}건`],
            ["분할 이벤트", `${cov.splitEvents.toLocaleString()}건`],
          ]} />
          <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
            추적 종목:{" "}
            {cov.tracked.map((t) => `${t.symbol} ${t.rows > 0 ? `${t.lastDate}까지` : "미수집"}`).join(" · ")}
          </p>
        </div>
      )}
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div className="w-36">
          <label className={labelCls} htmlFor="adj-symbol">종목 코드</label>
          <input id="adj-symbol" className={inputCls} value={symbol}
            onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
        </div>
        <div>
          <span className={labelCls}>기간</span>
          <div className="flex gap-1.5">
            {[1, 3, 5, 10].map((y) => (
              <Chip key={y} label={`${y}년`} active={years === y}
                onClick={() => setYears(y)} />
            ))}
          </div>
        </div>
        <div>
          <span className={labelCls}>수익률 표시</span>
          <div className="flex gap-1.5">
            <Chip label="둘 다" active={mode === "both"} onClick={() => setMode("both")} />
            <Chip label="가격만" active={mode === "price"} onClick={() => setMode("price")} />
            <Chip label="총수익만" active={mode === "total"} onClick={() => setMode("total")} />
          </div>
        </div>
      </div>
      {totalReturn.isPending && <p className="py-6 text-sm text-[var(--dim)]">총수익률을 계산하는 중입니다…</p>}
      {tr && tr.observations === 0 && (
        <div className="mt-3"><EmptyState>{tr.notes[0]}</EmptyState></div>
      )}
      {tr && tr.observations > 0 && (
        <div className="mt-3">
          <StatGrid items={[
            [`${tr.symbol} 가격수익률 (${tr.from}~${tr.to})`, <Signed key="p" value={tr.priceReturnPct} />],
            ["총수익률 (배당 재투자)", <Signed key="t" value={tr.totalReturnPct} />],
            ["배당 기여도", <Signed key="d" value={tr.dividendContributionPct} />],
            ["연율 총수익률", <Signed key="a" value={tr.annTotalReturnPct} />],
            ["기간 배당 합계 (주당)", tr.dividendsPaid === null ? "—" : usd(tr.dividendsPaid)],
            ["배당 횟수", `${tr.dividendCount}회`],
            ["관측 일수", `${tr.observations.toLocaleString()}일`],
            ["연율 가격수익률", <Signed key="ap" value={tr.annPriceReturnPct} />],
          ]} />
          <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-2 py-2">
            <MultiSeriesChart
              title={`${tr.symbol} 가격 vs 총수익 지수 (시작=100)`}
              unitLabel="지수"
              rows={tr.points.map((p) => ({
                period: p.date, priceIndex: p.priceIndex, totalIndex: p.totalIndex,
              }))}
              series={series}
              height={260}
              endLabels
              referenceLines={[{ value: 100, label: "기준 100" }]}
            />
          </div>
          {tr.events.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[480px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5 text-left font-bold">기준일 (배당락)</th>
                    <th className="px-2 py-1.5 text-left font-bold">종류</th>
                    <th className={thCls}>주당 배당</th>
                    <th className={thCls}>분할 비율</th>
                  </tr>
                </thead>
                <tbody>
                  {tr.events.slice(0, 12).map((e) => (
                    <tr key={`${e.eventDate}-${e.actionType}`} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-mono">{e.eventDate}</td>
                      <td className="px-2 py-1.5">{e.actionType === "dividend" ? "배당" : "분할"}</td>
                      <td className={tdCls}>{e.amount === null ? "—" : usd(e.amount)}</td>
                      <td className={tdCls}>{num(e.ratio, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Notes notes={tr.notes} />
        </div>
      )}
      <ChartAnnotations symbol={symbol} />
    </section>
  );
}

export function ChartAnnotations({ symbol }: { symbol: string }) {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [date, setDate] = useState("");
  const [label, setLabel] = useState("");
  const [note, setNote] = useState("");
  const annotations = useQuery({
    queryKey: ["chartAnnotations", symbol],
    queryFn: () => api.getChartAnnotations({ symbol }),
    enabled: symbol.trim().length > 0,
  });
  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: ["chartAnnotations", symbol] });
  const add = useMutation({
    mutationFn: () => api.addChartAnnotation({
      symbol, date, price: null, label, note,
    }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      setLabel("");
      setNote("");
      invalidate();
    },
    onError: () => setNotice("주석을 저장하지 못했습니다. 날짜와 라벨을 확인하세요."),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteChartAnnotation({ id, confirm: true, idempotencyKey: crypto.randomUUID() }),
    onSuccess: invalidate,
    onError: () => setNotice("주석을 삭제하지 못했습니다."),
  });
  const items = annotations.data?.items ?? [];
  return (
    <div className="mt-5">
      <h3 className="text-sm font-black">{symbol} 차트 주석</h3>
      {items.length === 0 ? (
        <p className="mt-1 text-[13px] text-[var(--dim)]">
          차트 주석은 사용 가능하지만 아직 미사용입니다. 실적 발표일, 매수 시점 같은
          기준점을 날짜와 함께 남길 수 있으며 자동 주석은 만들지 않습니다.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
          {items.map((a) => (
            <li key={a.id} className="flex flex-wrap items-baseline gap-x-3 px-3 py-2 text-[13px]">
              <span className="font-mono font-bold">{a.date}</span>
              <span className="font-bold">{a.label}</span>
              {a.price !== null && <span className="tnum font-mono">{usd(a.price)}</span>}
              {a.note && <span className="text-[var(--dim)]">{a.note}</span>}
              <ConfirmDeleteButton ariaLabel={`${a.label} 주석 삭제`}
                pending={remove.isPending} onConfirm={() => remove.mutate(a.id)} />
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div className="w-40">
          <label className={labelCls} htmlFor="ann-date">날짜</label>
          <input id="ann-date" type="date" className={inputCls} value={date}
            onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="w-48">
          <label className={labelCls} htmlFor="ann-label">라벨</label>
          <input id="ann-label" {...FIELDS.addChartAnnotation.label} className={inputCls} value={label}
            placeholder="예: 실적 발표" onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="min-w-48 flex-1">
          <label className={labelCls} htmlFor="ann-note">메모 (선택)</label>
          <input id="ann-note" {...FIELDS.addChartAnnotation.note} className={inputCls} value={note}
            onChange={(e) => setNote(e.target.value)} />
        </div>
        <button type="button" className={btnCls} disabled={add.isPending}
          onClick={() => {
            if (!date || !label.trim()) {
              setNotice("날짜와 라벨을 모두 입력하세요.");
              return;
            }
            add.mutate();
          }}>
          주석 추가
        </button>
      </div>
      <Notice text={notice} />
    </div>
  );
}

// ------------------------------------------------------------ SEC stream
export function SecStreamPanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [form, setForm] = useState("");
  const [ticker, setTicker] = useState("");
  const stream = useQuery({
    queryKey: ["secStream", form, ticker],
    queryFn: () => api.getSecFilingStream({ form, ticker, limit: 60 }),
  });
  const collect = useMutation({
    mutationFn: () => api.collectSecStream({ count: 100 }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      void queryClient.invalidateQueries({ queryKey: ["secStream"] });
    },
    onError: () => setNotice("SEC 스트림 수집에 실패했습니다."),
  });
  const d = stream.data;
  return (
    <section>
      <SectionTitle right={
        <button type="button" className={btnCls} disabled={collect.isPending}
          onClick={() => collect.mutate()}>
          {collect.isPending ? "수집 중…" : "지금 수집"}
        </button>
      }>
        SEC 전종목 공시 스트림
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        SEC 최신 공시 피드(전 제출자)를 저장합니다. 정기 수집은 SEC 작업에 함께
        실려 평일 30분 간격으로 돌고, 자동 일시정지 후에는 백오프가 지나면
        half-open 재시도 1회가 자동 허용됩니다.
        {d && ` 저장 ${d.totalStored.toLocaleString()}건`}
        {d?.latestFetchedAt && (
          <> · 마지막 수집 {fmtKst(d.latestFetchedAt)} KST ({relativeTime(d.latestFetchedAt)})</>
        )}
      </p>
      <Notice text={notice} />
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div className="w-36">
          <label className={labelCls} htmlFor="sec-form">양식 (예: 8-K)</label>
          <input id="sec-form" {...FIELDS.getSecFilingStream.form} className={inputCls} value={form}
            onChange={(e) => setForm(e.target.value)} />
        </div>
        <div className="w-36">
          <label className={labelCls} htmlFor="sec-ticker">티커</label>
          <input id="sec-ticker" {...FIELDS.getSecFilingStream.ticker} className={inputCls} value={ticker}
            onChange={(e) => setTicker(e.target.value.toUpperCase())} />
        </div>
        {d && d.formCounts.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pb-1">
            {d.formCounts.slice(0, 8).map((f) => (
              <Chip key={f.form} label={`${f.form} ${f.n}`}
                active={form === f.form}
                onClick={() => setForm(form === f.form ? "" : f.form)} />
            ))}
          </div>
        )}
      </div>
      {stream.isPending && <p className="py-6 text-sm text-[var(--dim)]">공시 스트림을 불러오는 중입니다…</p>}
      {d && d.items.length === 0 && (
        <div className="mt-3">
          <EmptyState>
            저장된 공시가 없습니다. SEC 연락 이메일이 입력돼 있으면 지금 수집을 눌러보세요.
          </EmptyState>
        </div>
      )}
      {d && d.items.length > 0 && (
        <ul className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
          {d.items.map((item) => (
            <li key={item.id} className="px-3 py-2.5">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px] font-bold text-[var(--dim)]">
                <span className="border border-[var(--border-strong)] px-1 py-px">{item.form}</span>
                {item.ticker && <span className="font-mono text-[var(--accent)]">{item.ticker}</span>}
                <span>{item.companyName ?? "회사명 없음"}</span>
                {item.acceptanceDatetime && (
                  <span>{fmtKst(item.acceptanceDatetime)} KST</span>
                )}
              </div>
              <a href={item.indexUrl} target="_blank" rel="noreferrer"
                className="mt-0.5 block text-[14px] font-bold leading-snug underline decoration-[var(--border-strong)] underline-offset-2">
                {item.title ?? item.accessionNumber}
              </a>
              <p className="mt-0.5 font-mono text-[11px] text-[var(--dim)]">
                접수번호 {item.accessionNumber} · CIK {item.cik}
                {item.filedAt ? ` · 제출일 ${item.filedAt}` : ""}
              </p>
            </li>
          ))}
        </ul>
      )}
      {d && <Notes notes={[d.noteKo]} />}
    </section>
  );
}

// ------------------------------------------------------------ quarantine
const REVIEW_LABELS: Record<string, string> = {
  pending: "미검토",
  acknowledged: "확인함",
  investigating: "조사 중",
  "accepted-risk": "위험 수용",
  "resolved-by-data": "데이터로 해소",
};

export function QuarantinePanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [reviewState, setReviewState] = useState<
    "pending" | "acknowledged" | "investigating" | "accepted-risk" | "resolved-by-data" | "all"
  >("pending");
  const [gateStatus, setGateStatus] = useState<"quarantined" | "caution" | "all">("all");
  const [draftNotes, setDraftNotes] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkNote, setBulkNote] = useState("");
  const queue = useQuery({
    queryKey: ["quarantineQueue", reviewState, gateStatus],
    queryFn: () => api.getQuarantineQueue({ reviewState, gateStatus, limit: 120 }),
  });
  const sync = useMutation({
    mutationFn: () => api.syncQuarantineQueue({}),
    onSuccess: (r) => {
      setNotice(
        `동기화 완료: ${r.scanned}종목 검사 · 격리 ${r.quarantined}건 · 주의 ${r.caution}건`
        + (r.resolvedByData > 0 ? ` · 데이터로 해소 ${r.resolvedByData}건` : ""),
      );
      void queryClient.invalidateQueries({ queryKey: ["quarantineQueue"] });
    },
    onError: () => setNotice("검토 큐 동기화에 실패했습니다."),
  });
  const review = useMutation({
    mutationFn: (args: {
      itemKey: string;
      state: "pending" | "acknowledged" | "investigating" | "accepted-risk";
    }) => api.setQuarantineReview({
      itemKey: args.itemKey,
      reviewState: args.state,
      note: draftNotes[args.itemKey] ?? "",
    }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      void queryClient.invalidateQueries({ queryKey: ["quarantineQueue"] });
    },
    onError: () => setNotice("검토 처분을 기록하지 못했습니다."),
  });
  const bulkReview = useMutation({
    mutationFn: (state: "pending" | "acknowledged" | "investigating" | "accepted-risk") =>
      api.setQuarantineReviewBulk({
        itemKeys: [...selected],
        reviewState: state,
        note: bulkNote,
      }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      setSelected(new Set());
      setBulkNote("");
      void queryClient.invalidateQueries({ queryKey: ["quarantineQueue"] });
    },
    onError: () => setNotice("일괄 검토 처분을 기록하지 못했습니다."),
  });
  const d = queue.data;
  const pendingTotal = (d?.counts ?? [])
    .filter((c) => c.reviewState === "pending")
    .reduce((s, c) => s + c.n, 0);
  const reviewedTotal = (d?.counts ?? [])
    .filter((c) => c.reviewState !== "pending" && c.reviewState !== "resolved-by-data")
    .reduce((s, c) => s + c.n, 0);
  const queueTotal = pendingTotal + reviewedTotal;
  return (
    <section>
      <SectionTitle right={
        <button type="button" className={btnCls} disabled={sync.isPending}
          onClick={() => sync.mutate()}>
          {sync.isPending ? "동기화 중…" : "큐 동기화"}
        </button>
      }>
        격리·주의 항목 검토 큐
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        스크리너 게이트가 격리·주의로 판정한 값을 모아 사람의 처분을 기록합니다.
        <strong> 검토로 게이트를 해제하지 않습니다</strong> — 격리값은 계속 집계·순위·필터에서
        제외되고 원값과 사유는 그대로 표시됩니다.
      </p>
      <Notice text={notice} />
      {d && d.counts.length > 0 && (
        <>
          <p className="mt-2 text-[12px] text-[var(--dim)]">
            {d.counts.map((c) =>
              `${REVIEW_LABELS[c.reviewState] ?? c.reviewState}/${c.gateStatus === "quarantined" ? "격리" : "주의"} ${c.n}건`,
            ).join(" · ")}
          </p>
          <div className="mt-2">
            <p className="tnum text-[12px] font-bold">
              검토 진행 {reviewedTotal.toLocaleString()}/{queueTotal.toLocaleString()}건
              ({queueTotal > 0 ? ((reviewedTotal / queueTotal) * 100).toFixed(0) : 0}%)
              {" · 미검토 "}
              {pendingTotal.toLocaleString()}건
            </p>
            <div
              className="mt-1 h-2 w-full bg-[var(--surface-alt)]"
              role="progressbar"
              aria-label="격리 큐 검토 진행률"
              aria-valuenow={queueTotal > 0 ? Math.round((reviewedTotal / queueTotal) * 100) : 0}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="h-full bg-[var(--ok)]"
                style={{ width: `${queueTotal > 0 ? (reviewedTotal / queueTotal) * 100 : 0}%` }}
              />
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
              데이터로 해소된 항목은 분모에서 제외합니다. 아래에서 항목을
              선택해 같은 처분을 한 번에 기록할 수 있습니다. 처분은 사람의
              검토 기록일 뿐 게이트를 해제하지 않습니다.
            </p>
          </div>
        </>
      )}
      <div className="mt-3 flex flex-wrap gap-3">
        <div>
          <span className={labelCls}>검토 상태</span>
          <div className="flex flex-wrap gap-1.5">
            {(["pending", "acknowledged", "investigating", "accepted-risk", "resolved-by-data", "all"] as const).map((s) => (
              <Chip key={s} label={s === "all" ? "전체" : REVIEW_LABELS[s] ?? s}
                active={reviewState === s} onClick={() => setReviewState(s)} />
            ))}
          </div>
        </div>
        <div>
          <span className={labelCls}>게이트</span>
          <div className="flex gap-1.5">
            <Chip label="전체" active={gateStatus === "all"} onClick={() => setGateStatus("all")} />
            <Chip label="격리" active={gateStatus === "quarantined"} onClick={() => setGateStatus("quarantined")} />
            <Chip label="주의" active={gateStatus === "caution"} onClick={() => setGateStatus("caution")} />
          </div>
        </div>
      </div>
      {queue.isPending && <p className="py-6 text-sm text-[var(--dim)]">검토 큐를 불러오는 중입니다…</p>}
      {d && d.items.length === 0 && (
        <div className="mt-3">
          <EmptyState>
            이 조건의 항목이 없습니다. 큐가 비어 있으면 큐 동기화를 눌러 현재 게이트 판정을 가져오세요.
          </EmptyState>
        </div>
      )}
      {d && d.items.length > 0 && (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-1.5 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <button
              type="button"
              className={btnCls}
              onClick={() => setSelected(
                selected.size === d.items.length
                  ? new Set()
                  : new Set(d.items.map((i) => i.itemKey)),
              )}
            >
              {selected.size === d.items.length ? "선택 해제" : `표시 ${d.items.length}건 모두 선택`}
            </button>
            <span className="tnum text-[12px] font-bold" role="status">
              선택 {selected.size}건
            </span>
            <input
              {...FIELDS.setQuarantineReviewBulk.note}
              className="min-w-40 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-[13px]"
              placeholder="일괄 검토 메모 (비우면 기존 메모 유지)"
              aria-label="일괄 검토 메모"
              value={bulkNote}
              onChange={(e) => setBulkNote(e.target.value)}
            />
            {(["acknowledged", "investigating", "accepted-risk", "pending"] as const).map((s) => (
              <button
                key={s}
                type="button"
                className={btnCls}
                disabled={bulkReview.isPending || selected.size === 0}
                aria-label={`선택 항목을 ${REVIEW_LABELS[s]}로 일괄 표시`}
                onClick={() => bulkReview.mutate(s)}
              >
                일괄 {REVIEW_LABELS[s]}
              </button>
            ))}
          </div>
          <ul className="mt-3 space-y-2">
          {d.items.map((item) => (
            <li key={item.itemKey}
              className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <input
                  type="checkbox"
                  className="h-4 w-4 shrink-0 self-center"
                  aria-label={`${item.symbol} ${item.metricLabelKo} 일괄 검토 대상으로 선택`}
                  checked={selected.has(item.itemKey)}
                  onChange={(e) => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(item.itemKey);
                    else next.delete(item.itemKey);
                    setSelected(next);
                  }}
                />
                <span className={`px-1.5 py-px text-[11px] font-black ${
                  item.gateStatus === "quarantined"
                    ? "bg-[var(--bad-bg)] text-[var(--bad)]"
                    : "bg-[var(--warn-bg)] text-[var(--warn)]"
                }`}>
                  {item.gateStatus === "quarantined" ? "격리" : "주의"}
                </span>
                <span className="font-mono text-sm font-black">{item.symbol}</span>
                <span className="text-sm font-bold">{item.metricLabelKo}</span>
                <span className="tnum font-mono text-sm">
                  {item.value === null ? "—" : `${fmtNumber(item.value, 2)}%`}
                </span>
                <span className="text-[12px] text-[var(--dim)]">
                  {REVIEW_LABELS[item.reviewState] ?? item.reviewState}
                  {item.asOf ? ` · 기준 ${item.asOf}` : ""}
                  {item.reviewedAt ? ` · 검토 ${fmtKst(item.reviewedAt)} KST` : ""}
                </span>
              </div>
              <ul className="mt-1 space-y-0.5 text-[12px] leading-relaxed text-[var(--dim)]">
                {item.reasons.map((r) => <li key={r}>· {r}</li>)}
              </ul>
              {item.note && (
                <p className="mt-1 text-[12px] font-semibold">검토 메모: {item.note}</p>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <input
                  {...FIELDS.setQuarantineReview.note}
                  className="min-w-44 flex-1 border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-[13px]"
                  placeholder="검토 메모"
                  aria-label={`${item.symbol} ${item.metricLabelKo} 검토 메모`}
                  value={draftNotes[item.itemKey] ?? item.note ?? ""}
                  onChange={(e) => setDraftNotes({
                    ...draftNotes, [item.itemKey]: e.target.value,
                  })}
                />
                {(["acknowledged", "investigating", "accepted-risk", "pending"] as const).map((s) => (
                  <button key={s} type="button" className={btnCls}
                    disabled={review.isPending}
                    aria-label={`${item.symbol} ${item.metricLabelKo} ${REVIEW_LABELS[s]}로 표시`}
                    onClick={() => review.mutate({ itemKey: item.itemKey, state: s })}>
                    {REVIEW_LABELS[s]}
                  </button>
                ))}
              </div>
            </li>
          ))}
          </ul>
        </>
      )}
      {d && <Notes notes={[d.noteKo]} />}
    </section>
  );
}

// ------------------------------------------------------------ ledger
const KIND_LABELS: Record<string, string> = {
  buy: "매수", sell: "매도", dividend: "배당", fee: "수수료",
  deposit: "입금", withdrawal: "출금", interest: "이자", tax: "세금",
};

export function LedgerPanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [wholeShares, setWholeShares] = useState(true);
  const [form, setForm] = useState({
    tradeDate: new Date().toISOString().slice(0, 10),
    symbol: "", kind: "buy" as
      "buy" | "sell" | "dividend" | "fee" | "deposit" | "withdrawal" | "interest" | "tax",
    quantity: "", price: "", amountUsd: "", feeUsd: "0", fxRate: "", note: "",
  });
  const [targetDraft, setTargetDraft] = useState<Record<string, string>>({});
  const ledger = useQuery({
    queryKey: ["portfolioLedger", wholeShares],
    queryFn: () => api.getPortfolioLedger({ wholeShares }),
  });
  const invalidate = () =>
    void queryClient.invalidateQueries({ queryKey: ["portfolioLedger"] });
  const add = useMutation({
    mutationFn: () => api.addPortfolioTransaction({
      tradeDate: form.tradeDate,
      symbol: form.symbol,
      kind: form.kind,
      quantity: form.quantity.trim() === "" ? null : Number(form.quantity),
      price: form.price.trim() === "" ? null : Number(form.price),
      amountUsd: form.amountUsd.trim() === "" ? null : Number(form.amountUsd),
      feeUsd: Number(form.feeUsd) || 0,
      fxRate: form.fxRate.trim() === "" ? null : Number(form.fxRate),
      note: form.note,
    }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      if (r.ok) invalidate();
    },
    onError: () => setNotice("원장에 기록하지 못했습니다. 입력값을 확인하세요."),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deletePortfolioTransaction({ id, confirm: true, idempotencyKey: crypto.randomUUID() }),
    onSuccess: () => invalidate(),
    onError: () => setNotice("원장 항목을 삭제하지 못했습니다."),
  });
  const saveTargets = useMutation({
    mutationFn: (targets: { symbol: string; weightPct: number }[]) =>
      api.setPortfolioTargets({ targets }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      if (r.ok) invalidate();
    },
    onError: () => setNotice("목표 비중을 저장하지 못했습니다."),
  });
  const d = ledger.data;
  const targetSymbols = [...new Set([
    ...(d?.holdings.map((h) => h.symbol) ?? []),
    ...(d?.targets.map((t) => t.symbol) ?? []),
  ])];
  return (
    <section>
      <SectionTitle>실제 보유·거래·현금 원장</SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        거래를 원장에 기록하면 보유·현금·실현/미실현 손익이 파생됩니다. 계좌 연동은
        없으며 평가액은 마지막 저장 종가, 원화는 FRED 원/달러 기준입니다.
      </p>
      <Notice text={notice} />
      {ledger.isPending && <p className="py-6 text-sm text-[var(--dim)]">원장을 계산하는 중입니다…</p>}
      {d && (
        <>
          {d.transactionCount === 0 ? (
            <p className="mt-3 bg-[var(--warn-bg)] px-3 py-2 text-sm font-bold leading-relaxed text-[var(--warn)]">
              포트폴리오 평가 루프 미가동 · 실보유 미입력. 계좌 연동이 없어
              보유·현금·손익을 만들 근거가 없습니다. 아래에서 실제 입금·매수
              거래를 기록하면 즉시 가동되며, 예시 보유는 만들지 않습니다.
            </p>
          ) : (
            <p className="mt-3 bg-[var(--ok-bg)] px-3 py-2 text-sm font-bold leading-relaxed text-[var(--ok)]">
              포트폴리오 평가 루프 가동 중 · 거래 기록 {d.transactionCount.toLocaleString()}건에서
              보유·현금·손익을 파생합니다.
            </p>
          )}
          {d.transactionCount > 0 && (
          <div className="mt-3">
            <StatGrid items={[
              ["총자산 (USD)", usd(d.equityUsd)],
              ["총자산 (KRW)", krw(d.equityKrw)],
              ["현금 (USD)", usd(d.cashUsd)],
              ["순입금", usd(d.netContributionsUsd)],
              ["실현손익", <Signed key="r" value={d.realizedPnlUsd} suffix="" digits={2} />],
              ["미실현손익", d.unrealizedPnlUsd === null ? "—"
                : <Signed key="u" value={d.unrealizedPnlUsd} suffix="" digits={2} />],
              ["누적 배당", usd(d.dividendsUsd)],
              ["누적 수수료", usd(d.feesUsd)],
            ]} />
            {d.fxRate !== null && (
              <p className="mt-1.5 text-[12px] text-[var(--dim)]">
                원/달러 {fmtNumber(d.fxRate, 2)}원 ({d.fxDate} FRED DEXKOUS)
              </p>
            )}
          </div>
          )}
          {d.transactionCount === 0 ? null : d.holdings.length > 0 ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5 text-left font-bold">종목</th>
                    <th className={thCls}>수량</th>
                    <th className={thCls}>평균단가</th>
                    <th className={thCls}>마지막 종가</th>
                    <th className={thCls}>평가액 USD</th>
                    <th className={thCls}>평가액 KRW</th>
                    <th className={thCls}>비중</th>
                    <th className={thCls}>미실현손익</th>
                    <th className={thCls}>배당 누적</th>
                  </tr>
                </thead>
                <tbody>
                  {d.holdings.map((h) => (
                    <tr key={h.symbol} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-mono font-black">{h.symbol}</td>
                      <td className={tdCls}>{fmtNumber(h.shares, 4)}</td>
                      <td className={tdCls}>{h.avgCost === null ? "—" : usd(h.avgCost)}</td>
                      <td className={tdCls}>
                        {h.lastClose === null ? "—" : usd(h.lastClose)}
                        {h.lastDate && <span className="block text-[11px] text-[var(--dim)]">{h.lastDate}</span>}
                      </td>
                      <td className={tdCls}>{usd(h.valueUsd)}</td>
                      <td className={tdCls}>{krw(h.valueKrw)}</td>
                      <td className={tdCls}>{num(h.weightPct, 1, "%")}</td>
                      <td className={tdCls}>
                        {h.unrealizedPnlUsd === null ? "—" : (
                          <>
                            <Signed value={h.unrealizedPnlUsd} suffix="" />
                            <span className="block text-[11px]">
                              <Signed value={h.unrealizedPnlPct} />
                            </span>
                          </>
                        )}
                      </td>
                      <td className={tdCls}>{usd(h.dividendsUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="mt-3">
              <EmptyState>
                보유 종목이 없습니다. 아래에서 입금과 매수를 기록하면 보유·현금이 원장에서 계산됩니다.
              </EmptyState>
            </div>
          )}

          <h3 className="mt-5 text-sm font-black">거래 기록 추가</h3>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <div className="w-40">
              <label className={labelCls} htmlFor="tx-date">거래일</label>
              <input id="tx-date" type="date" className={inputCls} value={form.tradeDate}
                onChange={(e) => setForm({ ...form, tradeDate: e.target.value })} />
            </div>
            <div className="w-32">
              <label className={labelCls} htmlFor="tx-kind">종류</label>
              <select id="tx-kind" className={inputCls} value={form.kind}
                onChange={(e) => setForm({
                  ...form, kind: e.target.value as typeof form.kind,
                })}>
                {Object.entries(KIND_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
            </div>
            <div className="w-28">
              <label className={labelCls} htmlFor="tx-symbol">종목</label>
              <input id="tx-symbol" {...FIELDS.addPortfolioTransaction.symbol} className={inputCls} value={form.symbol}
                placeholder="SPY"
                onChange={(e) => setForm({ ...form, symbol: e.target.value.toUpperCase() })} />
            </div>
            <div className="w-28">
              <label className={labelCls} htmlFor="tx-qty">수량</label>
              <input id="tx-qty" {...FIELDS.addPortfolioTransaction.quantity} type="number" inputMode="decimal" className={inputCls}
                value={form.quantity}
                onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
            </div>
            <div className="w-28">
              <label className={labelCls} htmlFor="tx-price">가격 USD</label>
              <input id="tx-price" {...FIELDS.addPortfolioTransaction.price} type="number" inputMode="decimal" className={inputCls}
                value={form.price}
                onChange={(e) => setForm({ ...form, price: e.target.value })} />
            </div>
            <div className="w-36">
              <label className={labelCls} htmlFor="tx-amount">현금 영향액 USD (선택)</label>
              <input id="tx-amount" {...FIELDS.addPortfolioTransaction.amountUsd} type="number" inputMode="decimal" className={inputCls}
                placeholder="매수는 수량×가격 자동"
                value={form.amountUsd}
                onChange={(e) => setForm({ ...form, amountUsd: e.target.value })} />
            </div>
            <div className="w-24">
              <label className={labelCls} htmlFor="tx-fee">수수료</label>
              <input id="tx-fee" {...FIELDS.addPortfolioTransaction.feeUsd} type="number" inputMode="decimal" className={inputCls}
                value={form.feeUsd}
                onChange={(e) => setForm({ ...form, feeUsd: e.target.value })} />
            </div>
            <div className="w-28">
              <label className={labelCls} htmlFor="tx-fx">거래 환율 (선택)</label>
              <input id="tx-fx" {...FIELDS.addPortfolioTransaction.fxRate} type="number" inputMode="decimal" className={inputCls}
                value={form.fxRate}
                onChange={(e) => setForm({ ...form, fxRate: e.target.value })} />
            </div>
            <button type="button" className={btnCls} disabled={add.isPending}
              onClick={() => add.mutate()}>
              원장에 추가
            </button>
          </div>
          <p className="mt-1 text-[12px] text-[var(--dim)]">
            현금 영향액 부호: 입금·매도·배당은 양수, 출금·매수·수수료·세금은 음수입니다.
            매수·매도는 수량과 가격만 넣으면 자동 계산합니다.
          </p>

          {d.transactionCount > 0 && (
          <>
          <h3 className="mt-5 text-sm font-black">목표 비중과 리밸런싱 목록</h3>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            {targetSymbols.map((symbol) => {
              const saved = d.targets.find((t) => t.symbol === symbol)?.weightPct;
              return (
                <label key={symbol} className="flex items-center gap-1.5 text-sm">
                  <span className="font-mono font-bold">{symbol}</span>
                  <input type="number" inputMode="decimal"
                    aria-label={`${symbol} 목표 비중 퍼센트`}
                    className="w-20 border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
                    placeholder={saved !== undefined ? String(saved) : "0"}
                    value={targetDraft[symbol] ?? (saved !== undefined ? String(saved) : "")}
                    onChange={(e) => setTargetDraft({
                      ...targetDraft, [symbol]: e.target.value,
                    })} />
                  <span className="text-[var(--dim)]">%</span>
                </label>
              );
            })}
            <button type="button" className={btnCls} disabled={saveTargets.isPending}
              onClick={() => {
                const targets = targetSymbols
                  .map((symbol) => ({
                    symbol,
                    weightPct: Number(
                      targetDraft[symbol]
                      ?? d.targets.find((t) => t.symbol === symbol)?.weightPct
                      ?? 0,
                    ) || 0,
                  }))
                  .filter((t) => t.weightPct > 0);
                saveTargets.mutate(targets);
              }}>
              목표 저장
            </button>
            <div className="flex gap-1.5">
              <Chip label="정수 주" active={wholeShares} onClick={() => setWholeShares(true)} />
              <Chip label="소수점 주" active={!wholeShares} onClick={() => setWholeShares(false)} />
            </div>
          </div>
          <p className="mt-1 text-[12px] text-[var(--dim)]">
            현금 목표 {fmtNumber(d.cashTargetPct, 1)}% (100%에서 종목 목표 합계를 뺀 나머지)
            {d.rebalance.turnoverPct !== null
              && ` · 편도 회전율 ${fmtNumber(d.rebalance.turnoverPct, 1)}%`}
            {d.rebalance.residualCashUsd !== null
              && ` · 거래 후 잔여 현금 ${usd(d.rebalance.residualCashUsd)}`}
          </p>
          {d.rebalance.trades.length > 0 && (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5 text-left font-bold">종목</th>
                    <th className={thCls}>현재 비중</th>
                    <th className={thCls}>목표 비중</th>
                    <th className={thCls}>거래 수량</th>
                    <th className={thCls}>거래 금액</th>
                    <th className="px-2 py-1.5 text-left font-bold">비고</th>
                  </tr>
                </thead>
                <tbody>
                  {d.rebalance.trades.map((t) => (
                    <tr key={t.symbol} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5 font-mono font-black">{t.symbol}</td>
                      <td className={tdCls}>{num(t.currentWeightPct, 1, "%")}</td>
                      <td className={tdCls}>{fmtNumber(t.targetWeightPct, 1)}%</td>
                      <td className={tdCls}>
                        {t.tradeShares === null ? "—" : (
                          <span className={t.tradeShares > 0
                            ? "font-bold text-[var(--up)]"
                            : t.tradeShares < 0 ? "font-bold text-[var(--down)]" : ""}>
                            {t.tradeShares > 0 ? "매수 " : t.tradeShares < 0 ? "매도 " : ""}
                            {fmtNumber(Math.abs(t.tradeShares), wholeShares ? 0 : 4)}주
                          </span>
                        )}
                      </td>
                      <td className={tdCls}>
                        {t.tradeValueUsd === null ? "—" : usd(Math.abs(t.tradeValueUsd))}
                      </td>
                      <td className="px-2 py-1.5 text-[12px] text-[var(--dim)]">{t.noteKo ?? ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          </>
          )}

          {d.transactions.length > 0 && (
            <>
              <h3 className="mt-5 text-sm font-black">최근 원장 ({d.transactionCount}건)</h3>
              <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
                {d.transactions.slice(0, 30).map((tx) => (
                  <li key={tx.id}
                    className="flex flex-wrap items-baseline gap-x-3 px-3 py-2 text-[13px]">
                    <span className="font-mono">{tx.tradeDate}</span>
                    <span className="font-bold">{KIND_LABELS[tx.kind] ?? tx.kind}</span>
                    {tx.symbol && <span className="font-mono font-bold">{tx.symbol}</span>}
                    {tx.quantity !== null && (
                      <span className="tnum">{fmtNumber(tx.quantity, 4)}주</span>
                    )}
                    {tx.price !== null && <span className="tnum">{usd(tx.price)}</span>}
                    <span className={`tnum font-mono font-bold ${tx.amountUsd >= 0 ? "text-[var(--up)]" : "text-[var(--down)]"}`}>
                      {tx.amountUsd >= 0 ? "+" : "−"}{usd(Math.abs(tx.amountUsd))}
                    </span>
                    {tx.note && <span className="text-[var(--dim)]">{tx.note}</span>}
                    <ConfirmDeleteButton
                      ariaLabel={`${tx.tradeDate} ${KIND_LABELS[tx.kind] ?? tx.kind} 원장 삭제`}
                      pending={remove.isPending} onConfirm={() => remove.mutate(tx.id)} />
                  </li>
                ))}
              </ul>
            </>
          )}
          <Notes notes={d.notes} />
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------ policy
export function PolicyPanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const policy = useQuery({
    queryKey: ["policyLiquidity"],
    queryFn: () => api.getPolicyLiquidity({}),
  });
  const collect = useMutation({
    mutationFn: () => api.collectAuctionResults({}),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      void queryClient.invalidateQueries({ queryKey: ["policyLiquidity"] });
    },
    onError: () => setNotice("입찰 결과 수집에 실패했습니다."),
  });
  const d = policy.data;
  return (
    <section>
      <SectionTitle right={
        <button type="button" className={btnCls} disabled={collect.isPending}
          onClick={() => collect.mutate()}>
          {collect.isPending ? "수집 중…" : "입찰 결과 수집"}
        </button>
      }>
        정책·유동성·입찰·서프라이즈
      </SectionTitle>
      <Notice text={notice} />
      {policy.isPending && <p className="py-6 text-sm text-[var(--dim)]">정책·유동성 지표를 불러오는 중입니다…</p>}
      {d && (
        <>
          <h3 className="text-sm font-black">정책금리와 수익률 곡선 스프레드</h3>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            연방기금 실효금리{" "}
            <strong className="text-[var(--text)]">{num(d.policyRate.value, 2, "%")}</strong>
            {d.policyRate.date && ` (${d.policyRate.date})`}
          </p>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[520px] border-collapse text-[13px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5 text-left font-bold">만기</th>
                  <th className={thCls}>수익률</th>
                  <th className={thCls}>정책금리 대비</th>
                  <th className="px-2 py-1.5 text-left font-bold">기준일</th>
                </tr>
              </thead>
              <tbody>
                {d.policyRate.curveSpreads.map((c) => (
                  <tr key={c.labelKo} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5 font-bold">{c.labelKo}</td>
                    <td className={tdCls}>{num(c.yieldPct, 2, "%")}</td>
                    <td className={tdCls}><Signed value={c.spreadPp} suffix="%p" /></td>
                    <td className="px-2 py-1.5 font-mono text-[12px]">{c.date ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 bg-[var(--bad-bg)] px-3 py-2 text-[13px] font-bold leading-relaxed text-[var(--bad)]">
            선물 내재 정책경로 비활성 · 무료 공식 CME 선물 시세 경로가 확인되지
            않았습니다. 아래 스프레드는 대리 지표이며 회의별 내재 확률이 아닙니다.
          </p>
          <Notes notes={[d.policyRate.noteKo]} />

          <h3 className="mt-5 text-sm font-black">유동성·금융여건</h3>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-[13px]">
              <thead>
                <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                  <th className="px-2 py-1.5 text-left font-bold">지표</th>
                  <th className={thCls}>최신값</th>
                  <th className={thCls}>1개월 변화</th>
                  <th className={thCls}>3개월 변화</th>
                  <th className={thCls}>이력 백분위</th>
                  <th className="px-2 py-1.5 text-left font-bold">기준일 · 표본</th>
                </tr>
              </thead>
              <tbody>
                {d.liquidity.map((row) => (
                  <tr key={row.seriesPk} className="border-b border-[var(--border)]">
                    <td className="px-2 py-1.5">
                      <span className="font-bold">{row.labelKo}</span>
                      <span className="block text-[11px] text-[var(--dim)]">
                        {row.seriesPk} · {row.unitKo}
                      </span>
                    </td>
                    <td className={tdCls}>{num(row.value, 2)}</td>
                    <td className={tdCls}><Signed value={row.change1m} suffix="" /></td>
                    <td className={tdCls}><Signed value={row.change3m} suffix="" /></td>
                    <td className={tdCls}>{num(row.percentile, 0, "%")}</td>
                    <td className="px-2 py-1.5 text-[12px] text-[var(--dim)]">
                      {row.date ?? "—"}
                      {row.sampleFrom && ` · ${row.sampleFrom}부터 ${row.sampleCount.toLocaleString()}개`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3 className="mt-5 text-sm font-black">
            국채 입찰 결과 (저장 {d.auctionCount.toLocaleString()}건)
          </h3>
          {d.auctions.length === 0 ? (
            <div className="mt-2">
              <EmptyState>
                저장된 입찰 결과가 없습니다. 입찰 결과 수집을 눌러 공식 FiscalData에서 가져오세요.
              </EmptyState>
            </div>
          ) : (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-[13px]">
                <thead>
                  <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                    <th className="px-2 py-1.5 text-left font-bold">입찰일 · 종목</th>
                    <th className={thCls}>발행 규모</th>
                    <th className={thCls}>낙찰 수익률</th>
                    <th className={thCls}>응찰 배수</th>
                    <th className={thCls}>간접 비중</th>
                    <th className={thCls}>직접 비중</th>
                    <th className={thCls}>딜러 비중</th>
                  </tr>
                </thead>
                <tbody>
                  {d.auctions.slice(0, 20).map((a) => (
                    <tr key={`${a.cusip}-${a.auctionDate}`} className="border-b border-[var(--border)]">
                      <td className="px-2 py-1.5">
                        <span className="font-mono">{a.auctionDate}</span>{" "}
                        <span className="font-bold">
                          {a.securityTerm ?? ""} {a.securityType ?? ""}
                        </span>
                        <span className="block font-mono text-[11px] text-[var(--dim)]">{a.cusip}</span>
                      </td>
                      <td className={tdCls}>
                        {a.offeringAmount === null ? "—" : `$${fmtNumber(a.offeringAmount / 1e9, 1)}B`}
                      </td>
                      <td className={tdCls}>
                        {num(a.highYield ?? a.highDiscountRate, 3, "%")}
                      </td>
                      <td className={tdCls}>{num(a.bidToCover, 2, "배")}</td>
                      <td className={tdCls}>{num(a.indirectSharePct, 1, "%")}</td>
                      <td className={tdCls}>{num(a.directSharePct, 1, "%")}</td>
                      <td className={tdCls}>{num(a.dealerSharePct, 1, "%")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="mt-5 text-sm font-black">실적 서프라이즈</h3>
          {d.surprises.length === 0 ? (
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
              {d.surpriseNoteKo}
            </p>
          ) : (
            <>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse text-[13px]">
                  <thead>
                    <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                      <th className="px-2 py-1.5 text-left font-bold">종목 · 발표일</th>
                      <th className={thCls}>EPS 예상</th>
                      <th className={thCls}>EPS 실제</th>
                      <th className={thCls}>서프라이즈</th>
                      <th className={thCls}>z점수</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.surprises.map((s) => (
                      <tr key={`${s.symbol}-${s.reportDate}`} className="border-b border-[var(--border)]">
                        <td className="px-2 py-1.5">
                          <span className="font-mono font-black">{s.symbol}</span>{" "}
                          <span className="font-mono text-[12px] text-[var(--dim)]">{s.reportDate}</span>
                        </td>
                        <td className={tdCls}>{num(s.epsEstimate, 2)}</td>
                        <td className={tdCls}>{num(s.epsActual, 2)}</td>
                        <td className={tdCls}>
                          <Signed value={s.surprise} suffix="" />
                          {s.surprisePct !== null && (
                            <span className="block text-[11px]">
                              <Signed value={s.surprisePct} />
                            </span>
                          )}
                        </td>
                        <td className={tdCls}>{num(s.zScore, 2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Notes notes={[d.surpriseNoteKo]} />
            </>
          )}
          <Notes notes={d.notes} />
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------ ticker news
export function TickerNewsPanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [ticker, setTicker] = useState("");
  const [manualTicker, setManualTicker] = useState<Record<number, string>>({});
  const news = useQuery({
    queryKey: ["tickerNews", ticker],
    queryFn: () => api.getTickerNews({ ticker, limit: 40 }),
  });
  const tag = useMutation({
    mutationFn: () => api.tagNewsTickers({ limit: 1000 }),
    onSuccess: (r) => {
      setNotice(`태깅 완료: 기사 ${r.scanned}건 검사 · ${r.taggedEvents}건에 태그 ${r.tags}개 · 전체 커버리지 ${r.coveragePct === null ? "—" : `${r.coveragePct.toFixed(1)}%`}`);
      void queryClient.invalidateQueries({ queryKey: ["tickerNews"] });
    },
    onError: () => setNotice("뉴스 태깅에 실패했습니다."),
  });
  const setTag = useMutation({
    mutationFn: (args: { eventId: number; ticker: string; present: boolean }) =>
      api.setNewsTickerTag(args),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      void queryClient.invalidateQueries({ queryKey: ["tickerNews"] });
    },
    onError: () => setNotice("태그를 바꾸지 못했습니다."),
  });
  const d = news.data;
  return (
    <section>
      <SectionTitle right={
        <button type="button" className={btnCls} disabled={tag.isPending}
          onClick={() => tag.mutate()}>
          {tag.isPending ? "태깅 중…" : "티커 태깅 실행"}
        </button>
      }>
        티커 태깅 뉴스와 이벤트-가격 반응
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        원문 제목과 저장 주장까지 검사하되 명시 표기·유일한 회사명·한국어
        표기로만 태깅합니다. 단일 문자와 일반 단어 티커는 맨 대문자만으로
        붙이지 않습니다. 가격 반응은 동행 관측이며 인과관계 단정이 아닙니다.
      </p>
      <Notice text={notice} />
      {d && (
        <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
          기사 커버리지 {fmtNumber(d.coverage.taggedEvents, 0)}/
          {fmtNumber(d.coverage.totalEvents, 0)}건
          {d.coverage.coveragePct !== null
            ? ` (${num(d.coverage.coveragePct, 1, "%")})` : ""}
          {" "}· 태그 {fmtNumber(d.coverage.tags, 0)}개 · 수동{" "}
          {fmtNumber(d.coverage.manualTags, 0)}개 · 삭제 기록{" "}
          {fmtNumber(d.coverage.rejectedReviews, 0)}건
        </p>
      )}
      {d && d.reviewQueue.length > 0 && (
        <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
          <h3 className="text-sm font-black">
            자동 태그 검토 큐 ({d.reviewQueue.length}건)
          </h3>
          <p className="mt-1 text-[12px] text-[var(--dim)]">
            회사명·한국어 표기 일치처럼 신뢰도가 낮은 태그입니다. 확정하면
            수동 태그로 남고, 삭제하면 재태깅에서 되살아나지 않습니다.
          </p>
          <ul className="mt-2 divide-y divide-[var(--border)]">
            {d.reviewQueue.map((q) => (
              <li key={`${q.eventId}-${q.ticker}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-[13px]">
                <span className="font-mono font-black">{q.ticker}</span>
                <span className="min-w-0 basis-full sm:basis-0 sm:flex-1">{q.titleKo}</span>
                <span className="text-[12px] text-[var(--dim)]">
                  {q.evidence ?? ""} · 신뢰도 {num(q.confidence, 2)}
                </span>
                <button type="button" className={btnCls}
                  aria-label={`${q.ticker} 태그 확정`}
                  disabled={setTag.isPending}
                  onClick={() => setTag.mutate({
                    eventId: q.eventId, ticker: q.ticker, present: true,
                  })}>
                  확정
                </button>
                <button type="button" className={btnCls}
                  aria-label={`${q.ticker} 태그 삭제`}
                  disabled={setTag.isPending}
                  onClick={() => setTag.mutate({
                    eventId: q.eventId, ticker: q.ticker, present: false,
                  })}>
                  삭제
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div className="w-36">
          <label className={labelCls} htmlFor="news-ticker">티커 필터</label>
          <input id="news-ticker" {...FIELDS.getTickerNews.ticker} className={inputCls} value={ticker}
            placeholder="전체"
            onChange={(e) => setTicker(e.target.value.toUpperCase())} />
        </div>
        {d && d.tagCounts.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pb-1">
            {d.tagCounts.slice(0, 10).map((t) => (
              <Chip key={t.ticker} label={`${t.ticker} ${t.n}`}
                active={ticker === t.ticker}
                onClick={() => setTicker(ticker === t.ticker ? "" : t.ticker)} />
            ))}
          </div>
        )}
      </div>
      {news.isPending && <p className="py-6 text-sm text-[var(--dim)]">태깅 뉴스를 불러오는 중입니다…</p>}
      {d && d.items.length === 0 && (
        <div className="mt-3">
          <EmptyState>
            태깅된 뉴스가 없습니다. 티커 태깅 실행을 눌러 저장 기사에 태그를 붙이세요.
          </EmptyState>
        </div>
      )}
      {d && d.items.length > 0 && (
        <ul className="mt-3 space-y-2">
          {d.items.map((item) => (
            <li key={item.eventId}
              className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-bold text-[var(--dim)]">
                <span>중요도 {item.importance}/5</span>
                <span>{item.category}</span>
                {item.eventTime && <span>{fmtKst(item.eventTime)} KST</span>}
                {item.tags.map((t) => (
                  <span key={t.ticker}
                    className="border border-[var(--border-strong)] px-1 py-px font-mono">
                    {t.ticker}
                    {t.source === "manual" ? " · 수동" : ""}
                    {t.evidence ? ` · ${t.evidence}` : ""}
                    <button type="button"
                      className="ml-1 text-[var(--bad)]"
                      aria-label={`${t.ticker} 태그 삭제`}
                      onClick={() => setTag.mutate({
                        eventId: item.eventId, ticker: t.ticker, present: false,
                      })}>
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <p className="mt-1 text-[15px] font-bold leading-snug">{item.titleKo}</p>
              {item.reaction && (
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full min-w-[560px] border-collapse text-[12px]">
                    <thead>
                      <tr className="border-y border-[var(--border)] text-[var(--dim)]">
                        <th className="px-2 py-1 text-left font-bold">
                          {item.reaction.ticker} 반응 ({item.reaction.eventDate ?? "—"} 기준)
                        </th>
                        <th className={thCls}>-5일</th>
                        <th className={thCls}>-1일</th>
                        <th className={thCls}>당일</th>
                        <th className={thCls}>+1일</th>
                        <th className={thCls}>+5일</th>
                        <th className={thCls}>SPY +5일</th>
                        <th className={thCls}>초과 +5일</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td className="px-2 py-1 text-[var(--dim)]">직전 종가 대비</td>
                        <td className={tdCls}><Signed value={item.reaction.retM5} /></td>
                        <td className={tdCls}><Signed value={item.reaction.retM1} /></td>
                        <td className={tdCls}><Signed value={item.reaction.ret0} /></td>
                        <td className={tdCls}><Signed value={item.reaction.retP1} /></td>
                        <td className={tdCls}><Signed value={item.reaction.retP5} /></td>
                        <td className={tdCls}><Signed value={item.reaction.spyRetP5} /></td>
                        <td className={tdCls}><Signed value={item.reaction.excessP5} /></td>
                      </tr>
                    </tbody>
                  </table>
                  <p className="mt-0.5 text-[11px] text-[var(--dim)]">{item.reaction.noteKo}</p>
                </div>
              )}
              <div className="mt-2 flex items-center gap-1.5">
                <input
                  className="w-28 border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-[13px]"
                  placeholder="수동 태그"
                  aria-label="수동 태그 티커"
                  value={manualTicker[item.eventId] ?? ""}
                  onChange={(e) => setManualTicker({
                    ...manualTicker,
                    [item.eventId]: e.target.value.toUpperCase(),
                  })}
                />
                <button type="button" className={btnCls}
                  onClick={() => {
                    const t = (manualTicker[item.eventId] ?? "").trim();
                    if (!t) {
                      setNotice("추가할 티커를 입력하세요.");
                      return;
                    }
                    setTag.mutate({ eventId: item.eventId, ticker: t, present: true });
                  }}>
                  태그 추가
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {d && <Notes notes={[d.noteKo]} />}
    </section>
  );
}

// ------------------------------------------------------------ consensus
export function ConsensusPanel() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [symbol, setSymbol] = useState("");
  const consensus = useQuery({
    queryKey: ["consensus", symbol],
    queryFn: () => api.getConsensus({ symbol, limit: 40 }),
  });
  const options = useQuery({
    queryKey: ["optionChainStatus", symbol],
    queryFn: () => api.getOptionChainStatus({ symbol }),
  });
  const sync = useMutation({
    mutationFn: () => api.syncConsensusSnapshots({ earnings: [] }),
    onSuccess: (r) => {
      setNotice(`컨센서스 동기화: 일정 ${r.scanned}건 중 새 개정 ${r.stored}건 저장 · 변경 없음 ${r.unchanged}건 · 실제치 보유 ${r.withActual}건`);
      void queryClient.invalidateQueries({ queryKey: ["consensus"] });
      void queryClient.invalidateQueries({ queryKey: ["policyLiquidity"] });
    },
    onError: () => setNotice("컨센서스 동기화에 실패했습니다."),
  });
  const d = consensus.data;
  return (
    <section>
      <SectionTitle right={
        <button type="button" className={btnCls} disabled={sync.isPending}
          onClick={() => sync.mutate()}>
          {sync.isPending ? "동기화 중…" : "컨센서스 동기화"}
        </button>
      }>
        컨센서스와 옵션체인 (부분 도입)
      </SectionTitle>
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        Finnhub 본격 컨센서스는 유료라, 무료 실적 일정의 EPS·매출 예상과
        실제치만 정규화합니다. 핵심급 종목은 무료 한도 안에서 순환 조회하고,
        실적 일정은 회사 IR 확정 일정과 구분되는 벤더 일정입니다. 옵션체인은
        검증된 무료 공식 소스가 없어 합성하지 않습니다.
      </p>
      <Notice text={notice} />
      {d && (
        <p className="mt-2 text-[12px] leading-relaxed text-[var(--dim)]">
          핵심급 순환: 요청 {fmtNumber(d.coverage.coreRequested, 0)}/
          {fmtNumber(d.coverage.coreTotal, 0)}종목 · 일정 확인{" "}
          {fmtNumber(d.coverage.coreSeen, 0)}종목 · 스냅샷 보유{" "}
          {fmtNumber(d.coverage.coreWithSnapshot, 0)}종목 · 전체 스냅샷{" "}
          {fmtNumber(d.coverage.snapshots, 0)}건 (개정{" "}
          {fmtNumber(d.coverage.revisions, 0)}건)
          {d.coverage.lastSyncAt
            ? ` · 마지막 동기화 ${fmtKst(d.coverage.lastSyncAt)} KST` : ""}
        </p>
      )}
      <div className="mt-3 w-36">
        <label className={labelCls} htmlFor="cons-symbol">종목 필터</label>
        <input id="cons-symbol" {...FIELDS.getConsensus.symbol} className={inputCls} value={symbol}
          placeholder="전체"
          onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
      </div>
      {d && d.items.length === 0 && (
        <div className="mt-3">
          <EmptyState>
            저장된 컨센서스가 없습니다. 컨센서스 동기화를 눌러 실적 일정의 예상치를 가져오세요.
          </EmptyState>
        </div>
      )}
      {d && d.items.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-[13px]">
            <thead>
              <tr className="border-y border-[var(--border-strong)] text-[12px] text-[var(--dim)]">
                <th className="px-2 py-1.5 text-left font-bold">종목 · 발표일</th>
                <th className={thCls}>EPS 예상</th>
                <th className={thCls}>매출 예상</th>
                <th className={thCls}>EPS 실제</th>
                <th className={thCls}>서프라이즈</th>
                <th className={thCls}>선행 P/E 근사</th>
              </tr>
            </thead>
            <tbody>
              {d.items.map((item) => (
                <tr key={`${item.symbol}-${item.reportDate}`}
                  className="border-b border-[var(--border)]">
                  <td className="px-2 py-1.5">
                    <span className="font-mono font-black">{item.symbol}</span>{" "}
                    <span className="font-mono text-[12px] text-[var(--dim)]">
                      {item.reportDate ?? "—"}
                    </span>
                    <span className="block text-[11px] text-[var(--dim)]">
                      기준 {fmtKst(item.asOf)} KST
                      {item.revisions > 1 ? ` · 개정 ${item.revisions}회` : ""}
                    </span>
                  </td>
                  <td className={tdCls}>{num(item.epsEstimate, 2)}</td>
                  <td className={tdCls}>
                    {item.revenueEstimate === null
                      ? "—" : `$${fmtNumber(item.revenueEstimate / 1e9, 2)}B`}
                  </td>
                  <td className={tdCls}>{num(item.epsActual, 2)}</td>
                  <td className={tdCls}>
                    {item.surprise === null ? "—" : (
                      <>
                        <Signed value={item.surprise} suffix="" />
                        {item.surprisePct !== null && (
                          <span className="block text-[11px]">
                            <Signed value={item.surprisePct} />
                          </span>
                        )}
                      </>
                    )}
                  </td>
                  <td className={tdCls}>{num(item.forwardPe, 1, "배")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {d && d.history.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-black">개정 이력</h3>
          <ul className="mt-2 space-y-1 text-[13px]">
            {d.history.map((h) => (
              <li key={`${h.symbol}-${h.reportDate}-${h.asOf}`}
                className="flex flex-wrap gap-x-3 border-b border-[var(--border)] py-1">
                <span className="font-mono font-bold">{h.symbol}</span>
                <span className="font-mono text-[var(--dim)]">{h.reportDate ?? "—"}</span>
                <span className="tnum font-mono">EPS 예상 {num(h.epsEstimate, 2)}</span>
                <span className="tnum font-mono">
                  매출 예상 {h.revenueEstimate === null ? "—" : `$${fmtNumber(h.revenueEstimate / 1e9, 2)}B`}
                </span>
                <span className="tnum font-mono">EPS 실제 {num(h.epsActual, 2)}</span>
                <span className="text-[var(--dim)]">기준 {fmtKst(h.asOf)} KST</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {d && <Notes notes={[d.noteKo]} />}
      {options.data && (
        <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
          <h3 className="text-sm font-black">옵션체인 상태</h3>
          <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
            {options.data.noteKo}
          </p>
          {options.data.snapshots.length > 0 && (
            <ul className="mt-2 space-y-1 text-[13px]">
              {options.data.snapshots.map((s) => (
                <li key={`${s.symbol}-${s.expiry}-${s.fetchedAt}`}>
                  {s.symbol} 만기 {s.expiry} · 기초자산 {usd(s.underlyingPrice)} · {s.source}
                  {" "}· 수집 {fmtKst(s.fetchedAt)} KST
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------ workspace
const PANEL_DEFS: { key: string; labelKo: string }[] = [
  { key: "adjusted", labelKo: "조정종가·총수익률" },
  { key: "ledger", labelKo: "포트폴리오 원장" },
  { key: "policy", labelKo: "정책·유동성·입찰" },
  { key: "news", labelKo: "티커 태깅 뉴스" },
  { key: "quarantine", labelKo: "격리 검토 큐" },
  { key: "sec", labelKo: "SEC 공시 스트림" },
  { key: "consensus", labelKo: "컨센서스·옵션" },
];

function renderPanel(key: string): ReactNode {
  switch (key) {
    case "adjusted": return <AdjustedPanel />;
    case "ledger": return <LedgerPanel />;
    case "policy": return <PolicyPanel />;
    case "news": return <TickerNewsPanel />;
    case "quarantine": return <QuarantinePanel />;
    case "sec": return <SecStreamPanel />;
    case "consensus": return <ConsensusPanel />;
    default: return null;
  }
}

export function WorkspaceScreen() {
  const queryClient = useQueryClient();
  const { notice, setNotice } = useNotice();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<{ key: string; width: "half" | "full" }[] | null>(null);
  const [exportDataset, setExportDataset] = useState<
    "portfolio" | "quarantine" | "sec-stream" | "auctions" | "adjusted" | "news-tags"
  >("portfolio");
  const [exportFormat, setExportFormat] = useState<"csv" | "json">("csv");
  const [exportSymbol, setExportSymbol] = useState("SPY");
  const layout = useQuery({
    queryKey: ["workspaceLayout"],
    queryFn: () => api.getWorkspaceLayout({}),
  });
  const save = useMutation({
    mutationFn: (panels: { key: string; width: "half" | "full" }[]) =>
      api.setWorkspaceLayout({ panels, baseVersion: layout.data?.version ?? null }),
    onSuccess: (r) => {
      setNotice(r.messageKo);
      setEditing(false);
      setDraft(null);
      void queryClient.invalidateQueries({ queryKey: ["workspaceLayout"] });
    },
    onError: (e) => {
      // P1-4 stale-version rejection: reload the newest layout.
      void queryClient.invalidateQueries({ queryKey: ["workspaceLayout"] });
      setNotice(e instanceof Error ? e.message : "레이아웃을 저장하지 못했습니다.");
    },
  });
  const exportMutation = useMutation({
    mutationFn: () => api.exportData({
      dataset: exportDataset, format: exportFormat, symbol: exportSymbol,
    }),
    onSuccess: (r) => {
      const blob = new Blob([r.content], { type: r.mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = r.filename;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`${r.filename} (${r.rows.toLocaleString()}행) 내보냈습니다.`);
    },
    onError: () => setNotice("내보내기에 실패했습니다."),
  });
  const panels = draft ?? layout.data?.panels ?? [];
  const move = (index: number, delta: number) => {
    const next = [...panels];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    const [item] = next.splice(index, 1);
    if (item) next.splice(target, 0, item);
    setDraft(next);
  };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={btnCls}
          aria-pressed={editing}
          onClick={() => {
            setEditing(!editing);
            setDraft(editing ? null : [...panels]);
          }}>
          {editing ? "편집 닫기" : "레이아웃 편집"}
        </button>
        {editing && (
          <button type="button" className={btnCls} disabled={save.isPending}
            onClick={() => save.mutate(panels)}>
            레이아웃 저장
          </button>
        )}
        <span className="text-[12px] text-[var(--dim)]">
          패널 순서·너비를 저장합니다. 모바일에서는 세로로 쌓입니다.
        </span>
      </div>
      <Notice text={notice} />
      {editing && (
        <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
          <ul className="space-y-1.5">
            {panels.map((panel, i) => (
              <li key={panel.key}
                className="flex flex-wrap items-center gap-1.5 text-[13px]">
                <span className="min-w-36 font-bold">
                  {PANEL_DEFS.find((p) => p.key === panel.key)?.labelKo ?? panel.key}
                </span>
                <button type="button" className={btnCls}
                  aria-label={`${panel.key} 패널 위로`} onClick={() => move(i, -1)}>
                  위로
                </button>
                <button type="button" className={btnCls}
                  aria-label={`${panel.key} 패널 아래로`} onClick={() => move(i, 1)}>
                  아래로
                </button>
                <button type="button" className={btnCls}
                  aria-label={`${panel.key} 패널 너비 전환`}
                  onClick={() => setDraft(panels.map((p, j) =>
                    j === i
                      ? { ...p, width: p.width === "full" ? "half" as const : "full" as const }
                      : p))}>
                  {panel.width === "full" ? "전체 너비" : "절반 너비"}
                </button>
                <button type="button" className={btnCls}
                  aria-label={`${panel.key} 패널 제거`}
                  onClick={() => setDraft(panels.filter((_, j) => j !== i))}>
                  제거
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {PANEL_DEFS.filter((def) => !panels.some((p) => p.key === def.key))
              .map((def) => (
                <button key={def.key} type="button" className={btnCls}
                  onClick={() => setDraft([...panels, { key: def.key, width: "half" }])}>
                  + {def.labelKo}
                </button>
              ))}
          </div>
        </div>
      )}

      <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <h3 className="text-sm font-black">데이터 내보내기</h3>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <div className="w-44">
            <label className={labelCls} htmlFor="export-dataset">데이터셋</label>
            <select id="export-dataset" className={inputCls} value={exportDataset}
              onChange={(e) => setExportDataset(e.target.value as typeof exportDataset)}>
              <option value="portfolio">포트폴리오 원장</option>
              <option value="quarantine">격리 검토 큐</option>
              <option value="sec-stream">SEC 공시 스트림</option>
              <option value="auctions">국채 입찰 결과</option>
              <option value="adjusted">조정종가 (종목별)</option>
              <option value="news-tags">뉴스 티커 태그</option>
            </select>
          </div>
          {exportDataset === "adjusted" && (
            <div className="w-28">
              <label className={labelCls} htmlFor="export-symbol">종목</label>
              <input id="export-symbol" {...FIELDS.exportData.symbol} className={inputCls} value={exportSymbol}
                onChange={(e) => setExportSymbol(e.target.value.toUpperCase())} />
            </div>
          )}
          <div className="flex gap-1.5">
            <Chip label="CSV" active={exportFormat === "csv"}
              onClick={() => setExportFormat("csv")} />
            <Chip label="JSON" active={exportFormat === "json"}
              onClick={() => setExportFormat("json")} />
          </div>
          <button type="button" className={btnCls} disabled={exportMutation.isPending}
            onClick={() => exportMutation.mutate()}>
            {exportMutation.isPending ? "생성 중…" : "내보내기"}
          </button>
        </div>
      </div>

      {layout.isPending && <p className="py-6 text-sm text-[var(--dim)]">워크스페이스를 불러오는 중입니다…</p>}
      <div className="mt-2 grid grid-cols-1 gap-x-6 lg:grid-cols-2">
        {panels.map((panel) => (
          <div key={panel.key}
            className={`min-w-0 border-t border-[var(--border-strong)] pt-2 ${panel.width === "full" ? "lg:col-span-2" : ""}`}>
            {renderPanel(panel.key)}
          </div>
        ))}
      </div>
      {panels.length === 0 && !layout.isPending && (
        <EmptyState>표시할 패널이 없습니다. 레이아웃 편집에서 패널을 추가하세요.</EmptyState>
      )}
    </div>
  );
}
