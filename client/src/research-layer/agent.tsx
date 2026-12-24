// Autonomous research agent screen: the model retrieves memory, chooses
// deterministic analysis tools itself, drafts an answer with competing
// hypotheses, and a verification pass revises it. Every run is stored
// append-only with its full tool trace; reruns create new versions.

import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { fmtKstFull } from "../lib";
import { EmptyState, SectionTitle } from "../components";

const FIELDS = actionFields<typeof Actions>();
type AgentRun = ApiResponse<typeof api, "getAgentRuns">["runs"][number];

const inputClass = "mt-1 w-full border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 text-sm";
const labelClass = "block text-[13px] font-bold";

function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "ok" | "bad" }) {
  const cls = tone === "ok"
    ? "bg-[var(--ok-bg)] text-[var(--ok)]"
    : tone === "bad"
      ? "bg-[var(--bad-bg)] text-[var(--bad)]"
      : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return <span className={`inline-block px-2 py-0.5 text-[12px] font-bold ${cls}`}>{children}</span>;
}

const MODE_LABELS: Record<string, string> = {
  research: "자율 연구",
  discovery: "가설 발견·검증",
  benchmark: "벤치마크 셀",
  reproduction: "재현 테스트",
};
const VERDICT_LABELS: Record<string, string> = {
  supported: "지지됨", rejected: "기각됨",
  inconclusive: "결론 보류", untested: "미검증",
};

function RunCard({ run, onRerun, rerunning }: {
  run: AgentRun;
  onRerun?: (run: AgentRun) => void;
  rerunning?: boolean;
}) {
  const changed = run.verification?.changed;
  return (
    <article className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge>{MODE_LABELS[run.mode] ?? run.mode}</Badge>
        <Badge tone={run.status === "succeeded" ? "ok" : "bad"}>
          {run.status === "succeeded" ? "완료" : "실패"}
        </Badge>
        <span className="meta-text">
          버전 {run.version} · 도구 호출 {run.toolCalls}회
          {run.asOf ? ` · 기준일 ${run.asOf}` : ""}
          {run.durationMs ? ` · ${(run.durationMs / 1000).toFixed(0)}초` : ""}
          {" · "}{fmtKstFull(run.createdAt)} 한국 시간
        </span>
        {onRerun && run.mode === "research" && (
          <button type="button" disabled={rerunning} onClick={() => onRerun(run)}
            className="ml-auto border border-[var(--border-strong)] px-3 py-1.5 text-[13px] font-semibold disabled:opacity-50">
            새 버전으로 다시 실행
          </button>
        )}
      </div>
      <h4 className="mt-2 text-[15px] font-bold leading-relaxed">{run.question}</h4>

      {run.memoryHits.length > 0 && (
        <div className="mt-3">
          <p className="text-[13px] font-bold">검색된 연구 기억 (순위 점수)</p>
          <ul className="mt-1 space-y-1 text-sm leading-relaxed text-[var(--dim)]">
            {run.memoryHits.map((h) => (
              <li key={`${h.source}-${h.id}`}>
                <span className="font-mono text-[12px] font-bold text-[var(--text)]">
                  {h.id} · {h.score.toFixed(2)}
                </span>{" "}
                {h.title}
                {h.matchedTerms.length > 0 && (
                  <span className="meta-text"> (일치: {h.matchedTerms.join(", ")})</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {run.trace.length > 0 && (
        <details className="mt-3" open={run.mode === "research"}>
          <summary className="text-[13px] font-bold">
            에이전트 실행 과정 — 모델이 선택한 도구와 결정적 결과 ({run.trace.length}단계)
          </summary>
          <ol className="mt-2 space-y-2.5">
            {run.trace.map((step) => (
              <li key={step.step} className="border-l-2 border-[var(--border-strong)] pl-3 text-sm leading-relaxed">
                <p className="text-[var(--dim)]">{step.step}. {step.thought}</p>
                {step.tool && (
                  <p className="mt-0.5">
                    <span className="font-mono text-[13px] font-bold">{step.tool}</span>{" "}
                    <span className="font-mono text-[12px] text-[var(--dim)]">
                      {step.args ? JSON.stringify(step.args) : ""}
                    </span>
                  </p>
                )}
                {step.resultSummary && <p className="mt-0.5 whitespace-pre-wrap">{step.resultSummary}</p>}
                {step.error && <p className="mt-0.5 font-semibold text-[var(--bad)]">오류: {step.error}</p>}
              </li>
            ))}
          </ol>
        </details>
      )}

      {run.finalAnswer && (
        <div className="mt-3 border-t border-[var(--border)] pt-3">
          <p className="text-[13px] font-bold">
            최종 답변
            {run.finalNumeric !== null && (
              <span className="tnum"> · 숫자 답 {run.finalNumeric}{run.numericUnit ? ` ${run.numericUnit}` : ""}</span>
            )}
          </p>
          <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed">{run.finalAnswer}</p>
        </div>
      )}

      {run.verification && (
        <div className="mt-3 border-t border-[var(--border)] pt-3 text-sm leading-relaxed">
          <p className="text-[13px] font-bold">
            검증 단계{" "}
            <Badge tone={changed ? "bad" : "ok"}>
              {changed ? "초안 수정됨" : "초안 유지"}
            </Badge>{" "}
            <span className="meta-text">
              신뢰도 {run.verification.confidence}
              {run.draftNumeric !== null && run.finalNumeric !== null && run.draftNumeric !== run.finalNumeric
                ? ` · 숫자 답 ${run.draftNumeric} → ${run.finalNumeric}`
                : ""}
            </span>
          </p>
          {run.verification.issues.length > 0 && (
            <ul className="mt-1 list-disc space-y-1 pl-5 text-[var(--dim)]">
              {run.verification.issues.map((issue) => <li key={issue}>{issue}</li>)}
            </ul>
          )}
          {changed && run.draftAnswer && (
            <details className="mt-2">
              <summary className="text-[13px] font-semibold">검증 전 초안 보기</summary>
              <p className="mt-1 whitespace-pre-wrap text-[var(--dim)]">{run.draftAnswer}</p>
            </details>
          )}
        </div>
      )}

      {run.hypotheses.length > 0 && (
        <div className="mt-3 border-t border-[var(--border)] pt-3">
          <p className="text-[13px] font-bold">경쟁 가설과 검증 상태</p>
          <ul className="mt-1 space-y-1.5 text-sm leading-relaxed">
            {run.hypotheses.map((h, i) => (
              <li key={i}>
                <Badge tone={h.verdict === "supported" ? "ok" : h.verdict === "rejected" ? "bad" : "neutral"}>
                  {VERDICT_LABELS[h.verdict] ?? h.verdict}
                </Badge>{" "}
                {h.statement}
                <span className="block text-[var(--dim)]">구별 방법: {h.test}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

export function AgentView({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState("");
  const [asOf, setAsOf] = useState("");
  const [formError, setFormError] = useState("");
  const [latestRun, setLatestRun] = useState<AgentRun | null>(null);
  const [testResult, setTestResult] = useState<ApiResponse<typeof api, "runReproductionTests"> | null>(null);

  const tools = useQuery({
    queryKey: ["researchTools"],
    queryFn: () => api.listResearchTools({}),
  });
  const runs = useQuery({
    queryKey: ["agentRuns"],
    queryFn: () => api.getAgentRuns({ limit: 20 }),
  });
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["agentRuns"] });
    queryClient.invalidateQueries({ queryKey: ["intelligenceWorkspace"] });
  };

  const research = useMutation({
    mutationFn: (args: { question: string; asOf?: string; parentRunId?: string }) =>
      api.runResearchAgent({ question: args.question, asOf: args.asOf, maxSteps: 6, parentRunId: args.parentRunId }),
    onSuccess: (result) => {
      setLatestRun(result.run);
      invalidate();
      setNotice(`자율 연구 완료: 도구 ${result.run.toolCalls}회 호출, 기억 ${result.run.memoryHits.length}건 검색, 검증 ${result.run.verification?.changed ? "수정 적용" : "초안 유지"}. 실행 과정이 버전 ${result.run.version}로 저장됐습니다.`);
    },
    onError: (e) => setNotice(`자율 연구 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const discover = useMutation({
    mutationFn: () => api.discoverHypotheses({ count: 2 }),
    onSuccess: (result) => {
      invalidate();
      setNotice(`새 가설 ${result.created.length}건을 발견해 도구로 검증하고 연구 질문으로 등록했습니다. 단일 실행으로 지지 판정하지 않습니다.`);
    },
    onError: (e) => setNotice(`가설 발견 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });
  const repro = useMutation({
    mutationFn: () => api.runReproductionTests({}),
    onSuccess: (result) => {
      setTestResult(result);
      invalidate();
      setNotice(`재현·시간 누출 방지 테스트 ${result.passed}/${result.total} 통과.`);
    },
    onError: (e) => setNotice(`재현 테스트 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (question.trim().length < 5) {
      setFormError("연구 질문을 5자 이상 입력하세요. 사전에 정의되지 않은 질문도 됩니다.");
      return;
    }
    if (asOf && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      setFormError("기준일은 YYYY-MM-DD 형식으로 입력하세요.");
      return;
    }
    setFormError("");
    research.mutate({ question: question.trim(), asOf: asOf || undefined });
  };

  const busy = research.isPending || discover.isPending;

  return (
    <div className="mt-5">
      <SectionTitle>자율 연구 에이전트</SectionTitle>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        사전에 정의되지 않은 질문을 던지면 에이전트가 관련 경험·실패 기억을 먼저 검색하고,
        필요한 분석 도구(회귀·프로빗·PCA·시차 상관 등)를 스스로 선택해 실행한 뒤,
        경쟁 가설과 함께 초안을 쓰고 검증 단계에서 도구 결과와 대조해 수정합니다.
        통계 계산은 코드가 하고, 기준일까지 기간이 끝나지 않은 관측은 구조적으로 제외됩니다.
        빈티지가 저장된 시리즈는 당시 공개값을 쓰고, 그렇지 않은 시리즈는 현재 수정본 기준 과거 조회라
        당시 공개값과 다를 수 있으며 도구 결과에 그 구분이 표시됩니다.
      </p>

      <form onSubmit={submit} className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
        <label className={labelClass}>연구 질문
          <textarea aria-label="연구 질문" className={inputClass} rows={3} value={question}
            onChange={(e) => setQuestion(e.target.value)} {...FIELDS.runResearchAgent.question}
            placeholder="예: 금융여건 긴축은 이후 소비 둔화를 얼마나 선행하는가? 임계값 효과가 있는가?" />
        </label>
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <label className={`${labelClass} min-w-44`}>
            기준일 (선택, 과거 시점 재현)
            <input aria-label="기준일" className={inputClass} value={asOf}
              onChange={(e) => setAsOf(e.target.value)} placeholder="YYYY-MM-DD"
              {...FIELDS.runResearchAgent.asOf} />
          </label>
          <button type="submit" disabled={busy}
            className="bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
            {research.isPending ? "연구 실행 중… (도구 선택·검증 포함)" : "자율 연구 실행"}
          </button>
          <button type="button" disabled={busy} onClick={() => discover.mutate()}
            className="border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50">
            {discover.isPending ? "가설 발견·검증 중…" : "이상 현상에서 새 가설 발견"}
          </button>
          <button type="button" disabled={repro.isPending} onClick={() => repro.mutate()}
            className="border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50">
            {repro.isPending ? "테스트 중…" : "재현·누출 방지 테스트"}
          </button>
        </div>
        {formError && <p className="mt-3 text-sm font-semibold text-[var(--bad)]" role="alert">{formError}</p>}
      </form>

      {testResult && (
        <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
          <h4 className="text-sm font-bold">
            재현·통합·오류 주입 테스트 {testResult.passed}/{testResult.total} 통과
          </h4>
          <p className="meta-text mt-1">
            기존 알려진 답 검사에 더해 운영 도구, 허용 목록, 기준일 강제, 단위 채점,
            결측·중복 실행, 독립 기대값 재계산을 직접 검사한다.
          </p>
          <ul className="mt-2 space-y-2.5 text-sm leading-relaxed">
            {testResult.tests.map((t) => (
              <li key={t.name}>
                <Badge tone={t.passed ? "ok" : "bad"}>{t.passed ? "통과" : "실패"}</Badge>{" "}
                <Badge>{t.category}</Badge>{" "}
                {t.faultInjection && <Badge tone="bad">오류 주입</Badge>}{" "}
                <span className="font-semibold">{t.name}</span>
                <span className="block text-[var(--dim)]">{t.detail}</span>
                <span className="meta-text block">검증 강도: {t.strength}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {latestRun && (
        <div className="mt-6">
          <SectionTitle>방금 실행한 연구</SectionTitle>
          <div className="mt-3">
            <RunCard run={latestRun} />
          </div>
        </div>
      )}

      <div className="mt-8">
        <SectionTitle>분석 도구 인터페이스 ({tools.data?.tools.length ?? 0}개)</SectionTitle>
        <p className="meta-text mt-1">
          에이전트가 직접 선택·실행하는 결정적 도구다. 모든 도구는 기준일(asOf) 이후 관측을 제외하고
          표본·방법·누출 방지 근거를 함께 반환한다.
        </p>
        {tools.isPending ? (
          <p className="mt-3 text-sm text-[var(--dim)]">도구 목록을 불러오는 중입니다…</p>
        ) : (
          <div className="mt-3 grid gap-2 lg:grid-cols-2">
            {(tools.data?.tools ?? []).map((tool) => (
              <div key={tool.name} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                <p className="text-sm font-bold">
                  {tool.labelKo}{" "}
                  <span className="font-mono text-[12px] font-medium text-[var(--dim)]">{tool.name}</span>
                </p>
                <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{tool.description}</p>
                <p className="meta-text mt-1 font-mono">{tool.paramsDoc}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mt-8">
        <SectionTitle>연구 실행 이력 (버전 관리)</SectionTitle>
        <p className="meta-text mt-1">
          실행은 덮어쓰지 않고 새 버전으로 쌓인다. 과거 증거와 연구 상태를 그대로 다시 볼 수 있다.
        </p>
        {runs.isPending ? (
          <p className="mt-3 text-sm text-[var(--dim)]">실행 이력을 불러오는 중입니다…</p>
        ) : (runs.data?.runs.length ?? 0) === 0 ? (
          <EmptyState>아직 에이전트 실행 기록이 없습니다. 위에서 첫 연구 질문을 실행하세요.</EmptyState>
        ) : (
          <div className="mt-3 space-y-3">
            {(runs.data?.runs ?? [])
              .filter((run) => run.id !== latestRun?.id)
              .map((run) => (
                <RunCard key={run.id} run={run} rerunning={research.isPending}
                  onRerun={(r) => research.mutate({
                    question: r.question,
                    asOf: r.asOf ?? undefined,
                    parentRunId: r.id,
                  })} />
              ))}
          </div>
        )}
      </div>
    </div>
  );
}
