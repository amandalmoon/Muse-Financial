// Research Intelligence screens: independent audit, autonomous discovery,
// experience/failure memory, and the A–E benchmark with ablation summary.
// All figures are computed server-side from stored data; benchmark scores
// come only from recorded runs.

import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { fmtKstFull } from "../lib";
import { EmptyState, SectionTitle } from "../components";
import { EmpiricalSection } from "./empirical";

const FIELDS = actionFields<typeof Actions>();
type Workspace = ApiResponse<typeof api, "getIntelligenceWorkspace">;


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

const inputClass = "mt-1 w-full border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm";
const labelClass = "block text-[13px] font-bold";

const KIND_LABELS: Record<string, string> = {
  success_method: "성공 방법론", failed_model: "실패 모형",
  refuted_hypothesis: "반증 가설", data_limit: "데이터 한계",
  calc_error: "계산 오류", correction: "수정 이력",
};
const CONF_LABELS: Record<string, string> = {
  single_case: "단일 사례", repeated: "반복 검증", counterexample_checked: "반례 탐색 완료",
};
const STATUS_LABELS: Record<string, string> = {
  discovered: "발견됨", testing: "검증 중", supported: "지지됨",
  rejected: "기각됨", inconclusive: "결론 보류",
};

function useWorkspace() {
  return useQuery({
    queryKey: ["intelligenceWorkspace"],
    queryFn: () => api.getIntelligenceWorkspace({}),
  });
}

function AuditView({ data, setNotice }: { data: Workspace; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const payload = data.payload;
  const run = useMutation({
    mutationFn: () => api.runIntelligenceAudit({}),
    onSuccess: (result) => {
      queryClient.setQueryData(["intelligenceWorkspace"], result);
      setNotice("독립 감사와 자율 발견을 현재 저장 데이터로 다시 계산했습니다.");
    },
    onError: (e) => setNotice(`감사 실행 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}. 기존 스냅샷은 그대로입니다.`),
  });
  return (
    <div className="mt-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <SectionTitle>기존 연구 독립 감사</SectionTitle>
          <p className="meta-text mt-1">
            실행 기준일 <span className="nowrap font-mono">{payload.asOf}</span> · 생성{" "}
            <span className="nowrap">{fmtKstFull(payload.generatedAt)} 한국 시간</span>
            {payload.stale && " · 실행 이후 데이터가 바뀌어 오래된 스냅샷입니다"}
          </p>
        </div>
        <button type="button" onClick={() => run.mutate()} disabled={run.isPending}
          className="shrink-0 bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
          {run.isPending ? "감사 중…" : "감사 다시 실행"}
        </button>
      </div>
      <ul className="mt-3 space-y-2 border-y border-[var(--border)] py-3 text-sm leading-relaxed">
        {payload.headline.map((h) => <li key={h}>{h}</li>)}
      </ul>

      <div className="mt-4 space-y-3">
        {payload.auditRows.map((row) => (
          <article key={`${row.study}-${row.item}`} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-bold">{row.study} · {row.item}</span>
              <Badge tone={row.verdict.startsWith("일치") || row.verdict === "검증됨" ? "ok" : "bad"}>{row.verdict}</Badge>
            </div>
            <dl className="mt-2 grid gap-x-8 gap-y-1.5 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*]:min-w-0 lg:grid-cols-2">
              <div><dt className="font-bold">수학적 정의</dt><dd className="text-[var(--dim)]">{row.definition}</dd></div>
              <div><dt className="font-bold">표본</dt><dd className="text-[var(--dim)]">{row.sample}</dd></div>
              <div><dt className="font-bold">기존 결과</dt><dd>{row.original}</dd></div>
              <div><dt className="font-bold">독립 재계산</dt><dd>{row.independent}</dd></div>
              <div className="lg:col-span-2"><dt className="font-bold">판정 근거</dt><dd className="text-[var(--dim)]">{row.detail}</dd></div>
            </dl>
          </article>
        ))}
      </div>

      <div className="mt-6">
        <SectionTitle>감사 결론</SectionTitle>
        <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
          {payload.auditFindings.map((f) => <li key={f}>{f}</li>)}
        </ul>
      </div>

      <DataTable title="기존 데이터로 답할 수 있는 연구 범위 (새 수집 전 최대 활용)"
        columns={["경제적 질문", "가능 여부", "방법", "데이터", "한계"]}
        rows={payload.dataScope.map((d) => [d.question, d.answerable, d.method, d.data, d.limit])}
        note="방법을 무작정 적용하지 않고, 각 방법이 답할 수 있는 질문을 먼저 판단한 표다. 데이터 부족과 분석 능력 부족을 구분한다." />

      {payload.dynamics.map((table) => <DataTable key={table.title} {...table} />)}
      {payload.econophysics.map((table) => <DataTable key={table.title} {...table} />)}

      <div className="mt-6">
        <SectionTitle>실행 가능한 분석 모듈 (적용 조건 포함)</SectionTitle>
        <div className="mt-3 space-y-2">
          {payload.methodModules.map((m) => (
            <details key={m.name} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
              <summary className="text-[15px] font-bold leading-relaxed">
                {m.name}
                <span className="mt-0.5 block text-sm font-medium text-[var(--dim)]">{m.question}</span>
              </summary>
              <dl className="mt-3 grid gap-x-8 gap-y-2 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*]:min-w-0 lg:grid-cols-2">
                <div><dt className="font-bold">입력</dt><dd className="text-[var(--dim)]">{m.inputs}</dd></div>
                <div><dt className="font-bold">가정</dt><dd className="text-[var(--dim)]">{m.assumptions}</dd></div>
                <div><dt className="font-bold">검증</dt><dd className="text-[var(--dim)]">{m.validation}</dd></div>
                <div><dt className="font-bold">쓰면 안 되는 경우</dt><dd>{m.whenNot}</dd></div>
              </dl>
            </details>
          ))}
        </div>
      </div>
    </div>
  );
}

function DiscoveryMemoryView({ data, setNotice }: { data: Workspace; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["intelligenceWorkspace"] });
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<(Workspace["experience"][number] & { score?: number; matchedTerms?: string[] })[] | null>(null);
  const [formError, setFormError] = useState("");
  const [expForm, setExpForm] = useState({
    kind: "failed_model" as "success_method" | "failed_model" | "refuted_hypothesis" | "data_limit" | "calc_error" | "correction",
    title: "", detail: "", evidence: "", applicability: "", tags: "",
    confidence: "single_case" as "single_case" | "repeated" | "counterexample_checked",
  });

  const updateQuestion = useMutation({
    mutationFn: (args: { id: string; status: "discovered" | "testing" | "supported" | "rejected" | "inconclusive" }) =>
      api.updateResearchQuestion(args),
    onSuccess: () => { invalidate(); setNotice("연구 질문 상태를 기록했습니다. 미검증 가설은 확정 지식으로 저장되지 않습니다."); },
    onError: (e) => setNotice(`상태 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const search = useMutation({
    mutationFn: () => api.searchExperience({ query: searchQuery }),
    onSuccess: (r) => setSearchResults(r.matches),
    onError: (e) => setNotice(`경험 검색 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const addExperience = useMutation({
    mutationFn: () => api.addExperience(expForm),
    onSuccess: (r) => {
      invalidate();
      setNotice(`경험 ${r.id}를 기록했습니다. 단일 사례는 일반 법칙을 갱신하지 않습니다.`);
      setExpForm({ ...expForm, title: "", detail: "", evidence: "", applicability: "", tags: "" });
    },
    onError: (e) => setNotice(`경험 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });

  const submitExperience = (e: FormEvent) => {
    e.preventDefault();
    if (!expForm.title.trim() || !expForm.detail.trim() || !expForm.evidence.trim()
      || !expForm.applicability.trim() || !expForm.tags.trim()) {
      setFormError("제목·내용·근거·적용 범위·태그를 모두 입력하세요.");
      return;
    }
    setFormError("");
    addExperience.mutate();
  };

  const experienceList: (Workspace["experience"][number] & { score?: number; matchedTerms?: string[] })[] =
    searchResults ?? data.experience;
  return (
    <div className="mt-5">
      <SectionTitle>자율 발견 연구 질문</SectionTitle>
      <p className="meta-text mt-1">
        설명되지 않은 현상에서 생성한 검증 가능한 질문이다. 경쟁 가설과 반례를 함께 기록하며,
        상관관계를 인과관계로 해석하지 않는다.
      </p>
      <div className="mt-3 space-y-3">
        {data.questions.map((q) => (
          <article key={q.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[13px] font-bold">{q.id}</span>
              <Badge tone={q.status === "supported" ? "ok" : q.status === "rejected" ? "bad" : "neutral"}>
                {STATUS_LABELS[q.status] ?? q.status}
              </Badge>
            </div>
            <h4 className="mt-2 text-[15px] font-bold leading-relaxed">{q.question}</h4>
            <dl className="mt-2 grid gap-x-8 gap-y-1.5 text-sm leading-relaxed [overflow-wrap:anywhere] [&>*]:min-w-0 lg:grid-cols-2">
              <div><dt className="font-bold">현상</dt><dd className="text-[var(--dim)]">{q.phenomenon}</dd></div>
              <div><dt className="font-bold">경쟁 가설</dt><dd className="text-[var(--dim)]">{q.competingHypotheses}</dd></div>
              <div><dt className="font-bold">구별 방법</dt><dd className="text-[var(--dim)]">{q.method}</dd></div>
              <div><dt className="font-bold">계산 결과</dt><dd>{q.result ?? "아직 없음"}</dd></div>
              <div><dt className="font-bold">반례·대안 설명</dt><dd className="text-[var(--dim)]">{q.counterEvidence ?? "아직 없음"}</dd></div>
              <div><dt className="font-bold">불확실성·적용 범위</dt><dd className="text-[var(--dim)]">{q.uncertainty ?? "아직 없음"}</dd></div>
              <div className="lg:col-span-2"><dt className="font-bold">후속 질문</dt><dd>{q.followUp ?? "아직 없음"}</dd></div>
            </dl>
            <div className="mt-3 flex flex-wrap gap-1.5" aria-label={`${q.id} 상태 변경`}>
              {(["discovered", "testing", "supported", "rejected", "inconclusive"] as const).map((status) => (
                <button key={status} type="button"
                  disabled={updateQuestion.isPending || q.status === status}
                  onClick={() => updateQuestion.mutate({ id: q.id, status })}
                  className="border border-[var(--border-strong)] px-3 py-1.5 text-[13px] font-semibold disabled:opacity-40">
                  {STATUS_LABELS[status]}
                </button>
              ))}
            </div>
          </article>
        ))}
      </div>

      <div className="mt-8">
        <SectionTitle>연구 경험·실패 기억</SectionTitle>
        <p className="meta-text mt-1">
          성공 방법론뿐 아니라 실패 모형, 반증 가설, 데이터 한계, 계산 오류, 수정 이력을 구조화해 저장한다.
          유사 문제에서 검색해 재사용하되, 단일 실패로 일반 법칙을 갱신하지 않는다.
        </p>
        <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => {
          e.preventDefault();
          if (!searchQuery.trim()) { setFormError("검색어를 입력하세요."); return; }
          setFormError("");
          search.mutate();
        }}>
          <label className={`${labelClass} min-w-56 flex-1`}>경험·기억 순위 검색 (예: 금리 인하 뒤 주가 하락)
            <input aria-label="경험 검색어" className={inputClass} value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)} {...FIELDS.searchExperience.query} />
          </label>
          <button type="submit" disabled={search.isPending}
            className="bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {search.isPending ? "검색 중…" : "검색"}
          </button>
          {searchResults && (
            <button type="button" onClick={() => setSearchResults(null)}
              className="border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold">
              전체 보기
            </button>
          )}
        </form>
        {experienceList.length === 0 ? (
          <EmptyState>검색 결과가 없습니다. 다른 키워드로 시도하세요.</EmptyState>
        ) : (
          <div className="mt-3 space-y-3">
            {experienceList.map((exp) => (
              <article key={exp.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={exp.kind === "success_method" ? "ok" : exp.kind === "calc_error" || exp.kind === "failed_model" ? "bad" : "neutral"}>
                    {KIND_LABELS[exp.kind] ?? exp.kind}
                  </Badge>
                  <Badge>{CONF_LABELS[exp.confidence] ?? exp.confidence}</Badge>
                  {exp.sourceRef && <span className="meta-text">{exp.sourceRef}</span>}
                  {"score" in exp && typeof exp.score === "number" && (
                    <span className="meta-text">검색 점수 {exp.score.toFixed(2)}{exp.matchedTerms?.length ? ` · 일치 ${exp.matchedTerms.join(", ")}` : ""}</span>
                  )}
                </div>
                <h4 className="mt-2 text-[15px] font-bold leading-relaxed">{exp.title}</h4>
                <p className="mt-1 text-sm leading-relaxed">{exp.detail}</p>
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]"><span className="font-bold text-[var(--text)]">근거 · </span>{exp.evidence}</p>
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]"><span className="font-bold text-[var(--text)]">적용 범위 · </span>{exp.applicability}</p>
                <p className="meta-text mt-1">태그: {exp.tags}</p>
              </article>
            ))}
          </div>
        )}

        <form onSubmit={submitExperience} className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
          <h4 className="text-sm font-bold">새 경험 기록 (실패 포함)</h4>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className={labelClass}>종류
              <select aria-label="경험 종류" className={inputClass} value={expForm.kind}
                onChange={(e) => setExpForm({ ...expForm, kind: e.target.value as typeof expForm.kind })}>
                {Object.entries(KIND_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label className={labelClass}>신뢰 수준
              <select aria-label="신뢰 수준" className={inputClass} value={expForm.confidence}
                onChange={(e) => setExpForm({ ...expForm, confidence: e.target.value as typeof expForm.confidence })}>
                {Object.entries(CONF_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label className={labelClass}>제목
              <input aria-label="경험 제목" className={inputClass} value={expForm.title}
                onChange={(e) => setExpForm({ ...expForm, title: e.target.value })} {...FIELDS.addExperience.title} />
            </label>
            <label className={labelClass}>검색 태그 (쉼표 구분)
              <input aria-label="검색 태그" className={inputClass} value={expForm.tags}
                onChange={(e) => setExpForm({ ...expForm, tags: e.target.value })} {...FIELDS.addExperience.tags}
                placeholder="예: 금리인하,선반영,실패" />
            </label>
            <label className={labelClass}>내용 (무엇이 왜 실패/성공했는가)
              <input aria-label="경험 내용" className={inputClass} value={expForm.detail}
                onChange={(e) => setExpForm({ ...expForm, detail: e.target.value })} {...FIELDS.addExperience.detail} />
            </label>
            <label className={labelClass}>근거 (수치·출처)
              <input aria-label="경험 근거" className={inputClass} value={expForm.evidence}
                onChange={(e) => setExpForm({ ...expForm, evidence: e.target.value })} {...FIELDS.addExperience.evidence} />
            </label>
            <label className={`${labelClass} sm:col-span-2`}>적용 범위와 한계
              <input aria-label="적용 범위" className={inputClass} value={expForm.applicability}
                onChange={(e) => setExpForm({ ...expForm, applicability: e.target.value })} {...FIELDS.addExperience.applicability} />
            </label>
          </div>
          <button type="submit" disabled={addExperience.isPending}
            className="mt-4 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {addExperience.isPending ? "기록 중…" : "경험 기록"}
          </button>
        </form>
        {formError && <p className="mt-3 text-sm font-semibold text-[var(--bad)]" role="alert">{formError}</p>}
      </div>
    </div>
  );
}

const SCORE_INPUTS = [
  ["economicKnowledge", "경제지식"], ["mathAccuracy", "수학적 정확성"], ["dataUse", "데이터 활용"],
  ["methodChoice", "방법 선택"], ["economicReasoning", "경제적 추론"],
  ["hypothesisGeneration", "가설 생성"], ["counterexample", "반례 발견"],
  ["uncertainty", "불확실성 판단"], ["generalization", "일반화"],
] as const;

function BenchmarkView({ data, setNotice }: { data: Workspace; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["intelligenceWorkspace"] });
  const [runLabel, setRunLabel] = useState("2026-12-13 파일럿 v3 (기존 독립 평가 6문항)");
  const [seed, setSeed] = useState("");
  const [preparedIds, setPreparedIds] = useState<string[]>([]);
  const [formError, setFormError] = useState("");
  const [manual, setManual] = useState({
    runLabel: "", problemId: "", system: "A" as "A" | "B" | "C" | "D" | "E",
    graderNote: "",
  });
  const [scores, setScores] = useState<Record<string, string>>({});
  const [candidateForm, setCandidateForm] = useState({
    id: "", status: "dev_testing" as
      "proposed" | "dev_testing" | "dev_no_improvement" | "eval_testing"
      | "supported" | "rejected" | "inconclusive",
    result: "",
  });

  const pilot = useMutation({
    mutationFn: () => api.runBenchmarkPilot({ runLabel: runLabel.trim() }),
    onSuccess: (result) => {
      invalidate();
      setNotice(
        result.status === "complete"
          ? `파일럿 완료: ${result.completedCells}/${result.expectedCells}셀, 기준일 ${result.asOf}. 동일 회차·동일 문제 쌍비교로 기여도를 계산했습니다.`
          : `파일럿 ${result.completedCells}/${result.expectedCells}셀 기록, 실패 ${result.failures.length}건은 재개 대상입니다. 불완전한 회차에서는 기여도를 산출하지 않습니다.`,
      );
    },
    onError: (e) => setNotice(`파일럿 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const prepare = useMutation({
    mutationFn: () => api.prepareBenchmarkSet({
      seed: Number(seed), setType: "eval", count: 6,
    }),
    onSuccess: (result) => {
      setPreparedIds(result.problems.map((p) => p.id));
      invalidate();
      setNotice(`미사용 독립 평가 문제 ${result.problems.length}개를 생성했습니다. 개선 후보를 개발 문제에서 먼저 검증한 뒤 이 문제들로 평가하세요.`);
    },
    onError: (e) => setNotice(`문제 생성 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const generatedExperiment = useMutation({
    mutationFn: async () => {
      if (preparedIds.length === 0) throw new Error("먼저 미사용 평가 문제 세트를 생성하세요.");
      const started = await api.startBenchmarkExperiment({
        runLabel: runLabel.trim(), problemIds: preparedIds,
      });
      return api.runBenchmarkExperiment({ experimentId: started.experimentId });
    },
    onSuccess: (result) => {
      invalidate();
      setNotice(`동결 실험 ${result.completedCells}/${result.expectedCells}셀 기록 (${result.status}).`);
    },
    onError: (e) => setNotice(`동결 실험 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const record = useMutation({
    mutationFn: () => {
      const parsedScores: Record<string, number> = {};
      for (const [dim] of SCORE_INPUTS) {
        const v = scores[dim];
        if (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v))) {
          parsedScores[dim] = Math.min(5, Math.max(0, Number(v)));
        }
      }
      return api.recordBenchmarkRun({
        runLabel: manual.runLabel, problemId: manual.problemId, system: manual.system,
        scores: Object.keys(parsedScores).length ? parsedScores : undefined,
        graderNote: manual.graderNote || undefined,
      });
    },
    onSuccess: () => { invalidate(); setNotice("기존 동결 셀에 독립 채점 기록을 추가했습니다. 답과 기대값은 바뀌지 않았습니다."); },
    onError: (e) => setNotice(`채점 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const updateCandidate = useMutation({
    mutationFn: () => api.updateImprovementCandidate(candidateForm),
    onSuccess: () => { invalidate(); setNotice("개선 후보 결과를 누적 기록했습니다. 개선되지 않은 변경도 보존됩니다."); },
    onError: (e) => setNotice(`개선 후보 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });

  const summary = data.benchmarkSummary;
  const experiment = summary.experiment;
  const evalProblems = data.problems.filter((p) => p.setType === "eval");
  const devProblems = data.problems.filter((p) => p.setType === "dev");
  const busy = pilot.isPending || prepare.isPending || generatedExperiment.isPending;

  return (
    <div className="mt-5">
      <SectionTitle>Muse Intelligence Benchmark (누적 A~E)</SectionTitle>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        A 기본 LLM에 B 동결 금융 데이터, C 분석 도구, D 격리된 기억 검색, E 검증 단계를
        하나씩 누적한다. C는 서버 허용 목록에서 기억 검색 도구가 제외되고, 모든 시스템은
        같은 문제·기준일·답변 형식·단계 예산을 받는다. {summary.note}
      </p>

      {experiment && (
        <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-sm font-bold">{experiment.runLabel}</h4>
            <Badge tone={experiment.status === "complete" ? "ok" : "bad"}>
              {experiment.status} · {experiment.completedCells}/{experiment.expectedCells}셀
            </Badge>
            <Badge>기준일 {experiment.asOf}</Badge>
          </div>
          <p className="meta-text mt-2 break-all font-mono">
            manifest {experiment.manifestHash} · data {experiment.dataHash} ·
            memory {experiment.memoryHash} · problems {experiment.problemHash} ·
            expected {experiment.expectedHash}
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-[var(--dim)]">
            {experiment.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </div>
      )}

      <DataTable title="시스템별 기록된 성능 (완료 회차만)"
        columns={["시스템", "누적 구성", "셀", "전체 통과", "숫자 정확도", "모델/도구 호출"]}
        rows={summary.systems.map((s) => [
          s.label,
          s.features.join(" + "),
          `${s.runs}건`,
          s.passAccuracy !== null ? `${s.passCorrect}/${s.passTotal} (${(s.passAccuracy * 100).toFixed(0)}%)` : "미측정",
          s.numericAccuracy !== null ? `${s.numericCorrect}/${s.numericTotal} (${(s.numericAccuracy * 100).toFixed(0)}%)` : "미측정",
          `${s.modelCalls}/${s.toolCalls}`,
        ])}
        note="정성 문제는 사전 선언 루브릭 통과 여부, 숫자 문제는 단위까지 일치한 정답 여부를 센다. 불완전한 회차에서는 성능을 표시하지 않는다." />
      <DataTable title="구성 요소 기여도 (동일 회차·동일 문제 쌍비교)"
        columns={["단계", "전체 통과 변화", "숫자 정확도 변화", "쌍비교 문제", "의미"]}
        rows={summary.ablation.map((a) => [
          a.step,
          a.deltaAccuracy !== null ? `${a.deltaAccuracy >= 0 ? "+" : ""}${(a.deltaAccuracy * 100).toFixed(0)}%p` : "미측정",
          a.deltaNumericAccuracy !== null ? `${a.deltaNumericAccuracy >= 0 ? "+" : ""}${(a.deltaNumericAccuracy * 100).toFixed(0)}%p` : "미측정",
          a.pairedProblems ? `${a.pairedProblems}개` : "—",
          a.note,
        ])}
        note="여섯 문제의 반복 측정 비교이므로 독립 표본 수로 해석하지 않는다. 서로 다른 회차나 불완전한 실험을 합쳐 기여도를 만들지 않는다." />
      <DataTable title="실패 분류와 비용 기록"
        columns={["항목", "값"]}
        rows={[
          ...Object.entries(summary.failureSummary).map(([label, count]) => [
            `실패 분류 · ${label}`, `${count}셀`,
          ]),
          ["모델 호출", `${summary.cost.modelCalls}회`],
          ["도구 호출", `${summary.cost.toolCalls}회`],
          ["소요 시간", `${(summary.cost.durationMs / 1000).toFixed(1)}초`],
          ["토큰·금전 비용", summary.cost.note],
        ]}
        note="실패는 지식 부족, 데이터 부족, 기억 검색 실패, 추론 오류, 도구 선택 오류, 검증 오류로 분류한다." />
      <DataTable title="검증 단계 오차 변화 (시스템 E, 초안 → 최종)"
        columns={["측정", "값"]}
        rows={[
          ["검증 셀 수", summary.verification.cells ? `${summary.verification.cells}건` : "미실행"],
          ["초안 통과율", summary.verification.draftAccuracy !== null ? `${(summary.verification.draftAccuracy * 100).toFixed(0)}%` : "미측정"],
          ["검증 후 통과율", summary.verification.finalAccuracy !== null ? `${(summary.verification.finalAccuracy * 100).toFixed(0)}%` : "미측정"],
          ["변화", summary.verification.deltaAccuracy !== null ? `${summary.verification.deltaAccuracy >= 0 ? "+" : ""}${(summary.verification.deltaAccuracy * 100).toFixed(0)}%p (개선 ${summary.verification.improved}건 · 악화 ${summary.verification.worsened}건)` : "미측정"],
        ]}
        note="검증이 답을 악화시킨 셀도 그대로 기록하고 검증 오류로 분류한다." />
      <DataTable title="9개 차원 평균 점수 (완료 회차의 채점 기록분만, 0~5)"
        columns={["차원", ...summary.systems.map((s) => s.system)]}
        rows={(summary.systems[0]?.avgScores ?? []).map((dim, i) => [
          dim.label,
          ...summary.systems.map((s) => {
            const avg = s.avgScores[i]?.avg;
            return avg !== null && avg !== undefined ? avg.toFixed(2) : "—";
          }),
        ])}
        note="자동 채점은 숫자 정확성과 정성 루브릭을 기록한다. 나머지 차원은 독립 채점자가 기존 셀에 추가한다." />

      <div className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
        <h4 className="text-sm font-bold">기존 독립 평가 6문항 파일럿</h4>
        <p className="meta-text mt-1">
          숫자 4문항과 메커니즘·반례, 불확실성 판단 정성 2문항을 A~E 모든 시스템에서 실행한다.
          총 30셀은 여섯 문제의 반복 비교이며 독립 표본이 아니다. 같은 라벨로 다시 실행하면
          완료 셀은 중복하지 않고 누락 셀만 재개한다.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className={`${labelClass} min-w-64 flex-1`}>실행 라벨
            <input aria-label="벤치마크 실행 라벨" className={inputClass} value={runLabel}
              onChange={(e) => setRunLabel(e.target.value)} {...FIELDS.runBenchmarkPilot.runLabel} />
          </label>
          <button type="button" disabled={busy}
            onClick={() => {
              if (!runLabel.trim()) { setFormError("실행 라벨을 입력하세요."); return; }
              setFormError("");
              pilot.mutate();
            }}
            className="bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {pilot.isPending ? "파일럿 실행 중…" : "6문항 × A~E 파일럿 실행/재개"}
          </button>
        </div>
        <div className="mt-5 border-t border-[var(--border)] pt-4">
          <h5 className="text-sm font-bold">개선 후 미사용 평가 문제</h5>
          <p className="meta-text mt-1">
            개선 후보는 개발 문제에서 먼저 실험하고, 그 뒤 새 시드의 미사용 평가 문제로 검증한다.
            생성만으로 실행되지는 않는다.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className={`${labelClass} min-w-40`}>생성 시드
              <input aria-label="벤치마크 생성 시드" inputMode="numeric" className={inputClass} value={seed}
                onChange={(e) => setSeed(e.target.value)} {...FIELDS.prepareBenchmarkSet.seed}
                placeholder="예: 20261214" />
            </label>
            <button type="button" disabled={busy}
              onClick={() => {
                if (!seed.trim() || !Number.isInteger(Number(seed)) || Number(seed) < 1) {
                  setFormError("생성 시드는 1 이상의 정수여야 합니다.");
                  return;
                }
                setFormError("");
                prepare.mutate();
              }}
              className="border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50">
              {prepare.isPending ? "문제 생성 중…" : "미사용 평가 문제 6개 생성"}
            </button>
            <button type="button" disabled={busy || preparedIds.length === 0}
              onClick={() => generatedExperiment.mutate()}
              className="border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50">
              {generatedExperiment.isPending ? "동결 실험 실행 중…" : "생성 문제 동결 후 A~E 실행"}
            </button>
          </div>
          {preparedIds.length > 0 && (
            <p className="meta-text mt-2">생성된 문제: {preparedIds.join(", ")}</p>
          )}
        </div>
      </div>

      <div className="mt-6">
        <SectionTitle>실패 기반 개선 후보</SectionTitle>
        {data.improvementCandidates.length === 0 ? (
          <EmptyState>완료된 파일럿이 없어 개선 후보가 아직 없습니다.</EmptyState>
        ) : (
          <div className="mt-3 space-y-3">
            {data.improvementCandidates.map((candidate) => (
              <article key={candidate.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm font-bold">{candidate.title}</h4>
                  <Badge>{candidate.failureClass}</Badge>
                  <Badge tone={candidate.status === "supported" ? "ok" : "neutral"}>{candidate.status}</Badge>
                </div>
                <p className="mt-2 text-sm leading-relaxed">{candidate.hypothesis}</p>
                <p className="meta-text mt-1">개발 실험: {candidate.devExperiment}</p>
                <p className="meta-text mt-1">평가 기준: {candidate.evalCriterion}</p>
                {candidate.result && (
                  <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed">{candidate.result}</p>
                )}
              </article>
            ))}
          </div>
        )}
        <form className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!candidateForm.id || !candidateForm.result.trim()) {
              setFormError("개선 후보와 결과를 입력하세요.");
              return;
            }
            setFormError("");
            updateCandidate.mutate();
          }}>
          <h4 className="text-sm font-bold">개선 후보 결과 기록</h4>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className={labelClass}>후보
              <select aria-label="개선 후보" className={inputClass} value={candidateForm.id}
                onChange={(e) => setCandidateForm({ ...candidateForm, id: e.target.value })}>
                <option value="">선택하세요</option>
                {data.improvementCandidates.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>{candidate.title}</option>
                ))}
              </select>
            </label>
            <label className={labelClass}>상태
              <select aria-label="개선 후보 상태" className={inputClass} value={candidateForm.status}
                onChange={(e) => setCandidateForm({
                  ...candidateForm,
                  status: e.target.value as typeof candidateForm.status,
                })}>
                <option value="proposed">제안</option>
                <option value="dev_testing">개발 문제 실험 중</option>
                <option value="dev_no_improvement">개발 문제에서 개선 없음</option>
                <option value="eval_testing">미사용 평가 중</option>
                <option value="supported">지지됨</option>
                <option value="rejected">기각됨</option>
                <option value="inconclusive">결론 보류</option>
              </select>
            </label>
            <label className={`${labelClass} sm:col-span-2`}>결과와 실패 원인
              <textarea aria-label="개선 후보 결과" className={inputClass} rows={3}
                value={candidateForm.result}
                onChange={(e) => setCandidateForm({ ...candidateForm, result: e.target.value })}
                {...FIELDS.updateImprovementCandidate.result} />
            </label>
          </div>
          <button type="submit" disabled={updateCandidate.isPending}
            className="mt-4 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {updateCandidate.isPending ? "기록 중…" : "결과 누적 기록"}
          </button>
        </form>
      </div>

      <div className="mt-6 grid gap-x-10 gap-y-6 lg:grid-cols-2">
        <div>
          <SectionTitle>평가 문제 ({evalProblems.length}개, 개선에 사용 금지)</SectionTitle>
          <ul className="mt-2 space-y-2.5 text-sm leading-relaxed">
            {evalProblems.map((p) => (
              <li key={p.id}>
                <span className="font-mono text-[13px] font-bold">{p.id}</span>{" "}
                <Badge>{p.category}</Badge>
                <span className="mt-0.5 block">{p.prompt}</span>
                <span className="meta-text">기대 답·채점 기준: {p.expected}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <SectionTitle>개발 문제 ({devProblems.length}개, 개선용)</SectionTitle>
          <ul className="mt-2 space-y-2.5 text-sm leading-relaxed">
            {devProblems.map((p) => (
              <li key={p.id}>
                <span className="font-mono text-[13px] font-bold">{p.id}</span>{" "}
                <Badge>{p.category}</Badge>
                <span className="mt-0.5 block">{p.prompt}</span>
                <span className="meta-text">기대 답·채점 기준: {p.expected}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="mt-6">
        <SectionTitle>기록된 답 ({data.runs.length}건)</SectionTitle>
        {data.runs.length === 0 ? (
          <EmptyState>아직 기록된 벤치마크 답이 없습니다.</EmptyState>
        ) : (
          <div className="mt-3 space-y-2">
            {data.runs.slice(0, 60).map((r) => (
              <details key={r.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <summary className="text-sm font-bold leading-relaxed">
                  {r.runLabel} · {r.problemId} · 시스템 {r.system}
                  <span className="ml-2"><Badge>{r.protocol}</Badge></span>
                  {r.numericCorrect !== null && (
                    <span className="ml-2"><Badge tone={r.numericCorrect ? "ok" : "bad"}>
                      {r.numericCorrect ? "통과" : "실패"}
                    </Badge></span>
                  )}
                  {r.failureClass && r.failureClass !== "none" && (
                    <span className="ml-2"><Badge tone="bad">{r.failureClass}</Badge></span>
                  )}
                  <span className="meta-text mt-0.5 block font-medium">
                    숫자 답 {r.numericAnswer ?? "없음"} {r.answerUnit ?? ""} · 기대값 {r.expectedValue ?? "루브릭"}
                    {r.draftNumericAnswer !== null && r.draftNumericAnswer !== r.numericAnswer
                      ? ` · 초안 ${r.draftNumericAnswer} ${r.draftUnit ?? ""} → 최종 ${r.numericAnswer ?? "없음"} ${r.answerUnit ?? ""}` : ""}
                    {r.toolCalls !== null ? ` · 도구 ${r.toolCalls}회` : ""}
                    {r.modelCalls !== null ? ` · 모델 ${r.modelCalls}회` : ""}
                    {` · 기억 ${r.memoryHitCount}건`}
                    {" · "}{fmtKstFull(r.createdAt)} 한국 시간
                  </span>
                </summary>
                {r.draftAnswer && (
                  <div className="mt-3 border-t border-[var(--border)] pt-3">
                    <h5 className="text-sm font-bold">초안</h5>
                    <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed">{r.draftAnswer}</p>
                  </div>
                )}
                <div className="mt-3 border-t border-[var(--border)] pt-3">
                  <h5 className="text-sm font-bold">최종 답과 근거</h5>
                  <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed">{r.answer}</p>
                </div>
                {r.failureDetail && <p className="meta-text mt-2">실패 분류 근거: {r.failureDetail}</p>}
                {r.graderNote && <p className="meta-text mt-2">{r.graderNote}</p>}
              </details>
            ))}
          </div>
        )}
      </div>

      <form className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!manual.runLabel.trim() || !manual.problemId) {
            setFormError("실행 라벨과 문제를 입력하세요.");
            return;
          }
          setFormError("");
          record.mutate();
        }}>
        <h4 className="text-sm font-bold">기존 동결 셀에 독립 채점 추가</h4>
        <p className="meta-text mt-1">
          새 셀을 만들거나 답·기대값·자동 판정을 바꿀 수 없다. 이전 수동 채점도 보존된다.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={labelClass}>실행 라벨
            <input aria-label="채점 실행 라벨" className={inputClass} value={manual.runLabel}
              onChange={(e) => setManual({ ...manual, runLabel: e.target.value })} {...FIELDS.recordBenchmarkRun.runLabel} />
          </label>
          <label className={labelClass}>문제
            <select aria-label="벤치마크 문제" className={inputClass} value={manual.problemId}
              onChange={(e) => setManual({ ...manual, problemId: e.target.value })}>
              <option value="">선택하세요</option>
              {data.problems.map((p) => (
                <option key={p.id} value={p.id}>{p.id} ({p.setType === "eval" ? "평가" : "개발"})</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>시스템
            <select aria-label="벤치마크 시스템" className={inputClass} value={manual.system}
              onChange={(e) => setManual({ ...manual, system: e.target.value as typeof manual.system })}>
              {(["A", "B", "C", "D", "E"] as const).map((s) => (
                <option key={s} value={s}>시스템 {s}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5">
          {SCORE_INPUTS.map(([dim, label]) => (
            <label key={dim} className={labelClass}>{label} (0~5)
              <input aria-label={`${label} 점수`} inputMode="decimal" className={inputClass}
                value={scores[dim] ?? ""}
                onChange={(e) => setScores({ ...scores, [dim]: e.target.value })} />
            </label>
          ))}
        </div>
        <label className={`${labelClass} mt-3`}>채점자 메모
          <input aria-label="채점자 메모" className={inputClass} value={manual.graderNote}
            onChange={(e) => setManual({ ...manual, graderNote: e.target.value })} {...FIELDS.recordBenchmarkRun.graderNote} />
        </label>
        <button type="submit" disabled={record.isPending}
          className="mt-4 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
          {record.isPending ? "기록 중…" : "독립 채점 추가"}
        </button>
      </form>
      {formError && <p className="mt-3 text-sm font-semibold text-[var(--bad)]" role="alert">{formError}</p>}
      <EmpiricalSection setNotice={setNotice} />
    </div>
  );
}

export function IntelligenceSection({ section, setNotice }: {
  section: "audit-intel" | "discovery" | "benchmark";
  setNotice: (m: string) => void;
}) {
  const query = useWorkspace();
  if (query.isPending) return <p className="py-12 text-sm text-[var(--dim)]">연구 지능 레이어를 불러오는 중입니다…</p>;
  if (query.isError || !query.data) {
    return (
      <EmptyState>
        <p>연구 지능 레이어를 불러오지 못했습니다.</p>
        <button type="button" onClick={() => query.refetch()}
          className="mt-3 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)]">
          다시 시도
        </button>
      </EmptyState>
    );
  }
  if (section === "audit-intel") return <AuditView data={query.data} setNotice={setNotice} />;
  if (section === "discovery") return <DiscoveryMemoryView data={query.data} setNotice={setNotice} />;
  return <BenchmarkView data={query.data} setNotice={setNotice} />;
}
