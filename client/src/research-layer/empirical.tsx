// Phase 3·4 empirical research view: pilot audit, failure
// reclassification, semantic review, reasoning-policy comparison,
// experience transfer, independent evaluation and the final report.
// All figures come from stored records; incomplete rounds are labeled
// as unmeasured rather than scored.

import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { EmptyState, SectionTitle } from "../components";

interface PilotCell {
  problemId: string; system: string; correct: boolean;
  draftCorrect: boolean | null; numericAnswer: number | null;
  answerUnit: string | null; expectedValue: number | null;
  answerExcerpt: string; toolsUsed: string[]; toolErrors: number;
  memoryHits: { id: string; title: string; score: number }[];
  memoryCited: boolean; modelCalls: number; toolCalls: number;
  durationMs: number; autoFailureClass: string;
  reclassified: string; secondaryFlags: string[];
  reclassificationEvidence: string; classifierAgree: boolean;
  graderNote: string | null; timeoutEscalated?: boolean;
}
interface ExperimentView {
  runLabel: string; status: string; asOf: string;
  expectedCells: number; completedCells: number;
  conditions: {
    condition: string; label: string; recorded: number; expected: number;
    passed: number; meanScore: number | null;
    modelCalls: number; toolCalls: number; durationMs: number;
  }[];
  problems: {
    id: string; category: string; prompt: string; kind: string;
    targetExperienceId: string | null;
    retrieval: { hitIds: string[]; targetRank: number | null } | null;
  }[];
  cells: {
    problemId: string; condition: string; correct: boolean; score: number;
    numericAnswer: number | null; answerUnit: string | null;
    expectedValue: number | null; answerExcerpt: string;
    failureClass: string | null; failureDetail: string | null;
    modelCalls: number; toolCalls: number; durationMs: number;
    memoryHitIds: string[];
  }[];
  selectionCriterion: string | null;
  limitations: string[];
}
interface Workspace {
  pilot: {
    runLabel: string; status: string; asOf: string;
    expectedCells: number; completedCells: number;
    missing: { problemId: string; system: string }[];
    integrityIssues: string[]; violations: string[];
    problems: {
      id: string; prompt: string; kind: string; unit: string | null;
      expectedValue: number | null; cells: PilotCell[];
    }[];
    systemSummary: {
      system: string; recorded: number; passed: number;
      modelCalls: number; toolCalls: number; durationMs: number;
    }[];
    reclassifiedSummary: Record<string, number>;
    classifierAgreement: number | null;
    disagreements: {
      problemId: string; system: string; auto: string;
      reclassified: string; evidence: string;
    }[];
    note: string;
  } | null;
  policy: ExperimentView | null;
  transfer: ExperimentView | null;
  evaluation: ExperimentView | null;
  selection: {
    policy: string; label: string; devMeanScore: number | null;
    baselineMeanScore: number | null; policyComplete: boolean;
  } | null;
  semanticReviews: {
    cellRef: string; verdict: string; score: number | null;
    detail: {
      strengths?: string[]; flaws?: string[]; keywordGaming?: boolean;
      note?: string; autoRubricScore?: number;
    };
  }[];
  protocols: {
    policies: { id: string; label: string }[];
    selectionCriterion: string; transferDesign: string;
    evalDesign: string; taxonomy: string[];
  };
  completion: {
    at?: string; verifiedAllComplete?: boolean; summary?: string;
    reportId?: string | null;
  } | null;
  latestReport: {
    id: string; title: string; generatedAt: string;
    payload: {
      conclusions?: {
        improved: string[]; degraded: string[];
        policyEffect: string; bottlenecks: string[];
      };
      preservedFailures?: string[];
    };
  } | null;
}

function Badge({ children, tone = "neutral" }: {
  children: ReactNode; tone?: "neutral" | "ok" | "bad";
}) {
  const cls = tone === "ok"
    ? "bg-[var(--ok-bg)] text-[var(--ok)]"
    : tone === "bad"
      ? "bg-[var(--bad-bg)] text-[var(--bad)]"
      : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return <span className={`inline-block px-2 py-0.5 text-[12px] font-bold ${cls}`}>{children}</span>;
}

function Table({ title, columns, rows, note }: {
  title: string; columns: string[]; rows: string[][]; note?: string;
}) {
  return (
    <div className="mt-4">
      <h4 className="text-sm font-bold">{title}</h4>
      <div className="mt-2 overflow-x-auto border border-[var(--border)]">
        <table className="w-full min-w-[560px] border-collapse text-[13px]">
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

type Stage = "pilot" | "semantic" | "policy" | "transfer" | "eval" | "report";

function ExperimentCard({ title, view, emptyText }: {
  title: string; view: ExperimentView | null; emptyText: string;
}) {
  if (!view) {
    return (
      <div className="mt-4">
        <h4 className="text-sm font-bold">{title}</h4>
        <EmptyState>{emptyText}</EmptyState>
      </div>
    );
  }
  const complete = view.completedCells >= view.expectedCells;
  return (
    <div className="mt-4 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-bold">{title}</h4>
        <Badge tone={complete ? "ok" : "bad"}>
          {view.status} · {view.completedCells}/{view.expectedCells}셀
        </Badge>
        <Badge>기준일 {view.asOf}</Badge>
      </div>
      <p className="meta-text mt-1">{view.runLabel}</p>
      <Table title="조건별 기록 (완료 전에는 경향으로만 해석)"
        columns={["조건", "셀", "통과", "평균 점수", "모델/도구 호출", "소요"]}
        rows={view.conditions.map((c) => [
          c.label,
          `${c.recorded}/${c.expected}`,
          complete || c.recorded ? `${c.passed}건` : "미측정",
          c.meanScore !== null ? `${(c.meanScore * 100).toFixed(0)}점` : "미측정",
          `${c.modelCalls}/${c.toolCalls}`,
          `${(c.durationMs / 1000).toFixed(0)}초`,
        ])}
        note="평균 점수는 숫자 정답=1, 정성 루브릭 비율의 평균이다. 계산 예산(모델·도구 호출, 소요 시간)을 함께 본다." />
      {view.problems.some((p) => p.retrieval) && (
        <Table title="전이 문제별 기억 검색 (목표 경험 순위)"
          columns={["문제", "목표 경험", "검색 순위", "상위 검색 결과"]}
          rows={view.problems.map((p) => [
            p.id,
            p.targetExperienceId ?? "—",
            p.retrieval?.targetRank ? `${p.retrieval.targetRank}위` : "상위 5건 밖",
            (p.retrieval?.hitIds ?? []).join(", ") || "없음",
          ])}
          note="검색 실패와 적용 실패를 분리한다. 순위는 동결 기억 스냅샷 기준이다." />
      )}
      {view.cells.length > 0 && (
        <div className="mt-4 space-y-2">
          {view.cells.map((cell) => (
            <details key={`${cell.problemId}-${cell.condition}`}
              className="border border-[var(--border)] px-3 py-2.5">
              <summary className="text-sm font-bold leading-relaxed">
                {cell.problemId} · {cell.condition}
                <span className="ml-2">
                  <Badge tone={cell.correct ? "ok" : "bad"}>
                    {cell.correct ? "통과" : "실패"} · {(cell.score * 100).toFixed(0)}점
                  </Badge>
                </span>
                {cell.failureClass && cell.failureClass !== "none" && (
                  <span className="ml-2"><Badge tone="bad">{cell.failureClass}</Badge></span>
                )}
                <span className="meta-text mt-0.5 block font-medium">
                  숫자 답 {cell.numericAnswer ?? "없음"} {cell.answerUnit ?? ""}
                  {cell.expectedValue !== null ? ` · 기대값 ${cell.expectedValue}` : ""}
                  {` · 모델 ${cell.modelCalls}회 · 도구 ${cell.toolCalls}회 · ${(cell.durationMs / 1000).toFixed(0)}초`}
                  {cell.memoryHitIds.length ? ` · 기억 ${cell.memoryHitIds.join(", ")}` : ""}
                </span>
              </summary>
              <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed">{cell.answerExcerpt}</p>
              {cell.failureDetail && <p className="meta-text mt-2">{cell.failureDetail}</p>}
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

export function EmpiricalSection({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["empiricalWorkspace"],
    queryFn: async () => {
      const result = await api.getEmpiricalWorkspace({});
      return result.workspace as Workspace;
    },
    // Background completion writes cells while the page is open; poll
    // until every stage is complete so progress is visible.
    refetchInterval: (q) => {
      const d = q.state.data;
      if (!d) return false;
      const done = (v: ExperimentView | null) =>
        Boolean(v && v.completedCells >= v.expectedCells);
      const allDone = Boolean(d.pilot && d.pilot.completedCells >= d.pilot.expectedCells)
        && done(d.policy) && done(d.transfer) && done(d.evaluation);
      return allDone ? false : 30_000;
    },
    refetchIntervalInBackground: false,
  });
  const runStage = useMutation({
    mutationFn: (stage: Stage) => api.runEmpiricalStage({ stage, maxCells: 4 }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["empiricalWorkspace"] });
      queryClient.invalidateQueries({ queryKey: ["intelligenceWorkspace"] });
      setNotice(
        `${result.stage} 단계: ${result.completedCells}/${result.expectedCells}셀 (${result.status}). ${result.note}`
        + (result.failures.length
          ? ` 실패 ${result.failures.length}건: ${result.failures.map((f) => `${f.problemId}-${f.condition} ${f.error}`).join("; ")}`
          : ""),
      );
    },
    onError: (e) => setNotice(
      `실증 단계 실행 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}. 기록된 셀은 보존됩니다.`,
    ),
  });
  const runComplete = useMutation({
    mutationFn: () => api.completeEmpiricalResearch({}),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["empiricalWorkspace"] });
      queryClient.invalidateQueries({ queryKey: ["intelligenceWorkspace"] });
      setNotice(
        result.note
        + (result.reportId ? ` 보고서 ${result.reportId}` : ""),
      );
    },
    onError: (e) => setNotice(
      `완료 작업 시작에 실패했습니다: ${e instanceof Error ? e.message : "알 수 없는 오류"}. 기록된 셀은 보존되며, 다시 누르면 누락 셀부터 재개합니다.`,
    ),
  });
  const busy = runStage.isPending || runComplete.isPending;
  const stageButton = (stage: Stage, label: string, primary = false) => (
    <button type="button" disabled={busy} onClick={() => runStage.mutate(stage)}
      className={primary
        ? "bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50"
        : "border border-[var(--border-strong)] px-4 py-2.5 text-sm font-semibold disabled:opacity-50"}>
      {busy ? "실행 중…" : label}
    </button>
  );

  if (query.isPending) {
    return <p className="py-8 text-sm text-[var(--dim)]">실증 연구 기록을 불러오는 중입니다…</p>;
  }
  if (query.isError || !query.data) {
    return (
      <EmptyState>
        <p>실증 연구 기록을 불러오지 못했습니다.</p>
        <button type="button" onClick={() => query.refetch()}
          className="mt-3 bg-[var(--text)] px-5 py-2.5 text-sm font-bold text-[var(--bg)]">
          다시 시도
        </button>
      </EmptyState>
    );
  }
  const data = query.data;
  const pilot = data.pilot;
  const report = data.latestReport;

  return (
    <div className="mt-10 border-t-2 border-[var(--border-strong)] pt-6">
      <SectionTitle>Phase 3·4 실증 연구</SectionTitle>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        동결된 v3 파일럿을 기준으로 실제 문제 해결 능력을 조사한다. 기능 확장이 아니라
        파일럿 결과 확보, 실패 원인 분석, 추론 정책 비교, 경험 전이, 독립 평가, 최종 보고가
        목적이다. 전체 완료 실행은 백그라운드 작업이 누락 셀을 단계 순서대로 채우고,
        동결된 독립 문제로 평가한 뒤 보고서를 다시 생성한다. 시간 초과 셀은 모델 실패로
        채점하지 않고 프롬프트·데이터·도구·기억은 동결한 채 추론 시간 예산만 확대해 재시도하며, 중간에 끊겨도 기록된 셀은 보존되어
        누락 셀부터 재개된다. 완료되지 않은 실험에서는 성능을 주장하지 않는다.
      </p>
      <p className="mt-2 flex flex-wrap items-center gap-2 text-sm font-semibold">
        <Badge tone={pilot && pilot.completedCells >= pilot.expectedCells ? "ok" : "bad"}>
          파일럿 {pilot ? `${pilot.completedCells}/${pilot.expectedCells}` : "없음"}
        </Badge>
        <Badge tone={data.policy && data.policy.completedCells >= data.policy.expectedCells ? "ok" : "bad"}>
          정책 비교 {data.policy ? `${data.policy.completedCells}/${data.policy.expectedCells}` : "미동결"}
        </Badge>
        <Badge tone={data.transfer && data.transfer.completedCells >= data.transfer.expectedCells ? "ok" : "bad"}>
          경험 전이 {data.transfer ? `${data.transfer.completedCells}/${data.transfer.expectedCells}` : "미동결"}
        </Badge>
        <Badge tone={data.evaluation && data.evaluation.completedCells >= data.evaluation.expectedCells ? "ok" : "bad"}>
          독립 평가 {data.evaluation ? `${data.evaluation.completedCells}/${data.evaluation.expectedCells}` : "미동결"}
        </Badge>
        <Badge tone={report ? "ok" : "bad"}>보고서 {report ? "생성됨" : "없음"}</Badge>
      </p>
      {data.completion?.summary && (
        <p className="meta-text mt-2">
          최근 완료 작업 기록{data.completion.at ? ` (${data.completion.at.slice(0, 16).replace("T", " ")})` : ""}
          {data.completion.verifiedAllComplete ? " · 서버 검증 완료" : " · 서버 검증 미완료"}
          : {data.completion.summary}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => runComplete.mutate()}
          className="bg-[var(--text)] px-4 py-2.5 text-sm font-bold text-[var(--bg)] disabled:opacity-50">
          {runComplete.isPending
            ? "완료 작업 시작 중…"
            : "누락 셀 채우기 · 독립 평가 · 보고서 재생성 (백그라운드)"}
        </button>
        {stageButton("pilot", "파일럿 누락 셀만 재개")}
        {stageButton("semantic", "정성 의미 검토 실행")}
        {stageButton("policy", "추론 정책 비교 실행/계속")}
        {stageButton("transfer", "경험 전이 실행/계속")}
        {stageButton("eval", "독립 평가 실행/계속")}
        {stageButton("report", "최종 보고 생성")}
      </div>

      {pilot ? (
        <>
          <Table title={`파일럿 무결성 — ${pilot.runLabel}`}
            columns={["항목", "값"]}
            rows={[
              ["완료 셀", `${pilot.completedCells}/${pilot.expectedCells} (${pilot.status}, 기준일 ${pilot.asOf})`],
              ["누락 셀", pilot.missing.length
                ? pilot.missing.map((m) => `${m.problemId}-${m.system}`).join(", ")
                : "없음"],
              ["무결성 문제", pilot.integrityIssues.length ? pilot.integrityIssues.join("; ") : "없음 (매니페스트 해시·중복·권한 경계 검사 통과)"],
              ["권한 위반 기록", pilot.violations.length ? pilot.violations.join("; ") : "없음"],
              ["자동 분류 일치율", pilot.classifierAgreement !== null
                ? `${(pilot.classifierAgreement * 100).toFixed(0)}% (증거 기반 재분류와 대조)`
                : "미측정"],
              ...Object.entries(pilot.reclassifiedSummary).map(([label, count]) => [
                `재분류 · ${label}`, `${count}건`,
              ]),
            ]}
            note={pilot.note} />
          <Table title="시스템별 기록 셀과 계산 예산 (완료 전 기여도 산출 금지)"
            columns={["시스템", "기록 셀", "통과", "모델 호출", "도구 호출", "소요"]}
            rows={pilot.systemSummary.map((s) => [
              s.system, `${s.recorded}건`, `${s.passed}건`,
              `${s.modelCalls}회`, `${s.toolCalls}회`, `${(s.durationMs / 1000).toFixed(0)}초`,
            ])} />
          {pilot.disagreements.length > 0 && (
            <Table title="자동 실패 분류와 재분류의 불일치 (분류기 자체의 검증)"
              columns={["셀", "자동 분류", "재분류", "근거"]}
              rows={pilot.disagreements.map((d) => [
                `${d.problemId}-${d.system}`, d.auto, d.reclassified, d.evidence,
              ])} />
          )}
          <div className="mt-5">
            <h4 className="text-sm font-bold">문항별 A~E 비교</h4>
            <div className="mt-2 space-y-3">
              {pilot.problems.map((problem) => (
                <article key={problem.id} className="border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
                  <p className="text-sm font-bold">
                    {problem.id} <Badge>{problem.kind === "numeric" ? `숫자 · 기대값 ${problem.expectedValue ?? "—"} ${problem.unit ?? ""}` : "정성 · 루브릭"}</Badge>
                  </p>
                  <p className="mt-1 text-sm leading-relaxed">{problem.prompt}</p>
                  <div className="mt-2 space-y-2">
                    {problem.cells.map((cell) => (
                      <details key={cell.system} className="border border-[var(--border)] px-3 py-2.5">
                        <summary className="text-sm font-bold leading-relaxed">
                          시스템 {cell.system}
                          <span className="ml-2">
                            <Badge tone={cell.correct ? "ok" : "bad"}>
                              {cell.correct ? "통과" : "실패"}
                            </Badge>
                          </span>
                          {cell.reclassified !== "none" && (
                            <span className="ml-2"><Badge tone="bad">{cell.reclassified}</Badge></span>
                          )}
                          {cell.secondaryFlags.map((flag) => (
                            <span key={flag} className="ml-2"><Badge>{flag}</Badge></span>
                          ))}
                          {cell.timeoutEscalated && (
                            <span className="ml-2"><Badge>추론 시간 예산 확대 재시도</Badge></span>
                          )}
                          <span className="meta-text mt-0.5 block font-medium">
                            숫자 답 {cell.numericAnswer ?? "없음"} {cell.answerUnit ?? ""}
                            {cell.draftCorrect !== null
                              ? ` · 초안 ${cell.draftCorrect ? "통과" : "실패"} → 최종 ${cell.correct ? "통과" : "실패"}` : ""}
                            {` · 도구 ${cell.toolsUsed.join(", ") || "없음"}${cell.toolErrors ? ` (오류 ${cell.toolErrors})` : ""}`}
                            {` · 모델 ${cell.modelCalls}회 · ${(cell.durationMs / 1000).toFixed(0)}초`}
                            {cell.memoryHits.length
                              ? ` · 기억 ${cell.memoryHits.map((h) => h.id).join(", ")}${cell.memoryCited ? " (인용됨)" : " (인용 증거 없음)"}`
                              : ""}
                          </span>
                        </summary>
                        <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed">{cell.answerExcerpt}</p>
                        <p className="meta-text mt-2">
                          자동 분류 {cell.autoFailureClass} · 재분류 {cell.reclassified}
                          {cell.classifierAgree ? "" : " (불일치)"} — {cell.reclassificationEvidence}
                        </p>
                        {cell.graderNote && <p className="meta-text mt-1">{cell.graderNote}</p>}
                      </details>
                    ))}
                    {problem.cells.length < 5 && (
                      <p className="meta-text">
                        누락: {["A", "B", "C", "D", "E"]
                          .filter((s) => !problem.cells.some((c) => c.system === s))
                          .join(", ")} (실행 기록 없음, 모델 실패로 채점하지 않음)
                      </p>
                    )}
                  </div>
                </article>
              ))}
            </div>
          </div>
        </>
      ) : (
        <EmptyState>동결된 파일럿 실험이 아직 없습니다.</EmptyState>
      )}

      <div className="mt-6">
        <h4 className="text-sm font-bold">정성 문항 의미 검토 (자동 키워드 채점과 별도)</h4>
        {data.semanticReviews.length === 0 ? (
          <EmptyState>아직 의미 검토 기록이 없습니다. 위 버튼으로 실행하세요.</EmptyState>
        ) : (
          <Table title="의미 점수와 자동 루브릭 점수 대조"
            columns={["셀", "판정", "의미 점수", "자동 루브릭", "결함"]}
            rows={data.semanticReviews.map((r) => [
              r.cellRef.replace("pilot:", ""),
              r.verdict + (r.detail.keywordGaming ? " · 키워드 나열 의심" : ""),
              r.score !== null ? `${r.score.toFixed(0)}점` : "—",
              r.detail.autoRubricScore !== undefined
                ? `${r.detail.autoRubricScore.toFixed(0)}점` : "—",
              (r.detail.flaws ?? []).join("; ") || "없음",
            ])}
            note="같은 모델 계열의 채점이므로 독립 채점자를 대체하지 않는다. 두 점수의 괴리 자체가 측정 대상이다." />
        )}
      </div>

      <div className="mt-6">
        <h4 className="text-sm font-bold">추론 정책 비교 연구</h4>
        <p className="meta-text mt-1">
          정책: {data.protocols.policies.map((p) => p.label).join(" · ")}.
          동일한 데이터·도구·기억·단계 예산을 사용하고 계산 예산 차이를 기록한다.
          선택 규칙: {data.protocols.selectionCriterion}
        </p>
        <ExperimentCard title="개발 문제 정책 비교" view={data.policy}
          emptyText="아직 동결되지 않았습니다. 실행 버튼을 누르면 개발 문제 6개 × 정책 5개 회차가 동결되고 셀 단위로 진행됩니다." />
      </div>

      <div className="mt-6">
        <h4 className="text-sm font-bold">경험 전이 연구</h4>
        <p className="meta-text mt-1">{data.protocols.transferDesign}</p>
        <ExperimentCard title="표면이 다른 문제 전이" view={data.transfer}
          emptyText="아직 동결되지 않았습니다. 실행 버튼을 누르면 전이 문제 4개 × 기억 조건 3개 회차가 동결됩니다." />
      </div>

      <div className="mt-6">
        <h4 className="text-sm font-bold">독립 평가</h4>
        <p className="meta-text mt-1">{data.protocols.evalDesign}</p>
        {data.selection && (
          <p className="meta-text mt-1">
            현재 선택 후보: {data.selection.label}
            {data.selection.devMeanScore !== null
              ? ` (개발 평균 ${(data.selection.devMeanScore * 100).toFixed(0)}점, 기준 ${data.selection.baselineMeanScore !== null ? `${(data.selection.baselineMeanScore * 100).toFixed(0)}점` : "미측정"})`
              : ""}
            {data.selection.policyComplete ? "" : " — 정책 비교 완료 전이라 확정 선택이 아니다."}
          </p>
        )}
        <ExperimentCard title="미사용 문제 독립 평가" view={data.evaluation}
          emptyText="정책 비교가 완료되고 정책이 선택된 뒤에만 동결됩니다. 개발에 쓰지 않은 문제를 먼저 소모하지 않습니다." />
      </div>

      <div className="mt-6">
        <h4 className="text-sm font-bold">최종 보고</h4>
        {!report ? (
          <EmptyState>아직 생성된 보고 스냅샷이 없습니다. 위 버튼으로 생성하세요.</EmptyState>
        ) : (
          <article className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
            <p className="meta-text">{report.id}</p>
            {report.payload.conclusions && (
              <>
                <h5 className="mt-3 text-sm font-bold">실제로 향상된 능력</h5>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                  {(report.payload.conclusions.improved.length
                    ? report.payload.conclusions.improved
                    : ["기록된 증거로 향상이라고 말할 수 있는 항목이 아직 없다."])
                    .map((line) => <li key={line}>{line}</li>)}
                </ul>
                <h5 className="mt-3 text-sm font-bold">성능이 저하되거나 비용이 늘어나는 유형</h5>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                  {(report.payload.conclusions.degraded.length
                    ? report.payload.conclusions.degraded
                    : ["기록된 저하 항목이 아직 없다."])
                    .map((line) => <li key={line}>{line}</li>)}
                </ul>
                <h5 className="mt-3 text-sm font-bold">추론 정책 효과</h5>
                <p className="mt-1 text-sm leading-relaxed">{report.payload.conclusions.policyEffect}</p>
                <h5 className="mt-3 text-sm font-bold">해결되지 않은 지능 병목</h5>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                  {report.payload.conclusions.bottlenecks.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            )}
            {(report.payload.preservedFailures?.length ?? 0) > 0 && (
              <>
                <h5 className="mt-3 text-sm font-bold">보존된 실패·무성과 실험</h5>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
                  {report.payload.preservedFailures?.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </>
            )}
          </article>
        )}
      </div>
    </div>
  );
}
