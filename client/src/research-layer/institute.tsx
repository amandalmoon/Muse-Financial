// Institutional Research Engine screen: methodology survey, data audit,
// five quantitative studies, statistical validation, hypothesis and
// forecast ledgers. Every figure is computed server-side from stored rows.

import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { fmtKstFull } from "../lib";
import { EmptyState, MultiSeriesChart, SectionTitle } from "../components";
import { MarketImpact } from "../impact";
import { IntelligenceSection } from "./intelligence";
import { AgentView } from "./agent";

const FIELDS = actionFields<typeof Actions>();

type Workspace = ApiResponse<typeof api, "getInstituteWorkspace">;
type Study = Workspace["workspace"]["studies"][number];

type Section = "overview" | "studies" | "methods" | "audit" | "datasets" | "ledger" | "audit-intel" | "discovery" | "agent" | "benchmark";
const SECTIONS: { id: Section; label: string }[] = [
  { id: "overview", label: "개요·검증" },
  { id: "studies", label: "연구 과제 A~E" },
  { id: "methods", label: "기관 방법론" },
  { id: "audit", label: "데이터 전수 감사" },
  { id: "datasets", label: "연구 데이터 확장" },
  { id: "ledger", label: "가설·전망 관리" },
  { id: "audit-intel", label: "연구 감사·동역학" },
  { id: "discovery", label: "자율 발견·실패 기억" },
  { id: "agent", label: "자율 연구 에이전트" },
  { id: "benchmark", label: "벤치마크 A~E" },
];


function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "ok" | "bad" }) {
  const cls = tone === "ok"
    ? "bg-[var(--ok-bg)] text-[var(--ok)]"
    : tone === "bad"
      ? "bg-[var(--bad-bg)] text-[var(--bad)]"
      : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return <span className={`inline-block px-2 py-0.5 text-[12px] font-bold ${cls}`}>{children}</span>;
}

function DataTable({ title, columns, rows, note }: {
  title: string; columns: string[]; rows: string[][]; note?: string;
}) {
  return (
    <div className="mt-4">
      <h4 className="text-sm font-bold">{title}</h4>
      <div className="mt-2 overflow-x-auto border border-[var(--border)]">
        <table className="w-full min-w-[640px] border-collapse text-[13px]">
          <thead>
            <tr className="bg-[var(--surface-alt)] text-left">
              {columns.map((c) => (
                <th key={c} className="border-b border-[var(--border-strong)] px-2.5 py-2 font-bold">{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className={i % 2 ? "bg-[var(--surface)]" : ""}>
                {row.map((cell, j) => (
                  <td key={j} className={`border-b border-[var(--border)] px-2.5 py-2 align-top leading-relaxed ${j === 0 ? "font-semibold" : "tnum"}`}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {note && <p className="meta-text mt-1.5">{note}</p>}
    </div>
  );
}

function StudyView({ study }: { study: Study }) {
  return (
    <article className="mt-6 border-t-2 border-[var(--text)] pt-4">
      <p className="eyebrow">{study.code}</p>
      <h3 className="headline mt-1 text-xl font-black leading-tight">{study.title}</h3>
      <p className="mt-2 text-[15px] font-semibold leading-relaxed">{study.question}</p>
      <p className="mt-2 border-l-[3px] border-[var(--bronze)] bg-[var(--surface)] px-3 py-2.5 text-sm leading-relaxed">
        <span className="font-bold">검증 가능한 결과 · </span>{study.verdict}
      </p>
      <p className="meta-text mt-2">표본: {study.sample}</p>
      <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]"><span className="font-bold text-[var(--text)]">방법 · </span>{study.method}</p>
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
        {study.findings.map((f) => <li key={f}>{f}</li>)}
      </ul>
      <MarketImpact
        title={`${study.code} 연구 결과가 시장에 의미하는 바`}
        items={[
          {
            label: "적용 경로",
            text: `이 결과는 표본(${study.sample}) 안에서 확인된 관계입니다. 시장에 적용하려면 그 관계가 할인율·이익 기대·위험 프리미엄·유동성 중 어느 경로로 전달되는지를 특정해야 하며, 경로가 특정되지 않은 통계적 관계만으로 포지션을 정하면 표본 밖 국면에서 깨질 수 있습니다. 관계가 표본 밖에서도 유지된다면, 같은 조건이 다시 나타날 때 시장 반응의 방향과 크기를 가늠하는 기준이 됩니다.`,
          },
          study.limitations.length > 0 || study.missingInputs.length > 0
            ? {
                label: "반대 시나리오·한계",
                text: `${study.limitations[0] ?? ""}${study.missingInputs.length > 0 ? ` 부족 입력(${study.missingInputs.join(", ")})이 채워지면 결론이 바뀔 수 있습니다.` : ""} 한계가 해소되기 전에는 이 결과를 확정된 시장 법칙이 아니라 조건부 가설로 취급해야 합니다.`,
              }
            : null,
          study.diagnostics.length > 0
            ? {
                label: `통계 진단 ${study.diagnostics.length}건`,
                text: "진단에서 문제가 지적된 항목이 있으면 효과 크기를 그대로 시장에 외삽하지 말고, 진단이 통과한 범위 안에서만 해석해야 합니다. 아래 진단 세부와 함께 읽으세요.",
              }
            : null,
        ]}
      />
      {study.charts.map((chart) => (
        <div key={chart.title} className="mt-4">
          <MultiSeriesChart
            title={chart.title}
            unitLabel={chart.unit}
            rows={chart.rows}
            series={chart.series.map((s) => ({ ...s, color: "", axis: "left" as const }))}
            note={chart.note}
          />
        </div>
      ))}
      {study.tables.map((table) => (
        <DataTable key={table.title} {...table} />
      ))}
      <div className="mt-4 grid gap-x-10 gap-y-4 lg:grid-cols-2">
        <div>
          <SectionTitle>통계 진단</SectionTitle>
          <ul className="mt-2 space-y-2 text-sm leading-relaxed">
            {study.diagnostics.map((d) => (
              <li key={d.check}>
                <span className="font-bold">{d.check}</span>{" "}
                <Badge>{d.result}</Badge>
                <span className="mt-0.5 block text-[var(--dim)]">{d.detail}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <SectionTitle>한계와 부족한 입력</SectionTitle>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
            {study.limitations.map((l) => <li key={l}>{l}</li>)}
            {study.missingInputs.map((m) => <li key={m}>부족 입력: {m}</li>)}
          </ul>
          <p className="meta-text mt-3">
            선행연구:{" "}
            {study.priorResearch.map((r, i) => (
              <span key={r.url}>
                {i > 0 && " · "}
                <a href={r.url} target="_blank" rel="noreferrer" className="font-semibold text-[var(--accent)] underline underline-offset-2">
                  {r.label}
                </a>
              </span>
            ))}
          </p>
        </div>
      </div>
    </article>
  );
}

const inputClass = "mt-1 w-full border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm";
const labelClass = "block text-[13px] font-bold";

function Ledger({ data, setNotice }: { data: Workspace; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["instituteWorkspace"] });
  const [hypForm, setHypForm] = useState({ study: "", question: "", priorResearch: "", mechanism: "", requiredData: "", method: "", competing: "" });
  const [fcForm, setFcForm] = useState({ hypothesisId: "", targetLabel: "", targetSeries: "", horizonDate: "", predictedValue: "", unit: "", basis: "", vintageNote: "" });
  const [actualForm, setActualForm] = useState<Record<number, { value: string; date: string }>>({});
  const [formError, setFormError] = useState("");

  const addHypothesis = useMutation({
    mutationFn: () => api.addHypothesis(hypForm),
    onSuccess: (r) => { invalidate(); setNotice(`가설 ${r.id}를 등록했습니다.`); setHypForm({ study: "", question: "", priorResearch: "", mechanism: "", requiredData: "", method: "", competing: "" }); },
    onError: (e) => setNotice(`가설 등록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const updateHypothesis = useMutation({
    mutationFn: (args: { id: string; status: "testing" | "supported" | "rejected" | "inconclusive" }) =>
      api.updateHypothesis(args),
    onSuccess: () => { invalidate(); setNotice("가설 상태를 기록했습니다."); },
    onError: (e) => setNotice(`가설 상태 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const addForecast = useMutation({
    mutationFn: () => api.addForecast({
      hypothesisId: fcForm.hypothesisId || undefined,
      targetLabel: fcForm.targetLabel,
      targetSeries: fcForm.targetSeries || undefined,
      horizonDate: fcForm.horizonDate,
      predictedValue: Number(fcForm.predictedValue),
      unit: fcForm.unit, basis: fcForm.basis, vintageNote: fcForm.vintageNote,
    }),
    onSuccess: () => { invalidate(); setNotice("전망을 원장에 고정했습니다. 예측값은 이후 수정할 수 없습니다."); },
    onError: (e) => setNotice(`전망 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const recordActual = useMutation({
    mutationFn: (args: { id: number; actualValue: number; actualDate: string }) =>
      api.recordForecastActual(args),
    onSuccess: (r) => { invalidate(); setNotice(`실제값을 기록했습니다. 오차(실제−예측) ${r.error.toFixed(3)}.`); },
    onError: (e) => setNotice(`실제값 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });

  const submitHypothesis = (e: FormEvent) => {
    e.preventDefault();
    if (Object.values(hypForm).some((v) => !v.trim())) { setFormError("가설의 모든 항목을 입력하세요."); return; }
    setFormError("");
    addHypothesis.mutate();
  };
  const submitForecast = (e: FormEvent) => {
    e.preventDefault();
    if (!fcForm.targetLabel.trim() || !fcForm.horizonDate || !fcForm.predictedValue.trim()
      || !Number.isFinite(Number(fcForm.predictedValue)) || !fcForm.unit.trim()
      || !fcForm.basis.trim() || !fcForm.vintageNote.trim()) {
      setFormError("전망 대상·기간·예측값·단위·근거·데이터 빈티지를 모두 입력하세요.");
      return;
    }
    setFormError("");
    addForecast.mutate();
  };

  const statusLabel: Record<string, string> = {
    testing: "검증 중", supported: "지지됨", rejected: "기각됨", inconclusive: "결론 보류",
  };
  const summary = data.forecastSummary;

  return (
    <div className="mt-4">
      <SectionTitle>가설 원장</SectionTitle>
      <div className="mt-3 space-y-3">
        {data.hypotheses.map((h) => (
          <article key={h.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[13px] font-bold">{h.id}</span>
              <Badge>연구 {h.study}</Badge>
              <Badge tone={h.status === "supported" ? "ok" : h.status === "rejected" ? "bad" : "neutral"}>
                {statusLabel[h.status] ?? h.status}
              </Badge>
            </div>
            <h4 className="mt-2 text-[15px] font-bold leading-relaxed">{h.question}</h4>
            <dl className="mt-2 grid gap-x-8 gap-y-1.5 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*]:min-w-0 lg:grid-cols-2">
              <div><dt className="font-bold">선행연구</dt><dd className="text-[var(--dim)]">{h.priorResearch}</dd></div>
              <div><dt className="font-bold">메커니즘</dt><dd className="text-[var(--dim)]">{h.mechanism}</dd></div>
              <div><dt className="font-bold">필요 데이터</dt><dd className="text-[var(--dim)]">{h.requiredData}</dd></div>
              <div><dt className="font-bold">검증 방법</dt><dd className="text-[var(--dim)]">{h.method}</dd></div>
              <div><dt className="font-bold">경쟁 가설</dt><dd className="text-[var(--dim)]">{h.competing}</dd></div>
              <div><dt className="font-bold">계산 결과</dt><dd className="text-[var(--dim)]">{h.result ?? "아직 없음"}</dd></div>
              <div><dt className="font-bold">반대 증거·진단</dt><dd className="text-[var(--dim)]">{h.counterEvidence ?? "아직 없음"}</dd></div>
              <div><dt className="font-bold">불확실성</dt><dd className="text-[var(--dim)]">{h.uncertainty ?? "아직 없음"}</dd></div>
              {h.failureCause && <div><dt className="font-bold">실패 원인</dt><dd className="text-[var(--dim)]">{h.failureCause}</dd></div>}
            </dl>
            <div className="mt-3 flex flex-wrap gap-1.5" aria-label={`${h.id} 상태 변경`}>
              {(["testing", "supported", "rejected", "inconclusive"] as const).map((status) => (
                <button
                  key={status} type="button" disabled={updateHypothesis.isPending || h.status === status}
                  onClick={() => updateHypothesis.mutate({ id: h.id, status })}
                  className="border border-[var(--border-strong)] px-3 py-1.5 text-[13px] font-semibold disabled:opacity-40"
                >
                  {statusLabel[status]}
                </button>
              ))}
            </div>
          </article>
        ))}
      </div>

      <form onSubmit={submitHypothesis} className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
        <h4 className="text-sm font-bold">새 가설 등록</h4>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={labelClass}>연구 구분 (예: F)
            <input aria-label="연구 구분" className={inputClass} value={hypForm.study}
              onChange={(e) => setHypForm({ ...hypForm, study: e.target.value })} {...FIELDS.addHypothesis.study} />
          </label>
          <label className={labelClass}>연구 질문
            <input aria-label="연구 질문" className={inputClass} value={hypForm.question}
              onChange={(e) => setHypForm({ ...hypForm, question: e.target.value })} {...FIELDS.addHypothesis.question} />
          </label>
          {([
            ["priorResearch", "선행연구"], ["mechanism", "경제적 메커니즘"],
            ["requiredData", "검증에 필요한 데이터"], ["method", "검증 방법"], ["competing", "경쟁 가설"],
          ] as const).map(([key, label]) => (
            <label key={key} className={labelClass}>{label}
              <input aria-label={label} className={inputClass} value={hypForm[key]}
                onChange={(e) => setHypForm({ ...hypForm, [key]: e.target.value })} {...FIELDS.addHypothesis[key]} />
            </label>
          ))}
        </div>
        <button type="submit" disabled={addHypothesis.isPending}
          className="mt-4 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
          {addHypothesis.isPending ? "등록 중…" : "가설 등록"}
        </button>
      </form>

      <div className="mt-8">
        <SectionTitle>전망 원장 (수정 불가)</SectionTitle>
        <p className="meta-text mt-1">
          전체 {summary.total}건 · 평가 완료 {summary.evaluated}건
          {summary.evaluated > 0 && ` · MAE ${summary.mae?.toFixed(3)} · RMSE ${summary.rmse?.toFixed(3)} · 편향 ${summary.bias?.toFixed(3)}`}
          . 예측값·생성 시각·데이터 빈티지는 고정되며 실제값은 한 번만 기록할 수 있습니다.
        </p>
        {summary.evaluated > 0 && summary.bias !== null && summary.mae !== null && (
          <MarketImpact
            title="전망 평가 결과의 시장 영향"
            items={[
              {
                label: `편향 ${summary.bias >= 0 ? "+" : ""}${summary.bias.toFixed(3)} · MAE ${summary.mae.toFixed(3)} (평가 ${summary.evaluated}건)`,
                text: summary.bias > 0
                  ? "실제값이 예측보다 높게 나온 경향(과소 예측)이 있습니다. 이런 전망을 시장 판단에 쓰면 금리·이익 기대를 실제보다 낮게 잡을 수 있어, 편향만큼 보정하거나 전망의 가중치를 낮춰야 합니다."
                  : summary.bias < 0
                    ? "실제값이 예측보다 낮게 나온 경향(과대 예측)이 있습니다. 이런 전망을 시장 판단에 쓰면 기대를 실제보다 높게 잡아 발표 시점 실망 매물이 커질 수 있어, 편향만큼 보정하거나 가중치를 낮춰야 합니다."
                    : "평균 오차가 0에 가까워 체계적 편향은 보이지 않습니다. 다만 MAE만큼의 개별 오차는 남아 있어 단일 전망에 크게 베팅하는 것은 위험합니다.",
              },
            ]}
            caution="평가 건수가 적으면 편향·MAE 자체가 표본 오차를 포함합니다. 건수가 쌓이기 전에는 전망 품질의 확정 판정이 아니라 잠정 신호로 읽으세요."
          />
        )}
        {summary.total > 0 && summary.evaluated === 0 && (
          <p className="mt-2 bg-[var(--warn-bg)] px-3 py-2 text-[13px] font-bold leading-relaxed text-[var(--warn)]">
            예측 기록됨 · 평가 대기. 실제값이 기록되기 전에는 오차와 실패
            원인을 확정할 수 없습니다.
          </p>
        )}
        {data.forecasts.length === 0 ? (
          <EmptyState>
            예측·평가 루프 미가동 · 아직 사전 기록된 전망이 없습니다.
            가설·경험 기록만으로 평가가 돈 것으로 세지 않으며, 사후 전망은
            만들지 않습니다. 검증 가능한 전망이 생길 때 아래에서 기한 전에
            고정하세요.
          </EmptyState>
        ) : (
          <div className="mt-3 space-y-3">
            {data.forecasts.map((f) => {
              const actual = actualForm[f.id] ?? { value: "", date: "" };
              return (
                <article key={f.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h4 className="text-[15px] font-bold">{f.targetLabel}</h4>
                    {f.hypothesisId && <Badge>{f.hypothesisId}</Badge>}
                    <span className="meta-text">생성 {fmtKstFull(f.createdAt)} 한국 시간 · 대상 {f.horizonDate}</span>
                  </div>
                  <p className="tnum mt-1.5 text-sm">
                    예측 <span className="font-bold">{f.predictedValue.toLocaleString("ko-KR")} {f.unit}</span>
                    {f.actualValue !== null
                      ? <> · 실제 <span className="font-bold">{f.actualValue.toLocaleString("ko-KR")} {f.unit}</span> ({f.actualDate}) · 오차 {(f.error ?? 0) >= 0 ? "+" : ""}{(f.error ?? 0).toFixed(3)}</>
                      : " · 실제값 미기록"}
                  </p>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">근거: {f.basis} · 빈티지: {f.vintageNote}</p>
                  {f.actualValue === null && (
                    <div className="mt-3 flex flex-wrap items-end gap-2">
                      <label className={labelClass}>실제값
                        <input aria-label={`${f.targetLabel} 실제값`} inputMode="decimal" className={`${inputClass} w-36`}
                          value={actual.value}
                          onChange={(e) => setActualForm({ ...actualForm, [f.id]: { ...actual, value: e.target.value } })} />
                      </label>
                      <label className={labelClass}>실제 발표일
                        <input aria-label={`${f.targetLabel} 실제 발표일`} type="date" className={`${inputClass} w-44`}
                          value={actual.date}
                          onChange={(e) => setActualForm({ ...actualForm, [f.id]: { ...actual, date: e.target.value } })} />
                      </label>
                      <button type="button" disabled={recordActual.isPending}
                        onClick={() => {
                          if (!actual.value.trim() || !Number.isFinite(Number(actual.value)) || !actual.date) {
                            setFormError("실제값과 발표일을 입력하세요.");
                            return;
                          }
                          setFormError("");
                          recordActual.mutate({ id: f.id, actualValue: Number(actual.value), actualDate: actual.date });
                        }}
                        className="bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
                        실제값 기록·오차 평가
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        <form onSubmit={submitForecast} className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
          <h4 className="text-sm font-bold">새 전망 고정</h4>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className={labelClass}>전망 대상
              <input aria-label="전망 대상" className={inputClass} value={fcForm.targetLabel}
                onChange={(e) => setFcForm({ ...fcForm, targetLabel: e.target.value })} {...FIELDS.addForecast.targetLabel}
                placeholder="예: 2027년 1분기 실질 GDP 성장률" />
            </label>
            <label className={labelClass}>대상 기간 종료일
              <input aria-label="대상 기간 종료일" type="date" className={inputClass} value={fcForm.horizonDate}
                onChange={(e) => setFcForm({ ...fcForm, horizonDate: e.target.value })} />
            </label>
            <label className={labelClass}>예측값
              <input aria-label="예측값" inputMode="decimal" className={inputClass} value={fcForm.predictedValue}
                onChange={(e) => setFcForm({ ...fcForm, predictedValue: e.target.value })} />
            </label>
            <label className={labelClass}>단위
              <input aria-label="단위" className={inputClass} value={fcForm.unit}
                onChange={(e) => setFcForm({ ...fcForm, unit: e.target.value })} {...FIELDS.addForecast.unit} placeholder="예: % (연율)" />
            </label>
            <label className={labelClass}>연결 가설 ID (선택)
              <input aria-label="연결 가설 ID" className={inputClass} value={fcForm.hypothesisId}
                onChange={(e) => setFcForm({ ...fcForm, hypothesisId: e.target.value })} {...FIELDS.addForecast.hypothesisId} placeholder="예: H-A1" />
            </label>
            <label className={labelClass}>대상 시리즈 (선택)
              <input aria-label="대상 시리즈" className={inputClass} value={fcForm.targetSeries}
                onChange={(e) => setFcForm({ ...fcForm, targetSeries: e.target.value })} {...FIELDS.addForecast.targetSeries} placeholder="예: fred:GDPC1" />
            </label>
            <label className={labelClass}>전망 근거·모형
              <input aria-label="전망 근거" className={inputClass} value={fcForm.basis}
                onChange={(e) => setFcForm({ ...fcForm, basis: e.target.value })} {...FIELDS.addForecast.basis} />
            </label>
            <label className={labelClass}>사용한 데이터 빈티지
              <input aria-label="데이터 빈티지" className={inputClass} value={fcForm.vintageNote}
                onChange={(e) => setFcForm({ ...fcForm, vintageNote: e.target.value })} {...FIELDS.addForecast.vintageNote}
                placeholder="예: 2026-12-13 저장본, 최신 수정치 기준" />
            </label>
          </div>
          <button type="submit" disabled={addForecast.isPending}
            className="mt-4 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {addForecast.isPending ? "고정 중…" : "전망 고정"}
          </button>
        </form>
        {formError && <p className="mt-3 text-sm font-semibold text-[var(--bad)]" role="alert">{formError}</p>}
      </div>
    </div>
  );
}

export function InstituteView({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [section, setSection] = useState<Section>("overview");
  const [studyId, setStudyId] = useState("A");
  const query = useQuery({
    queryKey: ["instituteWorkspace"],
    queryFn: () => api.getInstituteWorkspace({}),
  });
  const run = useMutation({
    mutationFn: () => api.runInstituteEngine({}),
    onSuccess: (result) => {
      queryClient.setQueryData(["instituteWorkspace"], result);
      setNotice("연구 엔진을 현재 저장 데이터로 다시 계산하고 실행 스냅샷을 저장했습니다.");
    },
    onError: (e) => setNotice(`연구 엔진 실행 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}. 기존 스냅샷은 그대로입니다.`),
  });

  if (query.isPending) return <p className="py-12 text-sm text-[var(--dim)]">연구 엔진을 불러오는 중입니다…</p>;
  if (query.isError || !query.data) {
    return (
      <div className="mt-4">
        <EmptyState>
          <p>연구 엔진을 불러오지 못했습니다.</p>
          <button type="button" onClick={() => run.mutate()} disabled={run.isPending}
            className="mt-3 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {run.isPending ? "계산 중…" : "저장 데이터로 엔진 실행"}
          </button>
        </EmptyState>
      </div>
    );
  }
  const data = query.data;
  const ws = data.workspace;
  const study = ws.studies.find((s) => s.id === studyId) ?? ws.studies[0];

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b-2 border-[var(--text)] pb-3">
        <div className="min-w-0">
          <p className="eyebrow">RESEARCH · Institutional Research Engine</p>
          <h2 className="headline mt-1 text-2xl font-black leading-tight">기관 연구 엔진</h2>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            실행 기준일 <span className="nowrap font-mono">{ws.asOf}</span> · 생성{" "}
            <span className="nowrap">{fmtKstFull(ws.generatedAt)} 한국 시간</span> · 모든 통계량은 저장 데이터에서 코드로 계산
          </p>
        </div>
        <button type="button" onClick={() => run.mutate()} disabled={run.isPending}
          className="shrink-0 bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
          {run.isPending ? "계산 중…" : "엔진 다시 실행"}
        </button>
      </div>
      <p className="mt-3 border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-2 text-sm leading-relaxed" role="status">
        <strong>동결 상태</strong> · 연구 층은 신규 확장을 멈추고 기록을 보존합니다. 핵심 모니터(뉴스·시장·지표·정치·기업·일정)와 분리돼 이 화면을 열 때만 불러오며, 엔진 재실행과 실험은 명시적으로 실행할 때만 수행됩니다. 파일럿 누락 셀 등 미측정 항목은 미측정으로 유지됩니다.
      </p>
      {ws.stale && (
        <p className="mt-3 border border-[var(--warn)] bg-[var(--warn-bg)] px-3 py-2 text-sm leading-relaxed" role="status">
          실행 이후 저장 데이터가 바뀌었습니다. 아래 결과는 실행 시점 스냅샷이며, 최신 데이터로 보려면 엔진을 다시 실행하세요.
        </p>
      )}

      <nav aria-label="연구 엔진 메뉴" className="scrollbar-none mt-4 flex gap-x-1 overflow-x-auto border-y border-[var(--border)]">
        {SECTIONS.map((item) => (
          <button key={item.id} type="button" onClick={() => setSection(item.id)}
            aria-current={section === item.id ? "page" : undefined}
            className={section === item.id
              ? "-mb-px shrink-0 border-b-[3px] border-[var(--bronze)] px-3 py-2 text-sm font-bold"
              : "shrink-0 px-3 py-2 text-sm font-medium text-[var(--dim)] hover:text-[var(--text)]"}>
            {item.label}
          </button>
        ))}
      </nav>

      {section === "overview" && (
        <div className="mt-5">
          <SectionTitle>다섯 연구 과제의 검증 가능한 결과</SectionTitle>
          <div className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {ws.headline.map((h) => (
              <div key={h.label} className="py-3">
                <p className="text-sm font-bold">{h.label}</p>
                <p className="mt-1 text-sm leading-relaxed">{h.value}</p>
                <p className="meta-text mt-0.5">{h.detail}</p>
              </div>
            ))}
          </div>
          <div className="mt-6 grid gap-x-10 gap-y-6 lg:grid-cols-2">
            <div>
              <SectionTitle>통계 검증 원칙과 적용 상태</SectionTitle>
              <ul className="mt-3 space-y-2.5 text-sm leading-relaxed">
                {ws.validationChecks.map((v) => (
                  <li key={v.check}>
                    <span className="font-bold">{v.check}</span>{" "}
                    <Badge>{v.status}</Badge>
                    <span className="mt-0.5 block text-[var(--dim)]">{v.detail}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <SectionTitle>보고서 연동</SectionTitle>
              <ul className="mt-3 list-disc space-y-2 pl-5 text-sm leading-relaxed">
                {ws.reportLinkage.map((r) => <li key={r}>{r}</li>)}
              </ul>
              <SectionTitle>데이터 규모</SectionTitle>
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
                {ws.audit.totals.map((t) => (
                  <div key={t.label} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
                    <p className="text-[12px] font-bold text-[var(--dim)]">{t.label}</p>
                    <p className="tnum mt-0.5 text-base font-black">{t.value}</p>
                    <p className="meta-text">{t.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {section === "studies" && study && (
        <div className="mt-4">
          <div className="flex flex-wrap gap-1.5" aria-label="연구 과제 선택">
            {ws.studies.map((s) => (
              <button key={s.id} type="button" onClick={() => setStudyId(s.id)}
                aria-current={study.id === s.id ? "page" : undefined}
                className={study.id === s.id
                  ? "bg-[var(--text)] px-3.5 py-2 text-sm font-bold text-[var(--bg)]"
                  : "border border-[var(--border-strong)] px-3.5 py-2 text-sm font-semibold text-[var(--dim)]"}>
                {s.code} {s.title}
              </button>
            ))}
          </div>
          <StudyView study={study} />
        </div>
      )}

      {section === "methods" && (
        <div className="mt-5">
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            12개 기관의 공개 방법론을 데이터 처리·변수 선택·모형·검증·전망 평가로 분해하고,
            필요 입력과 현재 확보 데이터를 대조했습니다. 보고서 형식을 모방하지 않고 전이 가능한 원칙만 채택합니다.
          </p>
          <div className="mt-4 space-y-2">
            {ws.methodologies.map((m) => (
              <details key={`${m.institution}-${m.model}`} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <summary className="text-[15px] font-bold leading-relaxed">
                  {m.institution} · {m.model}
                  <span className="mt-0.5 block text-sm font-medium text-[var(--dim)]">{m.question}</span>
                </summary>
                <dl className="mt-3 grid gap-x-8 gap-y-2 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*]:min-w-0 lg:grid-cols-2">
                  <div><dt className="font-bold">데이터 처리</dt><dd className="text-[var(--dim)]">{m.dataProcessing}</dd></div>
                  <div><dt className="font-bold">변수 선택</dt><dd className="text-[var(--dim)]">{m.variables}</dd></div>
                  <div><dt className="font-bold">모형</dt><dd className="text-[var(--dim)]">{m.modelForm}</dd></div>
                  <div><dt className="font-bold">통계 검증</dt><dd className="text-[var(--dim)]">{m.validation}</dd></div>
                  <div><dt className="font-bold">전망 평가</dt><dd className="text-[var(--dim)]">{m.forecastEval}</dd></div>
                  <div><dt className="font-bold">필요 입력</dt><dd className="text-[var(--dim)]">{m.requiredInputs}</dd></div>
                  <div><dt className="font-bold">확보 데이터</dt><dd className="text-[var(--dim)]">{m.have}</dd></div>
                  <div><dt className="font-bold">미확보</dt><dd className="text-[var(--dim)]">{m.missing}</dd></div>
                  <div className="lg:col-span-2"><dt className="font-bold">채택 원칙</dt><dd>{m.adopt}</dd></div>
                </dl>
                <p className="meta-text mt-3">
                  출처: <a href={m.sourceUrl} target="_blank" rel="noreferrer"
                    className="font-semibold text-[var(--accent)] underline underline-offset-2">{m.sourceUrl}</a>
                </p>
              </details>
            ))}
          </div>
        </div>
      )}

      {section === "audit" && (
        <div className="mt-5">
          <DataTable title="제공처별 저장 범위" columns={["제공처", "시리즈", "관측 건수", "최초 관측", "최신 관측"]}
            rows={ws.audit.providerRows}
            note="관측 기간은 저장 행 기준. 원자료 범위와의 대조는 출처·설정의 커버리지 감사가 담당한다." />
          <DataTable title="수집 횟수와 API 호출량 분리 (실측 로그 vs 추정 선언값)"
            columns={["구분", "횟수", "성공/추정", "최근/작업", "기준"]}
            rows={ws.audit.callRows}
            note="실측은 provider_logs에 기록된 시도 행 수, 추정은 작업별 선언 호출량의 합산이다. 둘을 같은 값으로 제시하지 않는다. 커넥터 경유 수집은 배치 단위로 기록되므로 실제 HTTP 호출 수와 다를 수 있다." />
          <DataTable title="빈티지 보유 시리즈" columns={["시리즈", "빈티지 행", "관측 기간 수"]}
            rows={ws.audit.vintageRows}
            note="ALFRED 실시간 구간 기준. 최초 발표값과 수정값을 구분해 당시 공개 데이터로 연구할 수 있는 범위다." />
          <div className="mt-6 grid gap-x-10 gap-y-4 lg:grid-cols-2">
            <div>
              <SectionTitle>분석에 필요하나 미확보</SectionTitle>
              <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
                {ws.audit.missingNeeded.map((m) => <li key={m}>{m}</li>)}
              </ul>
            </div>
            <div>
              <SectionTitle>화면 표시만 하고 분석 엔진이 쓰지 않는 시리즈 ({ws.audit.unusedSeries.length}개)</SectionTitle>
              <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">{ws.audit.unusedSeries.join(" · ")}</p>
            </div>
          </div>
          <DataTable title="데이터 활용 매트릭스 (전 시리즈)"
            columns={["시리즈 ID", "지표", "빈도", "단위", "저장 기간", "관측 수", "월별 결측률", "발표일 기록", "활용처"]}
            rows={ws.audit.utilizationRows}
            note="결측률은 월별 시리즈만 달력 기준 기대 관측 수와 비교한 값이다. 발표일 기록은 releaseDate가 있는 관측 비율이며, 없으면 발표 시점을 추정하지 않는다." />
        </div>
      )}

      {section === "datasets" && (
        <div className="mt-5">
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            공개 데이터셋의 접근 가능성·범위·이용 조건·비용·용량을 확인했습니다.
            기존 데이터와 중복되는 항목을 제거하고 새 정보를 제공하는 순서로 우선순위를 정했습니다.
            수집 실행은 별도 승인 후 진행합니다.
          </p>
          <div className="mt-4 space-y-2">
            {ws.datasets.map((d) => (
              <details key={d.name} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <summary className="text-[15px] font-bold leading-relaxed">
                  {d.name}
                  <span className="mt-0.5 block text-sm font-medium text-[var(--dim)]">{d.priority} · {d.status}</span>
                </summary>
                <dl className="mt-3 grid gap-x-8 gap-y-2 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*]:min-w-0 lg:grid-cols-2">
                  <div><dt className="font-bold">접근</dt><dd className="text-[var(--dim)]">{d.access}</dd></div>
                  <div><dt className="font-bold">범위</dt><dd className="text-[var(--dim)]">{d.range}</dd></div>
                  <div><dt className="font-bold">이용 조건·비용</dt><dd className="text-[var(--dim)]">{d.terms} · {d.cost}</dd></div>
                  <div><dt className="font-bold">용량</dt><dd className="text-[var(--dim)]">{d.size}</dd></div>
                  <div><dt className="font-bold">기존 데이터와 중복</dt><dd className="text-[var(--dim)]">{d.overlap}</dd></div>
                  <div><dt className="font-bold">새 정보</dt><dd>{d.newInfo}</dd></div>
                </dl>
                <p className="meta-text mt-3">
                  출처: <a href={d.sourceUrl} target="_blank" rel="noreferrer"
                    className="font-semibold text-[var(--accent)] underline underline-offset-2">{d.sourceUrl}</a>
                </p>
              </details>
            ))}
          </div>
          <div className="mt-6">
            <SectionTitle>데이터 갭으로 관리하는 항목</SectionTitle>
            <DataTable title="공개 자료로 충분히 확보하기 어려운 데이터"
              columns={["항목", "확보가 어려운 이유", "현재 대체 방법"]}
              rows={ws.dataGaps.map((g) => [g.name, g.reason, g.workaround])} />
          </div>
        </div>
      )}

      {section === "ledger" && <Ledger data={data} setNotice={setNotice} />}
      {(section === "audit-intel" || section === "discovery" || section === "benchmark") && (
        <IntelligenceSection section={section} setNotice={setNotice} />
      )}
      {section === "agent" && <AgentView setNotice={setNotice} />}
    </div>
  );
}
