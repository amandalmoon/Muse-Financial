// Operations monitoring for Sources & Settings: scheduled job state,
// pause/resume, run-now, success rates, call volume, freshness, pilot
// evaluation and the weekly report. Everything renders from real
// execution records returned by getOperations.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { SectionTitle } from "./components";
import { fmtKst, fmtKstFull, relativeTime } from "./lib";

type Operations = ApiResponse<typeof api, "getOperations">;
type Job = Operations["jobs"][number];

const STATUS_LABELS: Record<string, string> = {
  running: "실행 중", succeeded: "성공", failed: "실패", blocked: "차단",
};
const TRIGGER_LABELS: Record<string, string> = {
  auto: "자동", manual: "수동", release: "발표 별도", close: "마감 별도",
  weekly: "주간", ingest: "수집 완료 기록",
};

function statusColor(status: string | null): string {
  if (status === "succeeded") return "var(--ok)";
  if (status === "failed") return "var(--bad)";
  if (status === "running") return "var(--warn)";
  return "var(--dim)";
}
function fmtNext(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return `${fmtKst(value)} 한국 시간`;
  return value;
}

function JobRow({ job, setNotice }: { job: Job; setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  // Stage 4: a job toggle/run only invalidates operations + diagnosis.
  // Other screens refetch on mount (staleTime 0), so a blanket
  // invalidateQueries() here just re-ran every mounted query.
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["operations"] });
    void queryClient.invalidateQueries({ queryKey: ["system-optimization"] });
  };
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api.setOperationJobEnabled({
        jobKey: job.key as "quotes" | "news" | "fed-rss" | "politics" | "calendar" | "quality-audit" | "fred" | "releases" | "sec" | "weekly",
        enabled,
      }),
    onSuccess: (result) => setNotice(result.message),
    onError: () => setNotice("작업 상태를 바꾸지 못했습니다."),
    onSettled: invalidate,
  });
  const runNow = useMutation({
    mutationFn: () =>
      api.runOperationJob({
        jobKey: job.key as "quotes" | "news" | "fed-rss" | "politics" | "calendar" | "quality-audit" | "fred" | "releases" | "sec" | "weekly",
      }),
    onSuccess: (result) => setNotice(result.result.message),
    onError: () => setNotice("작업을 실행하지 못했습니다. 기존 데이터는 유지됩니다."),
    onSettled: invalidate,
  });
  const stateLabel = job.autoPaused
    ? "반복 실패로 자동 일시 중지"
    : !job.enabled
      ? job.key === "sec" ? "비활성화 (연락 이메일 입력 전)" : "일시 중지"
      : job.pausedUntil && new Date(job.pausedUntil).getTime() > Date.now()
        ? `실패 백오프 중 (${fmtKst(job.pausedUntil)}까지)`
        : "활성";
  return (
    <li className="px-3 py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-sm font-black">{job.labelKo}</h3>
        <span className="text-xs font-bold" style={{ color: job.enabled && !job.autoPaused ? "var(--ok)" : "var(--warn)" }}>
          ● {stateLabel}
        </span>
        <span className="text-xs text-[var(--dim)]">{job.cadenceKo}</span>
        <span className="ml-auto flex gap-1.5">
          <button
            type="button"
            disabled={runNow.isPending}
            onClick={() => runNow.mutate()}
            aria-label={`${job.labelKo} 지금 실행`}
            className="border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50"
          >
            {runNow.isPending ? "실행 중…" : "지금 실행"}
          </button>
          <button
            type="button"
            disabled={toggle.isPending}
            onClick={() => toggle.mutate(!job.enabled || job.autoPaused)}
            aria-label={`${job.labelKo} ${job.enabled && !job.autoPaused ? "일시 중지" : "재개"}`}
            aria-pressed={!job.enabled || job.autoPaused}
            className="border border-[var(--border-strong)] bg-transparent px-3 py-1.5 text-[13px] font-bold disabled:opacity-50"
          >
            {job.enabled && !job.autoPaused ? "일시 중지" : "재개"}
          </button>
        </span>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        등록 일정 <span className="font-mono font-semibold">{job.scheduleKo}</span> · {job.callsKo}
      </p>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        최근 실행{" "}
        {job.lastRunAt ? (
          <>
            <span className="nowrap font-semibold text-[var(--text)]">{fmtKst(job.lastRunAt)} 한국 시간</span>
            {" · "}
            <span className="font-bold" style={{ color: statusColor(job.lastStatus) }}>
              {STATUS_LABELS[job.lastStatus ?? ""] ?? job.lastStatus}
            </span>
            {job.lastSummary ? ` · ${job.lastSummary}` : ""}
            {job.lastInserted !== null || job.lastUpdated !== null
              ? ` · 신규 ${job.lastInserted ?? 0}건 / 갱신 ${job.lastUpdated ?? 0}건`
              : ""}
          </>
        ) : (
          "아직 없음"
        )}
        {" · "}다음 실행 가능 <span className="nowrap">{fmtNext(job.nextEligibleKo)}</span>
        {job.lastCheckedAt ? ` · 마지막 정기 확인 ${relativeTime(job.lastCheckedAt)}` : ""}
      </p>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        최근 7일 실행 {job.runs7d}회
        {job.successRate7d !== null ? ` · 성공률 ${job.successRate7d.toFixed(1)}%` : " · 성공률 표본 없음"}
        {` · 신규 ${job.inserted7d}건 / 갱신 ${job.updated7d}건`}
        {job.consecutiveFailures > 0 ? ` · 연속 실패 ${job.consecutiveFailures}회` : ""}
      </p>
      {job.lastError && (
        <p className="mt-1.5 bg-[var(--bad-bg)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--bad)]">
          최근 오류: {job.lastError} · 기존 정상 데이터는 유지됩니다.
        </p>
      )}
    </li>
  );
}

export function OperationsPanel({ setNotice }: { setNotice: (m: string) => void }) {
  const operations = useQuery({
    queryKey: ["operations"],
    queryFn: () => api.getOperations({}),
    refetchInterval: 60_000,
  });
  const data = operations.data;
  return (
    <>
      <SectionTitle
        right={data ? <span className="text-xs text-[var(--dim)]">{data.market.labelKo} · 동부 {data.market.etDate}</span> : undefined}
      >
        자동 갱신 운영 모니터링
      </SectionTitle>
      {operations.isPending && <p className="py-4 text-sm text-[var(--dim)]">운영 기록을 불러오는 중입니다…</p>}
      {operations.error && <p className="py-4 text-sm text-[var(--bad)]">운영 기록을 불러오지 못했습니다.</p>}
      {data && (
        <>
          <div className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-3 text-sm leading-relaxed">
            <p>
              <strong>{data.pilot.phaseKo}</strong>
              <span className="text-[var(--dim)]">
                {" "}· 시범 운영 시작 {fmtKstFull(data.pilot.startedAt)} 한국 시간 · 거래일 {data.pilot.tradingDaysElapsed}일째
              </span>
            </p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
              최근 24시간 에이전트 작업 시작 {data.usage.agentTasks24h}회 (7일 {data.usage.agentTasks7d}회) ·
              기록된 API 호출 약 {data.usage.apiCalls24h.toLocaleString()}회 (7일 {data.usage.apiCalls7d.toLocaleString()}회,
              호출 수를 셀 수 없는 실행 {data.usage.unknownCallRuns7d}건 제외). {data.usage.museUsageKo}
            </p>
            {!data.secEmailReady && (
              <p className="mt-1 text-xs font-bold text-[var(--warn)]">
                SEC 자동 갱신은 실제 연락 이메일 입력 전까지 비활성화돼 있습니다. 아래 SEC 연락처 설정에서 입력하세요.
              </p>
            )}
          </div>

          <ul className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.jobs.map((job) => (
              <JobRow key={job.key} job={job} setNotice={setNotice} />
            ))}
          </ul>

          <h3 className="mt-5 text-sm font-black">제공처별 호출량과 데이터 최신성</h3>
          <p className="mt-0.5 text-xs text-[var(--dim)]">
            수집 실행 횟수는 제공처 호출 기록 기준이며 수동·자동을 합산합니다. API 호출량은 실행당 호출 수 기준 추정치입니다.
            마지막 성공 시각과 데이터 관측 기준을 구분해 표시합니다.
          </p>
          <div className="mt-2 overflow-x-auto border border-[var(--border)] bg-[var(--surface)]">
            <table className="w-full min-w-[760px] text-xs sm:text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border-strong)] bg-[var(--surface-alt)] text-left text-[11px] text-[var(--dim)]">
                  <th className="px-3 py-2 font-black">제공처</th>
                  <th className="px-3 py-2 font-black">실행 24시간 / 7일</th>
                  <th className="px-3 py-2 font-black">추정 API 호출 24시간 / 7일</th>
                  <th className="px-3 py-2 font-black">실패 7일</th>
                  <th className="px-3 py-2 font-black">마지막 성공</th>
                  <th className="px-3 py-2 font-black">데이터 관측 기준</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {data.providerCalls.map((p) => (
                  <tr key={p.provider}>
                    <td className="px-3 py-2 font-bold">{p.labelKo}</td>
                    <td className="tnum px-3 py-2 font-mono">{p.runs24h} / {p.runs7d}</td>
                    <td className="tnum px-3 py-2 font-mono">
                      약 {p.apiCalls24h.toLocaleString()} / {p.apiCalls7d.toLocaleString()}
                      <span className="block font-sans text-[11px] text-[var(--dim)]">{p.callsPerRunKo}</span>
                    </td>
                    <td className="tnum px-3 py-2 font-mono" style={p.failures7d > 0 ? { color: "var(--bad)" } : undefined}>
                      {p.failures7d}
                    </td>
                    <td className="px-3 py-2 text-[var(--dim)]">
                      {p.lastSuccessAt ? `${fmtKst(p.lastSuccessAt)} · ${relativeTime(p.lastSuccessAt)}` : "없음"}
                      {p.lastError ? <span className="block text-[var(--bad)]">최근 오류: {p.lastError}</span> : null}
                    </td>
                    <td className="px-3 py-2 text-[var(--dim)]">{p.observationKo}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3 className="mt-5 text-sm font-black">시범 운영·7거래일 품질 평가</h3>
          <p className="mt-0.5 text-xs text-[var(--dim)]">
            실제 실행 기록으로 계산합니다. 표본이 부족하거나 독립 비교 기준이 없는 항목은 충족으로 표시하지 않습니다.
          </p>
          <div className="mt-2 overflow-x-auto border border-[var(--border)] bg-[var(--surface)]">
            <table className="w-full min-w-[640px] text-xs sm:text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border-strong)] bg-[var(--surface-alt)] text-left text-[11px] text-[var(--dim)]">
                  <th className="px-3 py-2 font-black">기준</th>
                  <th className="px-3 py-2 font-black">목표</th>
                  <th className="px-3 py-2 font-black">현재</th>
                  <th className="px-3 py-2 font-black">판정</th>
                  <th className="px-3 py-2 font-black">근거</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {data.evaluation.map((row) => (
                  <tr key={row.label}>
                    <td className="px-3 py-2 font-bold">{row.label}</td>
                    <td className="nowrap px-3 py-2">{row.targetKo}</td>
                    <td className="nowrap px-3 py-2 font-bold">{row.currentKo}</td>
                    <td className="nowrap px-3 py-2 font-bold" style={{
                      color: row.status.startsWith("충족") ? "var(--ok)"
                        : row.status === "미충족" ? "var(--bad)" : "var(--warn)",
                    }}>
                      {row.status}
                    </td>
                    <td className="px-3 py-2 leading-relaxed text-[var(--dim)]">{row.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
            <summary className="text-sm font-bold">데이터 품질 감사 점검 항목</summary>
            <ul className="divide-y divide-[var(--border)] py-1">
              {data.auditChecks.map((check) => (
                <li key={check.label} className="py-2">
                  <p className="text-[13px] font-bold">
                    <span style={{ color: check.ok === true ? "var(--ok)" : check.ok === false ? "var(--bad)" : "var(--warn)" }}>
                      {check.ok === true ? "● 충족" : check.ok === false ? "● 미충족" : "● 표본 부족"}
                    </span>{" "}
                    {check.label}
                  </p>
                  <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">{check.evidence}</p>
                </li>
              ))}
            </ul>
          </details>

          <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
            <summary className="text-sm font-bold">최근 자동·수동 실행 기록</summary>
            {data.recentRuns.length === 0 ? (
              <p className="py-3 text-sm text-[var(--dim)]">아직 실행 기록이 없습니다. 정기 작업이 처음 실행되면 여기에 남습니다.</p>
            ) : (
              <ul className="divide-y divide-[var(--border)] py-1">
                {data.recentRuns.map((run) => (
                  <li key={run.id} className="py-2 text-xs leading-relaxed">
                    <span className="font-bold" style={{ color: statusColor(run.status) }}>
                      {STATUS_LABELS[run.status] ?? run.status}
                    </span>{" "}
                    <span className="font-mono font-semibold">{run.jobKey}</span>{" "}
                    <span className="text-[var(--dim)]">
                      {TRIGGER_LABELS[run.trigger] ?? run.trigger} · {fmtKst(run.startedAt)} 한국 시간
                      {run.finishedAt ? ` · 완료 ${fmtKst(run.finishedAt)}` : ""}
                      {run.apiCalls !== null ? ` · API 약 ${run.apiCalls}회` : ""}
                      {run.agentTasks > 0 ? ` · 에이전트 작업 ${run.agentTasks}회` : ""}
                    </span>
                    {run.summary && <span className="block text-[var(--dim)]">{run.summary}</span>}
                    {run.error && <span className="block text-[var(--bad)]">{run.error}</span>}
                  </li>
                ))}
              </ul>
            )}
          </details>

          <WeeklyReportView report={data.weeklyReport} />
        </>
      )}
    </>
  );
}

function WeeklyReportView({ report }: { report: Operations["weeklyReport"] }) {
  if (!report) {
    return (
      <>
        <h3 className="mt-5 text-sm font-black">주간 종합 분석</h3>
        <p className="mt-1 border border-[var(--border)] bg-[var(--surface)] px-3 py-3 text-sm leading-relaxed text-[var(--dim)]">
          아직 생성된 주간 분석이 없습니다. 일요일 한국 시간 오후 6시에 자동 생성되며, 위 작업 목록에서 지금 실행할 수도 있습니다.
        </p>
      </>
    );
  }
  let snapshot: {
    newsCount7d?: number;
    etfWeeklyChangePct?: Record<string, number | null>;
    upcoming?: { date: string; titleKo: string; confirmed: boolean }[];
  } = {};
  try {
    snapshot = JSON.parse(report.snapshotJson) as typeof snapshot;
  } catch {
    snapshot = {};
  }
  return (
    <>
      <h3 className="mt-5 text-sm font-black">{report.title}</h3>
      <div className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
        <p className="text-xs text-[var(--dim)]">
          생성 {fmtKstFull(report.generatedAt)} 한국 시간 · 최근 7일 뉴스 {snapshot.newsCount7d ?? "—"}건
          {snapshot.etfWeeklyChangePct
            ? ` · 추종 ETF 주간 변동 ${Object.entries(snapshot.etfWeeklyChangePct)
                .map(([symbol, value]) => `${symbol} ${value === null ? "이력 없음" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`}`)
                .join(" · ")}`
            : ""}
        </p>
        {report.narrative ? (
          <div className="mt-2 space-y-2 text-sm leading-relaxed">
            {report.narrative.split(/\n{2,}/).map((paragraph, index) => (
              <p key={index} className="whitespace-pre-wrap">{paragraph}</p>
            ))}
          </div>
        ) : (
          <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
            저장 데이터 스냅샷은 생성됐고 서술 분석은 아직 도착하지 않았습니다. 완료되면 여기에 표시됩니다.
          </p>
        )}
        {snapshot.upcoming && snapshot.upcoming.length > 0 && (
          <p className="mt-3 border-t border-[var(--border)] pt-2 text-xs leading-relaxed text-[var(--dim)]">
            다음 일정: {snapshot.upcoming.slice(0, 6).map((e) => `${e.date} ${e.titleKo}${e.confirmed ? "" : " (미확정)"}`).join(" · ")}
          </p>
        )}
      </div>
    </>
  );
}
