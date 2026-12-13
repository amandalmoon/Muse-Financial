// Research Intelligence screens: independent audit, autonomous discovery,
// experience/failure memory, and the A–E benchmark with ablation summary.
// All figures are computed server-side from stored data; benchmark scores
// come only from recorded runs.

import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { fmtKstFull } from "./lib";
import { EmptyState, SectionTitle } from "./components";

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
  const [runLabel, setRunLabel] = useState("");
  const [seed, setSeed] = useState("");
  const [preparedIds, setPreparedIds] = useState<string[]>([]);
  const [formError, setFormError] = useState("");
  const [manual, setManual] = useState({
    runLabel: "", problemId: "", system: "A" as "A" | "B" | "C" | "D" | "E",
    answer: "", numericAnswer: "", expectedValue: "", tolerance: "", graderNote: "",
  });
  const [scores, setScores] = useState<Record<string, string>>({});

  const prepare = useMutation({
    mutationFn: () => api.prepareBenchmarkSet({
      seed: Number(seed), setType: "eval", count: 6,
    }),
    onSuccess: (result) => {
      setPreparedIds(result.problems.map((p) => p.id));
      invalidate();
      setNotice(`독립 평가 문제 ${result.problems.length}개를 생성했습니다. 기존 문제와 조합이 겹치는 항목은 제외됐고, 기대값은 비공개로 동결됐습니다.`);
    },
    onError: (e) => setNotice(`문제 생성 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const experiment = useMutation({
    mutationFn: async () => {
      const v2Ids = preparedIds.length > 0
        ? preparedIds
        : data.problems.filter((p) => p.id.startsWith("V2-EVAL-")).map((p) => p.id).slice(-6);
      if (v2Ids.length === 0) throw new Error("먼저 V2 평가 문제 세트를 생성하세요.");
      const results: { system: string; correct: boolean; draftCorrect: boolean }[] = [];
      let failures = 0;
      for (const system of ["A", "B", "C", "D", "E"] as const) {
        for (const problemId of v2Ids) {
          try {
            results.push(await api.runBenchmarkCell({ runLabel: runLabel.trim(), problemId, system }));
          } catch {
            failures += 1;
          }
          setNotice(`V2 벤치마크 진행 중: 시스템 ${system} · ${problemId} (${results.length + failures}/${v2Ids.length * 5}${failures ? `, 실패 ${failures}건은 기록되지 않음` : ""})`);
        }
      }
      return results;
    },
    onSuccess: (results) => {
      invalidate();
      const tally = new Map<string, { correct: number; total: number }>();
      for (const r of results) {
        const cur = tally.get(r.system) ?? { correct: 0, total: 0 };
        cur.total += 1;
        if (r.correct) cur.correct += 1;
        tally.set(r.system, cur);
      }
      const parts = [...tally.entries()].map(([system, v]) => `${system} ${v.correct}/${v.total}`);
      setNotice(`V2 벤치마크 완료: ${parts.join(" · ")}. 동일 조건에서 데이터·도구·기억·검증 기여도를 분리 측정했습니다.`);
    },
    onError: (e) => setNotice(`V2 벤치마크 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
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
        answer: manual.answer,
        numericAnswer: manual.numericAnswer.trim() ? Number(manual.numericAnswer) : undefined,
        expectedValue: manual.expectedValue.trim() ? Number(manual.expectedValue) : undefined,
        tolerance: manual.tolerance.trim() ? Number(manual.tolerance) : undefined,
        scores: Object.keys(parsedScores).length ? parsedScores : undefined,
        graderNote: manual.graderNote || undefined,
      });
    },
    onSuccess: () => { invalidate(); setNotice("채점 결과를 기록했습니다."); },
    onError: (e) => setNotice(`채점 기록 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });

  const summary = data.benchmarkSummary;
  const evalProblems = data.problems.filter((p) => p.setType === "eval");
  const devProblems = data.problems.filter((p) => p.setType === "dev");

  return (
    <div className="mt-5">
      <SectionTitle>Muse Intelligence Benchmark (A~E Ablation)</SectionTitle>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        동일 문제 집합에서 A 기본 LLM, B LLM+금융 데이터, C B+전문 분석 도구, D C+기억 시스템,
        E D+연구·검증 시스템을 비교한다. 평가 문제와 개선(개발) 문제를 분리하고, 점수 최적화가 아니라
        실제 연구 문제 해결 능력 향상을 목표로 한다. {summary.note}
      </p>

      <DataTable title="시스템별 기록된 성능"
        columns={["시스템", "기록된 답", "숫자 정답", "숫자 정확도"]}
        rows={summary.systems.map((s) => [
          s.label, `${s.runs}건`,
          s.numericTotal ? `${s.numericCorrect}/${s.numericTotal}` : "—",
          s.numericAccuracy !== null ? `${(s.numericAccuracy * 100).toFixed(0)}%` : "미실행",
        ])}
        note="숫자 정확도는 자동 채점된 숫자 평가 문제 기준이다. 실행 기록이 없는 시스템은 미실행으로 표시하며 성능을 추정하지 않는다." />
      <DataTable title="구성 요소 기여도 (Ablation)"
        columns={["단계", "숫자 정확도 변화", "의미"]}
        rows={summary.ablation.map((a) => [
          a.step,
          a.deltaAccuracy !== null ? `${a.deltaAccuracy >= 0 ? "+" : ""}${(a.deltaAccuracy * 100).toFixed(0)}%p` : "미측정",
          a.note,
        ])}
        note="표본이 작으면 기여도를 확정하지 않는다. 같은 실행 라벨·같은 문제에서 비교해야 한다." />
      <DataTable title="검증 단계 오차 변화 (시스템 E, 초안 → 최종)"
        columns={["측정", "값"]}
        rows={[
          ["검증 셀 수", summary.verification.cells ? `${summary.verification.cells}건` : "미실행"],
          ["초안 정확도", summary.verification.draftAccuracy !== null ? `${(summary.verification.draftAccuracy * 100).toFixed(0)}%` : "미측정"],
          ["검증 후 정확도", summary.verification.finalAccuracy !== null ? `${(summary.verification.finalAccuracy * 100).toFixed(0)}%` : "미측정"],
          ["변화", summary.verification.deltaAccuracy !== null ? `${summary.verification.deltaAccuracy >= 0 ? "+" : ""}${(summary.verification.deltaAccuracy * 100).toFixed(0)}%p (개선 ${summary.verification.improved}건 · 악화 ${summary.verification.worsened}건)` : "미측정"],
        ]}
        note="검증이 실제로 오류를 줄이는지 초안과 최종 답을 모두 채점해 측정한다. 검증이 답을 악화시킨 셀도 그대로 기록된다." />
      <DataTable title="9개 차원 평균 점수 (채점자 기록분만, 0~5)"
        columns={["차원", ...summary.systems.map((s) => s.system)]}
        rows={(summary.systems[0]?.avgScores ?? []).map((dim, i) => [
          dim.label,
          ...summary.systems.map((s) => {
            const avg = s.avgScores[i]?.avg;
            return avg !== null && avg !== undefined ? avg.toFixed(2) : "—";
          }),
        ])}
        note="자동 실험은 수학적 정확성과 데이터 활용만 자동 점수화한다. 나머지 차원은 채점자가 아래 양식으로 기록한다." />

      <div className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
        <h4 className="text-sm font-bold">V2 벤치마크: 독립 문제 생성 → 동일 조건 A~E 실행</h4>
        <p className="meta-text mt-1">
          시드로 매개변수화된 평가 문제를 새로 생성한다. 기존 평가·개발 문제와 조합이 겹치면 제외하고,
          기대값은 도구로 계산해 비공개로 동결한다. 다섯 시스템은 같은 질문·답변 형식·단계 예산을 받고
          데이터 맥락(B), 도구 선택·실행(C), 기억 검색(D), 검증 단계(E)만 다르다.
          C부터는 모델이 분석 도구를 직접 고른다. 모델 호출이 문제×시스템만큼 발생한다.
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className={`${labelClass} min-w-40`}>생성 시드 (새 숫자 = 새 문제)
            <input aria-label="벤치마크 생성 시드" inputMode="numeric" className={inputClass} value={seed}
              onChange={(e) => setSeed(e.target.value)} {...FIELDS.prepareBenchmarkSet.seed}
              placeholder="예: 20261214" />
          </label>
          <button type="button" disabled={prepare.isPending || experiment.isPending}
            onClick={() => {
              if (!seed.trim() || !Number.isInteger(Number(seed)) || Number(seed) < 1) {
                setFormError("생성 시드는 1 이상의 정수여야 합니다.");
                return;
              }
              setFormError("");
              prepare.mutate();
            }}
            className="border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50">
            {prepare.isPending ? "문제 생성 중…" : "독립 평가 문제 6개 생성"}
          </button>
          <label className={`${labelClass} min-w-56 flex-1`}>실행 라벨
            <input aria-label="벤치마크 실행 라벨" className={inputClass} value={runLabel}
              onChange={(e) => setRunLabel(e.target.value)} {...FIELDS.runBenchmarkCell.runLabel}
              placeholder="예: V2 1차 실험" />
          </label>
          <button type="button" disabled={experiment.isPending || prepare.isPending}
            onClick={() => {
              if (!runLabel.trim()) { setFormError("실행 라벨을 입력하세요."); return; }
              setFormError("");
              experiment.mutate();
            }}
            className="bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {experiment.isPending ? "실험 실행 중…" : "A~E 동일 조건 실행"}
          </button>
        </div>
        {preparedIds.length > 0 && (
          <p className="meta-text mt-2">생성된 문제: {preparedIds.join(", ")}</p>
        )}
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
          <EmptyState>아직 기록된 벤치마크 답이 없습니다. 위 실험을 실행하거나 채점 결과를 직접 기록하세요.</EmptyState>
        ) : (
          <div className="mt-3 space-y-2">
            {data.runs.slice(0, 40).map((r) => (
              <details key={r.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <summary className="text-sm font-bold leading-relaxed">
                  {r.runLabel} · {r.problemId} · 시스템 {r.system}
                  <span className="ml-2"><Badge>{r.protocol === "v2" ? "V2" : "기존 템플릿"}</Badge></span>
                  {r.numericCorrect !== null && (
                    <span className="ml-2"><Badge tone={r.numericCorrect ? "ok" : "bad"}>
                      {r.numericCorrect ? "숫자 정답" : "숫자 오답"}
                    </Badge></span>
                  )}
                  <span className="meta-text mt-0.5 block font-medium">
                    숫자 답 {r.numericAnswer ?? "없음"} · 기대값 {r.expectedValue ?? "—"}
                    {r.draftNumericAnswer !== null && r.draftNumericAnswer !== r.numericAnswer
                      ? ` · 초안 ${r.draftNumericAnswer} → 검증 후 ${r.numericAnswer ?? "없음"}` : ""}
                    {r.toolCalls !== null ? ` · 도구 ${r.toolCalls}회` : ""}
                    {" · "}{fmtKstFull(r.createdAt)} 한국 시간
                  </span>
                </summary>
                <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed">{r.answer}</p>
                {r.graderNote && <p className="meta-text mt-2">{r.graderNote}</p>}
              </details>
            ))}
          </div>
        )}
      </div>

      <form className="mt-6 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!manual.runLabel.trim() || !manual.problemId || !manual.answer.trim()) {
            setFormError("실행 라벨·문제·답을 입력하세요.");
            return;
          }
          setFormError("");
          record.mutate();
        }}>
        <h4 className="text-sm font-bold">채점 결과 직접 기록 (정성 문제·9개 차원)</h4>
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
          <label className={labelClass}>숫자 답 (선택)
            <input aria-label="숫자 답" inputMode="decimal" className={inputClass} value={manual.numericAnswer}
              onChange={(e) => setManual({ ...manual, numericAnswer: e.target.value })} />
          </label>
          <label className={labelClass}>기대값 (선택)
            <input aria-label="기대값" inputMode="decimal" className={inputClass} value={manual.expectedValue}
              onChange={(e) => setManual({ ...manual, expectedValue: e.target.value })} />
          </label>
          <label className={labelClass}>허용 오차 (선택)
            <input aria-label="허용 오차" inputMode="decimal" className={inputClass} value={manual.tolerance}
              onChange={(e) => setManual({ ...manual, tolerance: e.target.value })} {...FIELDS.recordBenchmarkRun.tolerance} />
          </label>
          <label className={`${labelClass} sm:col-span-2`}>답 전문
            <textarea aria-label="답 전문" className={inputClass} rows={4} value={manual.answer}
              onChange={(e) => setManual({ ...manual, answer: e.target.value })} {...FIELDS.recordBenchmarkRun.answer} />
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
          {record.isPending ? "기록 중…" : "채점 기록"}
        </button>
      </form>
      {formError && <p className="mt-3 text-sm font-semibold text-[var(--bad)]" role="alert">{formError}</p>}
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
