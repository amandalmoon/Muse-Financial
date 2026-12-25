// Operations monitoring for Sources & Settings: scheduled job state,
// pause/resume, run-now, success rates, call volume, freshness, pilot
// evaluation and the weekly report. Everything renders from real
// execution records returned by getOperations.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import { SectionTitle, StaleBadge } from "./components";
import { fmtKst, fmtKstFull, relativeTime } from "./lib";
import { fetchOperations } from "./query-scope";

type Operations = Extract<ApiResponse<typeof api, "getOperations">, { unchanged: false }>;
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
  // A job toggle/run only invalidates operations. Other screens
  // refetch on mount (staleTime 0), so blanket invalidation
  // here just re-ran every mounted query (P0-2).
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["operations"] });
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
    ? "반복 실패로 자동 일시 중지 (백오프 후 half-open 자동 재시도)"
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
        {job.slaMinutes !== null && (
          <StaleBadge asOf={job.lastSuccessAt} budgetMinutes={job.slaMinutes} labelKo="마지막 성공" />
        )}
        {job.slaMinutes !== null && job.lastSuccessAt === null && (
          <span className="bg-[var(--bad-bg)] px-1.5 py-px text-[11px] font-bold text-[var(--bad)]">
            성공 기록 없음 · SLA {Math.round(job.slaMinutes / 60)}시간
          </span>
        )}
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
      <p className={`mt-0.5 text-xs leading-relaxed ${job.slaBreached ? "font-bold text-[var(--bad)]" : "text-[var(--dim)]"}`}>
        SLA: {job.slaDetailKo}
      </p>
      {job.deadRun ? (
        <p className="mt-0.5 text-xs font-bold leading-relaxed text-[var(--bad)]">
          죽은 실행 감지: 리스가 만료됐고 하트비트가 제한 시간을 넘겼습니다
          {job.heartbeatAt ? ` (마지막 하트비트 ${relativeTime(job.heartbeatAt)})` : ""}.
          다음 정기 확인에서 실패로 종료하고 재개합니다.
        </p>
      ) : job.leaseState === "active" ? (
        <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
          실행 리스 보유 중 ({job.leaseOwner ?? "소유자 미상"})
          {job.heartbeatAt ? ` · 마지막 하트비트 ${relativeTime(job.heartbeatAt)}` : ""}
          {job.leaseExpiresAt ? ` · 리스 만료 ${fmtKst(job.leaseExpiresAt)} 한국 시간` : ""}
        </p>
      ) : null}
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
    queryFn: fetchOperations,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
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

          <h3 className="mt-5 text-sm font-black">무료 공식 데이터 수집 (일간)</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            FINRA·SEC·CFTC·CBOE·EIA·뉴욕연준·하원 PTR를 하루 1회 수집합니다. 소스별 마지막 성공과
            6시간 중복 방지 게이트는 작업 상태(operation_job_state)에서 읽습니다.
            {data.freeData.lastRunAt
              ? ` 최근 실행 ${fmtKst(data.freeData.lastRunAt)} 한국 시간 · ${STATUS_LABELS[data.freeData.lastStatus ?? ""] ?? data.freeData.lastStatus ?? ""}${data.freeData.lastSummary ? ` · ${data.freeData.lastSummary}` : ""}`
              : " 아직 실행 기록이 없습니다."}
            {data.freeData.leaseState === "active"
              ? ` 지금 수집 리스를 보유 중입니다${data.freeData.heartbeatAt ? ` (마지막 하트비트 ${relativeTime(data.freeData.heartbeatAt)})` : ""}.`
              : ""}
          </p>
          <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.freeData.sources.map((source) => (
              <li key={source.source} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                <span className="font-bold">{source.labelKo}</span>
                <span className="text-[var(--dim)]">
                  {source.lastSuccessAt
                    ? `마지막 성공 ${fmtKst(source.lastSuccessAt)} 한국 시간 (${relativeTime(source.lastSuccessAt)})`
                    : "성공 기록 없음"}
                  {source.gateUntil && new Date(source.gateUntil).getTime() > Date.now()
                    ? ` · 중복 방지 게이트 ${fmtKst(source.gateUntil)}까지`
                    : ""}
                </span>
              </li>
            ))}
          </ul>

          <PersistenceSection persistence={data.persistence} setNotice={setNotice} />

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
                      {p.lastSuccessAt && (
                        <span className="mt-0.5 block">
                          <StaleBadge asOf={p.lastSuccessAt} budgetMinutes={48 * 60} labelKo="마지막 성공" />
                        </span>
                      )}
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
          <ActionCatalogSection />
          <IntegritySection />
          <P22MeasurementSection />
          <SecurityMasterSection setNotice={setNotice} />
          <GradeHistorySection setNotice={setNotice} />
          <AttributeHistorySection setNotice={setNotice} />
          <PointInTimeSection />
          <FrozenResearchSection />
          <ObservabilitySection setNotice={setNotice} />
          <CompletenessSection />
          <OperationsVerificationSection setNotice={setNotice} />
        </>
      )}
      <EmptyLoopSection />
    </>
  );
}

// Regression bundle: whether the P1-3 snapshot cache and the P1-4
// server-canonical shell state actually landed in this store. Both
// were once reported complete from sandbox verification while the
// real store was empty; this section reads the real rows, and the
// button runs the two cached computations once to fill them.
function PersistenceSection({ persistence, setNotice }: {
  persistence: Operations["persistence"];
  setNotice: (m: string) => void;
}) {
  const queryClient = useQueryClient();
  const warm = useMutation({
    mutationFn: () => api.warmAnalysisSnapshots({}),
    onSuccess: (result) => setNotice(result.noteKo),
    onError: () => setNotice("스냅샷을 채우지 못했습니다. 기존 데이터는 유지됩니다."),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });
  const shell = persistence.shellState;
  return (
    <>
      <h3 className="mt-5 text-sm font-black">저장 상태 검증 (스냅샷 캐시·서버 정본)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        아래는 실제 저장소의 행을 읽은 값입니다. 화면 열기는 저장본만 읽습니다.
        입력이 바뀌면 마지막 정상본을 기준시점과 함께 표시하고, 재계산은 수집
        파이프라인(수집 후 워밍·예약 운영)에서 일어납니다.
      </p>
      <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
        {persistence.snapshots.map((snap) => (
          <li key={snap.cacheKey}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
            <span className="font-bold">{snap.labelKo}</span>
            <span className="font-mono text-[var(--dim)]">{snap.cacheKey}</span>
            {snap.exists ? (
              <span className="text-[var(--dim)]">
                저장됨 · 계산 {snap.computedAt ? `${fmtKst(snap.computedAt)} 한국 시간` : "—"}
                {snap.payloadBytes !== null
                  ? ` · ${(snap.payloadBytes / 1024).toFixed(0)}KB` : ""}
                {" · "}
                <span className={snap.fingerprintMatches ? "font-bold text-[var(--ok)]" : "font-bold text-[var(--warn)]"}>
                  {snap.fingerprintMatches ? "현재 입력과 일치 (최신)" : "입력 변경됨 (마지막 정상본 표시 중)"}
                  {snap.ageMinutes !== null ? ` · 나이 ${snap.ageMinutes}분 / SLA ${snap.slaMinutes}분` : ""}
                  {snap.slaBreached ? " · SLA 초과" : ""}
                </span>
              </span>
            ) : (
              <span className="font-bold text-[var(--bad)]">저장된 스냅샷 없음</span>
            )}
          </li>
        ))}
        <li className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
          <span className="font-bold">서버 정본 화면 상태</span>
          {shell.exists ? (
            <span className="text-[var(--dim)]">
              저장됨 · 화면 {shell.screen ?? "—"} · 버전 {shell.version ?? "—"}
              {shell.updatedAt ? ` · ${fmtKst(shell.updatedAt)} 한국 시간` : ""}
            </span>
          ) : (
            <span className="font-bold text-[var(--warn)]">
              아직 저장된 정본 없음 — 화면을 열거나 이동하면 현재 화면이 정본으로 저장됩니다
            </span>
          )}
        </li>
      </ul>
      <button
        type="button"
        disabled={warm.isPending}
        onClick={() => warm.mutate()}
        aria-label="스냅샷 캐시 지금 채우기"
        className="mt-2 border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50"
      >
        {warm.isPending ? "계산 중…" : "스냅샷 캐시 지금 채우기"}
      </button>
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

// P1-1: every published action classified read/write/collect/
// ingest/research, with the protection enforced for high-risk ones.
function ActionCatalogSection() {
  const catalog = useQuery({
    queryKey: ["actionCatalog"],
    queryFn: () => api.getActionCatalog({}),
    staleTime: 10 * 60_000,
  });
  const data = catalog.data;
  const risky = data?.entries.filter((e) => e.risk !== null) ?? [];
  return (
    <>
      <h3 className="mt-5 text-sm font-black">액션 분류와 고위험 보호</h3>
      {catalog.isPending && (
        <p className="mt-1 text-xs text-[var(--dim)]">분류표를 불러오는 중입니다…</p>
      )}
      {data && (
        <>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            공개 액션 {data.total}개:{" "}
            {data.counts.map((c) => `${c.labelKo} ${c.count}`).join(" · ")}. {data.noteKo}
          </p>
          <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {risky.map((entry) => (
              <li key={entry.name}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                <span className="font-mono font-bold">{entry.name}</span>
                <span className={entry.risk === "destructive"
                  ? "font-bold text-[var(--bad)]" : "font-bold text-[var(--warn)]"}>
                  {entry.risk === "destructive" ? "파괴적 삭제" : "고비용"}
                </span>
                <span className="text-[var(--dim)]">{entry.protectionKo}</span>
              </li>
            ))}
          </ul>
          <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <summary className="text-xs font-bold">전체 분류표 ({data.total}개)</summary>
            <ul className="mt-2 divide-y divide-[var(--border)]">
              {data.entries.map((entry) => (
                <li key={entry.name}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-xs leading-relaxed">
                  <span className="font-mono font-bold">{entry.name}</span>
                  <span className="font-bold">{entry.categoryLabelKo}</span>
                  <span className="text-[var(--dim)]">{entry.protectionKo}</span>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </>
  );
}

// P1-2: FK/CHECK/unique integrity registry audit. Violations are
// counted live against the same registry migration 0029 enforces;
// deferred constraints are named with their reason and counts.
function IntegritySection() {
  const audit = useQuery({
    queryKey: ["integrityAudit"],
    queryFn: () => api.getIntegrityAudit({ includeDdl: false }),
    staleTime: 10 * 60_000,
  });
  const data = audit.data;
  const nonzero = data?.checks.filter((c) => c.violations > 0) ?? [];
  return (
    <>
      <h3 className="mt-5 text-sm font-black">데이터 무결성 (FK·CHECK)</h3>
      {audit.isPending && (
        <p className="mt-1 text-xs text-[var(--dim)]">무결성 검사를 실행하는 중입니다…</p>
      )}
      {data && (
        <>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            제약 검사 {data.checks.length}건 · 위반 합계{" "}
            <strong className={data.totalViolations === 0 ? "text-[var(--ok)]" : "text-[var(--bad)]"}>
              {data.totalViolations.toLocaleString()}건
            </strong>
            . {data.noteKo}
          </p>
          {nonzero.length > 0 && (
            <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
              {nonzero.map((check) => (
                <li key={check.name}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                  <span className="font-mono font-bold">{check.name}</span>
                  <span className="font-bold text-[var(--bad)]">위반 {check.violations.toLocaleString()}건</span>
                  <span className="text-[var(--dim)]">{check.detailKo}</span>
                </li>
              ))}
            </ul>
          )}
          <ul className="mt-2 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
            {data.deferredKo.map((note) => <li key={note}>· 보류: {note}</li>)}
          </ul>
          <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <summary className="text-xs font-bold">전체 검사 결과 ({data.checks.length}건)</summary>
            <ul className="mt-2 divide-y divide-[var(--border)]">
              {data.checks.map((check) => (
                <li key={check.name}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-xs leading-relaxed">
                  <span className="font-bold">{check.kind === "fk" ? "FK" : check.kind === "unique" ? "유니크" : "CHECK"}</span>
                  <span className="font-mono">{check.name}</span>
                  <span className={check.violations === 0 ? "text-[var(--ok)]" : "font-bold text-[var(--bad)]"}>
                    {check.violations === 0 ? "위반 없음" : `위반 ${check.violations.toLocaleString()}건`}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </>
  );
}

// P2-2a: point-in-time / security-master measurement. Read-only
// aggregates over the big tables, so it runs on demand only.
function P22MeasurementSection() {
  const [run, setRun] = useState(false);
  const measurement = useQuery({
    queryKey: ["p22Measurement"],
    queryFn: () => api.getP22Measurement({}),
    enabled: run,
    staleTime: 10 * 60_000,
  });
  const data = measurement.data;
  const groups = data ? [...new Set(data.metrics.map((x) => x.group))] : [];
  return (
    <>
      <h3 className="mt-5 text-sm font-black">시점 이력·보안 마스터 측정 (P2-2a)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        티커 재사용 흔적, 13F CUSIP 연결 일관성, 재무 공시일 커버리지, 등급 변경
        대리 지표를 실제 저장소에서 집계합니다. 읽기 전용이며 대용량 테이블을
        훑으므로 버튼을 눌렀을 때만 실행합니다.
      </p>
      <button
        type="button"
        onClick={() => { setRun(true); if (run) void measurement.refetch(); }}
        disabled={measurement.isFetching}
        className="mt-2 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
      >
        {measurement.isFetching ? "측정 중…" : run ? "다시 측정" : "측정 실행"}
      </button>
      {measurement.isError && (
        <p className="mt-1 text-xs text-[var(--bad)]">측정에 실패했습니다. 다시 시도해 주세요.</p>
      )}
      {data && (
        <>
          <p className="mt-2 text-xs text-[var(--dim)]">
            측정 시각 {fmtKstFull(data.measuredAt)} 한국 시간
          </p>
          <ul className="mt-1 space-y-1 text-xs leading-relaxed">
            {data.findingsKo.map((finding) => <li key={finding}>· {finding}</li>)}
          </ul>
          {groups.map((group) => (
            <div key={group} className="mt-3">
              <h4 className="text-xs font-black">{group}</h4>
              <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
                {data.metrics.filter((x) => x.group === group).map((metric) => (
                  <li key={metric.labelKo}
                    className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                    <span className="font-bold">{metric.labelKo}</span>
                    <span className="tnum font-black">{metric.value.toLocaleString()}</span>
                    {metric.detailKo && <span className="text-[var(--dim)]">{metric.detailKo}</span>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {data.sharedCikExamples.length > 0 && (
            <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">공유 CIK 예시 (상위 {data.sharedCikExamples.length}개)</summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.sharedCikExamples.map((example) => (
                  <li key={example.cik} className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">CIK {example.cik}</span>{" "}
                    <span className="font-bold">{example.symbols}</span>{" "}
                    <span className="text-[var(--dim)]">{example.names}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </>
  );
}

// P2-2b/P2-2e: security master status. Reads the real stored rows
// (issued security_ids, confirmed vs candidate links, FTD CUSIP
// evidence state, review samples); buttons re-run the idempotent
// issuance/reconciliation and the SEC FTD evidence collection +
// CUSIP confirmation.
function SecurityMasterSection({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["securityMaster"],
    queryFn: () => api.getSecurityMaster({}),
    staleTime: 60_000,
  });
  const sync = useMutation({
    mutationFn: () => api.syncSecurityMaster({}),
    onSuccess: (result) => {
      setNotice(
        `보안 마스터 동기화 완료: 신규 발급 ${result.issued.toLocaleString()}개, 전체 ${result.securitiesTotal.toLocaleString()}개, 13F 후보 연결 ${result.candidateCusipLinks.toLocaleString()}개, 미연결 CUSIP ${result.unlinkedCusips.toLocaleString()}개.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["securityMaster"] });
    },
    onError: () => setNotice("보안 마스터 동기화에 실패했습니다. 기존 데이터는 유지됩니다."),
  });
  const collectCusip = useMutation({
    mutationFn: () => api.collectCusipLinks({
      maxFiles: 24, idempotencyKey: crypto.randomUUID(),
    }),
    onSuccess: (result) => {
      setNotice(`CUSIP 수집·확정 완료: ${result.detailKo}`);
      void queryClient.invalidateQueries({ queryKey: ["securityMaster"] });
    },
    onError: () => setNotice("CUSIP 수집·확정에 실패했습니다. 기존 확정 연결은 유지됩니다."),
  });
  const data = status.data;
  const rows: [string, number, string][] = data ? [
    ["발급된 보안 ID", data.securitiesTotal, `상장 ${data.statusListed.toLocaleString()} · 미확인 ${data.statusUnknown.toLocaleString()} · 상장폐지 확정 ${data.statusDelisted.toLocaleString()}`],
    ["CIK 보유", data.withCik, `CIK 없음 ${data.withoutCik.toLocaleString()}개는 티커+거래소로 초기 정체성`],
    ["CUSIP 확정", data.withCusip, `SEC FTD 상호 최신 관측 1:1만 확정 · 관측 쌍 ${data.cusip.observationPairs.toLocaleString()}건, 처리 파일 ${data.cusip.processedPeriods.toLocaleString()}개${data.cusip.latestProcessedPeriod ? ` (최신 ${data.cusip.latestProcessedPeriod})` : ""}${data.cusip.missingPeriods.length > 0 ? ` · 미발행 ${data.cusip.missingPeriods.join("·")}` : ""}`],
    ["유니버스 보안 ID 연결", data.universeStamped, `전체 ${data.universeMembers.toLocaleString()}개 중 미연결 ${data.universeMissing.toLocaleString()}개`],
    ["티커 구간", data.tickerIntervals, `현재 티커 ${data.currentTickers.toLocaleString()}개`],
    ["확정 연결", data.confirmedLinks, "CIK·티커·CUSIP 정체성 근거"],
    ["후보 연결 (13F 이름 매칭)", data.candidateLinks, `후보 CUSIP ${data.candidateCusips.toLocaleString()}개 — 확정 아님`],
    ["13F 행 보안 ID 확정", data.holdingsStamped, `전체 ${data.holdingsRows.toLocaleString()}행 · 확정 CUSIP ${data.cusip.confirmedHoldingsCusips.toLocaleString()}/${data.cusip.holdingsCusips.toLocaleString()}개`],
    ["13F 미확정 CUSIP 분류", data.cusip.holdingsCusips - data.cusip.confirmedHoldingsCusips, `모호 ${data.cusip.ambiguousHoldingsCusips.toLocaleString()}개 · 유니버스 외 종목(ETF 등) ${data.cusip.observedNotInUniverseHoldingsCusips.toLocaleString()}개 · FTD 미관측 ${data.cusip.unobservedHoldingsCusips.toLocaleString()}개 — 비워 둠`],
    ["이름 매칭·확정 티커 불일치", data.cusip.nameMatchDisagreements, "우선주·주식 종류 등 이름 매칭 오류. 기존 심볼 보존, 검토 목록"],
    ["확정 후 증거 충돌", data.cusip.confirmedNowConflicting, "자동 해제하지 않음, 검토 목록"],
    ["유니버스에 없는 일봉 티커", data.orphanPriceTickers, "검토 목록"],
    ["CIK 충돌", data.cikConflicts, "자동 병합하지 않음"],
    ["현재 티커 불일치", data.tickerMismatches, "자동으로 구간을 닫지 않음"],
  ] : [];
  return (
    <>
      <h3 className="mt-5 text-sm font-black">보안 마스터·13F CUSIP 연결 (P2-2b·P2-2e)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        티커 문자열 위에 내부 보안 ID를 발급해 티커 변경·재사용과 복수 주식
        종류를 구분합니다. 13F CUSIP은 SEC FTD 공식 파일의 심볼·CUSIP 쌍 중
        상호 최신 관측이 1:1인 경우만 확정하고, 이름 매칭은 후보로 남깁니다.
        목록 갱신과 일간 무료 데이터 수집에서 자동 동기화·누적되며, 모호한
        연결은 자동 병합하지 않고 검토 목록으로 남깁니다.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => sync.mutate()}
          disabled={sync.isPending}
          className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
        >
          {sync.isPending ? "동기화 중…" : "보안 마스터 동기화"}
        </button>
        <button
          type="button"
          onClick={() => collectCusip.mutate()}
          disabled={collectCusip.isPending}
          className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
        >
          {collectCusip.isPending ? "FTD 수집·확정 중…" : "SEC FTD CUSIP 수집·확정"}
        </button>
      </div>
      {status.isFetching && !data && (
        <p className="mt-1 text-xs text-[var(--dim)]">보안 마스터 상태를 읽는 중입니다…</p>
      )}
      {status.isError && (
        <p className="mt-1 text-xs text-[var(--bad)]">상태를 읽지 못했습니다. 다시 시도해 주세요.</p>
      )}
      {data && (
        <>
          {data.lastSync && (
            <p className="mt-2 text-xs text-[var(--dim)]">
              마지막 동기화 {fmtKstFull(data.lastSync.syncedAt)} 한국 시간 · 신규 발급{" "}
              {data.lastSync.issued.toLocaleString()}개
            </p>
          )}
          <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {rows.map(([label, value, detail]) => (
              <li key={label}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                <span className="font-bold">{label}</span>
                <span className="tnum font-black">{value.toLocaleString()}</span>
                <span className="text-[var(--dim)]">{detail}</span>
              </li>
            ))}
          </ul>
          <ul className="mt-2 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
            {data.notesKo.map((note) => <li key={note}>· {note}</li>)}
          </ul>
          {data.cikLessSamples.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                CIK 없는 상장 보통주·ADR 예시 ({data.cikLessSamples.length}개)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.cikLessSamples.map((sample) => (
                  <li key={sample.symbol} className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{sample.symbol}</span>{" "}
                    <span>{sample.name}</span>{" "}
                    <span className="text-[var(--dim)]">{sample.exchange}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.tickerChangeCandidates.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                티커 변경 후보 — 같은 CIK·종류, 한쪽만 상장 ({data.tickerChangeCandidates.length}건)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.tickerChangeCandidates.map((candidate) => (
                  <li key={`${candidate.cik}-${candidate.listedSymbol}-${candidate.unlistedSymbol}`}
                    className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">CIK {candidate.cik}</span>{" "}
                    <span className="font-bold">{candidate.unlistedSymbol} → {candidate.listedSymbol}?</span>{" "}
                    <span className="text-[var(--dim)]">
                      {candidate.securityType} · 자동 병합하지 않음, 검토 필요
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.cusip.disagreementSamples.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                이름 매칭 심볼 ≠ CUSIP 확정 티커 ({data.cusip.nameMatchDisagreements.toLocaleString()}건 중 예시)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.cusip.disagreementSamples.map((sample) => (
                  <li key={sample.cusip} className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{sample.cusip}</span>{" "}
                    <span>이름 매칭 {sample.nameMatchedSymbol} → 확정 {sample.confirmedTicker}</span>{" "}
                    <span className="text-[var(--dim)]">
                      기존 심볼은 보존, 보안 ID는 확정 티커 기준
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.cusip.ambiguousSamples.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                모호해 확정하지 않은 13F CUSIP 예시 ({data.cusip.ambiguousSamples.length}개)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.cusip.ambiguousSamples.map((sample) => (
                  <li key={sample.cusip} className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{sample.cusip}</span>{" "}
                    <span>{sample.issuerName}</span>{" "}
                    <span className="text-[var(--dim)]">
                      최신 관측 심볼 {sample.symbols || "없음"} · 확정하지 않음
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.orphanSamples.length > 0 && (
            <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
              유니버스에 없는 일봉 티커 예시: {data.orphanSamples.join(", ")}
            </p>
          )}
        </>
      )}
    </>
  );
}

// P2-2c: grade / universe-composition history. Recording starts from
// the baseline written by the first record run; earlier intervals are
// "시점 정보 없음" and are never backfilled with current values.
function GradeHistorySection({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["gradeHistory"],
    queryFn: () => api.getGradeUniverseHistory({}),
    staleTime: 60_000,
  });
  const record = useMutation({
    mutationFn: () => api.recordGradeUniverseHistory({}),
    onSuccess: (result) => {
      setNotice(
        `등급·유니버스 이력 기록 완료: 기준선 등급 ${result.baselineGradeRows.toLocaleString()}행, 등급 변경 ${result.gradeChanges.toLocaleString()}건, 편입 ${result.addedEvents.toLocaleString()}건, 제외 ${result.removedEvents.toLocaleString()}건. 전체 등급 이력 ${result.gradeHistoryRows.toLocaleString()}행, 사건 이력 ${result.universeHistoryRows.toLocaleString()}행.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["gradeHistory"] });
    },
    onError: () => setNotice("이력 기록에 실패했습니다. 기존 데이터는 유지됩니다."),
  });
  const data = status.data;
  const confirmed = data?.currentByKindGrade.filter((r) => r.gradeKind === "confirmed") ?? [];
  const provisional = data?.currentByKindGrade.filter((r) => r.gradeKind === "provisional") ?? [];
  const sum = (rows: { count: number }[]) => rows.reduce((a, r) => a + r.count, 0);
  const kindDetail = (rows: typeof confirmed) =>
    rows.map((r) => `${r.gradeLabelKo} ${r.count.toLocaleString()}`).join(" · ") || "없음";
  const eventCount = (event: string) =>
    data?.eventsByType.find((r) => r.event === event)?.count ?? 0;
  const rows: [string, number, string][] = data ? [
    ["현재 확정 등급 구간", sum(confirmed), kindDetail(confirmed)],
    ["현재 임시 등급 구간", sum(provisional), kindDetail(provisional)],
    ["등급 이력 전체 행", data.gradeHistoryRows, `분류 기준 ${data.criteriaVersion}`],
    ["등급 변경 사건", data.gradeChangesTotal, "확정·임시 합산, 임시 등급은 당일 거래량으로 자주 바뀔 수 있음"],
    ["구성 기준선", eventCount("baseline"), "기록 시작 시점 구성 (편입 시점 아님)"],
    ["편입 사건", eventCount("added"), "기록 시작 후 목록에 처음·다시 등장"],
    ["제외 사건", eventCount("removed"), "목록에서 사라짐 (상장폐지로 단정하지 않음)"],
    ["티커 변경 사건", eventCount("ticker_change"), "같은 보안 ID에 새 티커가 연결될 때만"],
  ] : [];
  return (
    <>
      <h3 className="mt-5 text-sm font-black">등급·유니버스 이력 (P2-2c)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        등급과 유니버스 구성을 지금부터 시점 이력으로 쌓습니다. 목록 갱신과
        등급 재계산 때마다 자동 기록되며, 값이 바뀐 종목만 새 구간이
        생깁니다. 기록 시작 이전 구간은 시점 정보 없음으로 두고 현재 값으로
        소급해 채우지 않습니다.
      </p>
      <button
        type="button"
        onClick={() => record.mutate()}
        disabled={record.isPending}
        className="mt-2 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
      >
        {record.isPending ? "기록 중…" : "이력 기록 실행"}
      </button>
      {status.isFetching && !data && (
        <p className="mt-1 text-xs text-[var(--dim)]">이력 상태를 읽는 중입니다…</p>
      )}
      {status.isError && (
        <p className="mt-1 text-xs text-[var(--bad)]">상태를 읽지 못했습니다. 다시 시도해 주세요.</p>
      )}
      {data && (
        <>
          <p className="mt-2 text-xs text-[var(--dim)]">
            {data.recordingStartedAt
              ? `기록 시작 ${fmtKstFull(data.recordingStartedAt)} 한국 시간 · 그 이전은 시점 정보 없음`
              : "아직 기록이 시작되지 않았습니다. 이력 기록을 실행하면 현재 등급·구성이 기준선으로 남습니다."}
          </p>
          <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {rows.map(([label, value, detail]) => (
              <li key={label}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                <span className="font-bold">{label}</span>
                <span className="tnum font-black">{value.toLocaleString()}</span>
                <span className="text-[var(--dim)]">{detail}</span>
              </li>
            ))}
          </ul>
          {data.recentGradeChanges.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                최근 등급 변경 ({data.recentGradeChanges.length}건)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.recentGradeChanges.map((change, i) => (
                  <li key={`${change.ticker}-${change.eventAt}-${i}`}
                    className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{change.ticker}</span>{" "}
                    <span>{change.detail ?? `${change.prevValue ?? "없음"} → ${change.newValue ?? "없음"}`}</span>{" "}
                    <span className="text-[var(--dim)]">{fmtKstFull(change.eventAt)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.recentCompositionEvents.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                최근 편입·제외·티커 변경 ({data.recentCompositionEvents.length}건)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.recentCompositionEvents.map((event, i) => (
                  <li key={`${event.ticker}-${event.eventAt}-${i}`}
                    className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{event.ticker}</span>{" "}
                    <span className="font-bold">
                      {event.event === "added" ? "편입" : event.event === "removed" ? "제외" : "티커 변경"}
                    </span>{" "}
                    <span className="text-[var(--dim)]">
                      {event.detail ?? ""} · {fmtKstFull(event.eventAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <ul className="mt-2 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
            {data.notesKo.map((note) => <li key={note}>· {note}</li>)}
          </ul>
        </>
      )}
    </>
  );
}

// Stage 4: shares / market-cap / index-membership / classification
// history accumulation. Same baseline honesty as grade history:
// recording starts now, earlier intervals stay "시점 정보 없음".
function AttributeHistorySection({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["attributeHistory"],
    queryFn: () => api.getAttributeHistory({}),
    staleTime: 60_000,
  });
  const record = useMutation({
    mutationFn: () => api.recordAttributeHistory({}),
    onSuccess: (result) => {
      setNotice(
        `속성 이력 기록 완료${result.baseline ? " (기준선)" : ""}: 주식수 구간 ${result.sharesIntervalsOpened.toLocaleString()}건, 시가총액 관측 ${result.marketCapObservationsWritten.toLocaleString()}건, 지수 편입 ${result.indexIntervalsOpened.toLocaleString()}건·제외 ${result.indexIntervalsClosed.toLocaleString()}건, 분류 구간 ${result.classificationIntervalsOpened.toLocaleString()}건.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["attributeHistory"] });
    },
    onError: () => setNotice("속성 이력 기록에 실패했습니다. 기존 데이터는 유지됩니다."),
  });
  const data = status.data;
  const rows: [string, string, string][] = data ? [
    ["발행주식수 구간", `${data.shares.currentIntervals.toLocaleString()}종목 현재 · 전체 ${data.shares.rows.toLocaleString()}행`,
      `핵심·확장급 보유 ${data.shares.coreExtendedWithShares.toLocaleString()}/${data.shares.coreExtendedTotal.toLocaleString()}종목 (순환 수집으로 확대 중)`],
    ["시가총액 관측", `${data.marketCap.rows.toLocaleString()}행 · 관측일 ${data.marketCap.observationDates.toLocaleString()}일`,
      data.marketCap.latestDate
        ? `최신 관측 ${data.marketCap.latestDate} ${data.marketCap.latestDateSecurities.toLocaleString()}종목 · Nasdaq 벤더 ${data.marketCap.nasdaqRows.toLocaleString()}행, 주식수×가격 파생 ${data.marketCap.derivedRows.toLocaleString()}행`
        : "아직 관측 없음"],
    ["S&P 500 구성 구간", `현재 ${data.indexMembership.currentMembers.toLocaleString()}종목 · 전체 ${data.indexMembership.rows.toLocaleString()}행`,
      `기록 시작 후 편입 ${data.indexMembership.additions.toLocaleString()}건 · 제외 ${data.indexMembership.removals.toLocaleString()}건 (기준선은 편입 시점 아님)`],
    ["섹터·산업 분류 구간", `GICS 현재 ${data.classification.currentGics.toLocaleString()}종목 · Nasdaq 현재 ${data.classification.currentNasdaq.toLocaleString()}종목`,
      `전체 ${data.classification.rows.toLocaleString()}행, 기록 시작 후 변경 ${data.classification.changes.toLocaleString()}건`],
  ] : [];
  return (
    <>
      <h3 className="mt-5 text-sm font-black">주식수·시가총액·지수·분류 이력 (4단계)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        발행주식수·S&P 500 구성·섹터/산업 분류는 구간으로, 시가총액은
        산출 방식(Nasdaq 벤더 값 대 발행주식수×가격 파생)을 남긴 관측일
        단위 관측으로 쌓습니다. 목록 갱신과 주식수 수집 때마다 자동
        기록되며, 값이 바뀐 종목만 새 구간이 생깁니다. 기록 시작 이전
        구간은 시점 정보 없음으로 두고 현재 값으로 소급해 채우지
        않습니다.
      </p>
      <button
        type="button"
        onClick={() => record.mutate()}
        disabled={record.isPending}
        className="mt-2 border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
      >
        {record.isPending ? "기록 중…" : "속성 이력 기록 실행"}
      </button>
      {status.isFetching && !data && (
        <p className="mt-1 text-xs text-[var(--dim)]">이력 상태를 읽는 중입니다…</p>
      )}
      {status.isError && (
        <p className="mt-1 text-xs text-[var(--bad)]">상태를 읽지 못했습니다. 다시 시도해 주세요.</p>
      )}
      {data && (
        <>
          <p className="mt-2 text-xs text-[var(--dim)]">
            {data.recordingStartedAt
              ? `기록 시작 ${fmtKstFull(data.recordingStartedAt)} 한국 시간 · 그 이전은 시점 정보 없음`
              : "아직 기록이 시작되지 않았습니다. 이력 기록을 실행하면 현재 값이 기준선으로 남습니다."}
          </p>
          <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {rows.map(([label, value, detail]) => (
              <li key={label}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2 text-xs leading-relaxed">
                <span className="font-bold">{label}</span>
                <span className="tnum font-black">{value}</span>
                <span className="text-[var(--dim)]">{detail}</span>
              </li>
            ))}
          </ul>
          {data.recentIndexEvents.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                최근 S&P 500 편입·제외 ({data.recentIndexEvents.length}건)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.recentIndexEvents.map((event, i) => (
                  <li key={`${event.ticker}-${event.eventAt}-${i}`}
                    className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{event.ticker}</span>{" "}
                    <span className="font-bold">
                      {event.event === "added" ? "편입" : "제외"}
                    </span>{" "}
                    <span className="text-[var(--dim)]">
                      {event.detail ?? ""} · {fmtKstFull(event.eventAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.recentClassificationChanges.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                최근 분류 변경 ({data.recentClassificationChanges.length}건)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.recentClassificationChanges.map((change, i) => (
                  <li key={`${change.ticker}-${change.validFrom}-${i}`}
                    className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{change.ticker}</span>{" "}
                    <span>
                      {change.taxonomy === "gics" ? "GICS" : "Nasdaq"}{" "}
                      {change.sector ?? "—"}
                      {change.industry ? ` · ${change.industry}` : ""}
                    </span>{" "}
                    <span className="text-[var(--dim)]">{fmtKstFull(change.validFrom)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.recentSharesChanges.length > 0 && (
            <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
              <summary className="text-xs font-bold">
                최근 발행주식수 변경 ({data.recentSharesChanges.length}건)
              </summary>
              <ul className="mt-2 divide-y divide-[var(--border)]">
                {data.recentSharesChanges.map((change, i) => (
                  <li key={`${change.ticker}-${change.validFrom}-${i}`}
                    className="py-1.5 text-xs leading-relaxed">
                    <span className="font-mono font-bold">{change.ticker}</span>{" "}
                    <span className="tnum">
                      {change.sharesOutstanding.toLocaleString()}주
                    </span>{" "}
                    <span className="text-[var(--dim)]">
                      기준일 {change.periodEnd ?? "—"} · 공시 {change.filed ?? "—"}
                      {" "}· 기록 {fmtKstFull(change.validFrom)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <ul className="mt-2 space-y-1 text-xs leading-relaxed text-[var(--dim)]">
            {data.notesKo.map((note) => <li key={note}>· {note}</li>)}
          </ul>
        </>
      )}
    </>
  );
}

// P2-2d: point-in-time read. Pick a ticker and a basis date; only
// values knowable on that date come back (financials by filing date,
// consensus by revision as_of, grade/universe by recorded interval).
// Intervals before recording started read "시점 정보 없음" — current
// values are shown only in the explicit latest-now comparison column.
function fmtPitValue(value: number, unit: string): string {
  if (unit === "USD") {
    const abs = Math.abs(value);
    if (abs >= 1e12) return `$${(value / 1e12).toLocaleString("ko-KR", { maximumFractionDigits: 2 })}조`;
    if (abs >= 1e8) return `$${(value / 1e8).toLocaleString("ko-KR", { maximumFractionDigits: 1 })}억`;
    return `$${value.toLocaleString("ko-KR", { maximumFractionDigits: 0 })}`;
  }
  return value.toLocaleString("ko-KR", { maximumFractionDigits: 2 });
}

function PointInTimeSection() {
  const yearAgo = new Date(Date.now() - 365 * 86_400_000)
    .toISOString().slice(0, 10);
  const [tickerInput, setTickerInput] = useState("AAPL");
  const [dateInput, setDateInput] = useState(yearAgo);
  const [submitted, setSubmitted] = useState<{ ticker: string; asOfDate: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["pointInTime", submitted?.ticker, submitted?.asOfDate],
    queryFn: () => api.getPointInTime(submitted as { ticker: string; asOfDate: string }),
    enabled: submitted !== null,
    staleTime: 60_000,
  });
  const data = query.data;
  const submit = () => {
    const ticker = tickerInput.trim().toUpperCase();
    if (!ticker) {
      setFormError("티커를 입력해 주세요.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateInput)) {
      setFormError("기준일을 YYYY-MM-DD 형식으로 입력해 주세요.");
      return;
    }
    setFormError(null);
    setSubmitted({ ticker, asOfDate: dateInput });
  };
  const gradeLine = (kind: string) => {
    const grade = data?.grades.find((row) => row.kind === kind);
    if (!grade || grade.state !== "known") return "시점 정보 없음";
    return `${grade.gradeLabelKo} (구간 ${grade.validFrom ? fmtKstFull(grade.validFrom) : "—"}부터`
      + `${grade.validTo ? ` ${fmtKstFull(grade.validTo)}까지` : ", 현재 구간"})`;
  };
  return (
    <>
      <h3 className="mt-5 text-sm font-black">시점 조회 (P2-2d)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        기준일에 알 수 있었던 값만 조회합니다. 재무는 공시일, 컨센서스는 개정
        스냅샷 시각, 등급·구성은 기록된 구간이 기준을 정하고, 기준일 이후
        기록은 제외 건수로만 셉니다. 기록이 없는 구간은 현재 값으로 채우지
        않고 시점 정보 없음으로 표시합니다.
      </p>
      <form
        className="mt-2 flex flex-wrap items-end gap-2"
        onSubmit={(event) => { event.preventDefault(); submit(); }}
      >
        <label className="flex flex-col gap-1 text-xs font-bold">
          티커
          <input
            value={tickerInput}
            onChange={(event) => setTickerInput(event.target.value)}
            {...FIELDS.getPointInTime.ticker}
            aria-label="시점 조회 티커"
            className="w-28 border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 font-mono text-sm uppercase"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs font-bold">
          기준일
          <input
            type="date"
            value={dateInput}
            onChange={(event) => setDateInput(event.target.value)}
            aria-label="시점 조회 기준일"
            className="border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
          />
        </label>
        <button
          type="submit"
          disabled={query.isFetching}
          className="border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold disabled:opacity-50"
        >
          {query.isFetching ? "조회 중…" : "시점 조회"}
        </button>
      </form>
      {formError && <p className="mt-1 text-xs text-[var(--bad)]">{formError}</p>}
      {query.isError && (
        <p className="mt-1 text-xs text-[var(--bad)]">
          시점 조회에 실패했습니다. 티커와 기준일을 확인해 주세요.
        </p>
      )}
      {data && (
        <div className="mt-2 text-xs leading-relaxed">
          <p>
            <span className="font-mono font-black">{data.ticker}</span>{" "}
            {data.security.issuerName ?? "발행사 미확인"} · 기준일{" "}
            <span className="font-bold">{data.asOfDate}</span>
            {data.security.securityId !== null
              && ` · 보안 ID ${data.security.securityId}`}
            {data.security.cik && ` · CIK ${data.security.cik}`}
          </p>
          <p className="mt-0.5 text-[var(--dim)]">{data.security.identityNoteKo}</p>
          <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            <li className="px-3 py-2">
              <span className="font-bold">확정 등급</span>{" "}
              <span className="text-[var(--dim)]">{gradeLine("confirmed")}</span>
            </li>
            <li className="px-3 py-2">
              <span className="font-bold">임시 등급</span>{" "}
              <span className="text-[var(--dim)]">{gradeLine("provisional")}</span>
            </li>
            <li className="px-3 py-2">
              <span className="font-bold">유니버스 구성</span>{" "}
              <span className="text-[var(--dim)]">
                {data.universe.state === "known"
                  ? `${data.universe.listedState ? "상장 구성" : "목록 외"} (${data.universe.event}, ${data.universe.eventAt ? fmtKstFull(data.universe.eventAt) : "—"})`
                  : "시점 정보 없음"}
              </span>
            </li>
            <li className="px-3 py-2">
              <span className="font-bold">시가총액·주식수</span>{" "}
              <span className="text-[var(--dim)]">
                {data.capitalization.state === "known"
                  ? [
                      data.capitalization.marketCap !== null
                        ? `${fmtPitValue(data.capitalization.marketCap, "USD")} (${data.capitalization.observationDate} 관측, ${data.capitalization.marketCapSource === "nasdaq" ? "Nasdaq 벤더 값" : "주식수×가격 파생"})`
                        : "시가총액 관측 없음",
                      data.capitalization.sharesOutstanding !== null
                        ? `주식수 ${data.capitalization.sharesOutstanding.toLocaleString()}주 (기준일 ${data.capitalization.sharesPeriodEnd ?? "—"}, 공시 ${data.capitalization.sharesFiled ?? "—"})`
                        : "주식수 구간 없음",
                      data.capitalization.derivedCap !== null
                        ? `파생 시가총액 ${fmtPitValue(data.capitalization.derivedCap, "USD")} (주식수 구간 × 기준일 종가)`
                        : null,
                    ].filter(Boolean).join(" · ")
                  : "시점 정보 없음 (4단계 기록 시작 이전)"}
              </span>
            </li>
            <li className="px-3 py-2">
              <span className="font-bold">S&P 500 구성</span>{" "}
              <span className="text-[var(--dim)]">
                {data.indexMembership.state === "known"
                  ? data.indexMembership.member
                    ? `구성원 (구간 ${data.indexMembership.since ? fmtKstFull(data.indexMembership.since) : "—"}부터${data.indexMembership.source === "baseline" ? ", 기준선이라 편입 시점 아님" : ""})`
                    : "구성원 아님 (기록 구간 안)"
                  : "시점 정보 없음 (4단계 기록 시작 이전)"}
              </span>
            </li>
            <li className="px-3 py-2">
              <span className="font-bold">섹터·산업 분류</span>{" "}
              <span className="text-[var(--dim)]">
                {[
                  data.classification.gics.state === "known"
                    ? `GICS ${data.classification.gics.sector ?? "—"}${data.classification.gics.industry ? ` · ${data.classification.gics.industry}` : ""}`
                    : "GICS 시점 정보 없음",
                  data.classification.nasdaq.state === "known"
                    ? `Nasdaq ${data.classification.nasdaq.sector ?? "—"}${data.classification.nasdaq.industry ? ` · ${data.classification.nasdaq.industry}` : ""}`
                    : "Nasdaq 시점 정보 없음",
                ].join(" / ")}
              </span>
            </li>
            <li className="px-3 py-2">
              <span className="font-bold">가격</span>{" "}
              <span className="text-[var(--dim)]">
                {data.price.date
                  ? `${data.price.date} 비조정 종가 $${data.price.close?.toLocaleString("ko-KR", { maximumFractionDigits: 2 })} (${data.price.source})`
                    + (data.price.adjustedClose !== null
                      ? ` · 조정종가 $${data.price.adjustedClose.toLocaleString("ko-KR", { maximumFractionDigits: 2 })} (현재 기준 소급 조정)`
                      : " · 조정종가 없음")
                  : "기준일 이전 일봉 없음"}
              </span>
            </li>
          </ul>

          <h4 className="mt-3 text-xs font-black">
            재무 (공시일 기준) · 알려진 사실 {data.financials.factsKnown.toLocaleString()}건
            / 전체 {data.financials.factsTotal.toLocaleString()}건
          </h4>
          <p className="mt-0.5 text-[var(--dim)]">
            기준일 이후 공시 {data.financials.factsAfterAsOf.toLocaleString()}건 제외 ·
            공시일 없음 {data.financials.factsExcludedNoFiledDate.toLocaleString()}건 제외 ·
            기준일 이후 정정된 사실 {data.financials.restatedAfterAsOf.toLocaleString()}건 ·
            알려진 공시 {data.financials.filingsKnown.toLocaleString()}건
            {data.financials.latestFiledKnown
              && ` (최신 공시일 ${data.financials.latestFiledKnown})`}
          </p>
          <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.financials.metrics.map((metric) => (
              <li key={metric.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2">
                <span className="font-bold">{metric.labelKo}</span>
                {metric.known ? (
                  <span className="tnum">
                    {fmtPitValue(metric.known.value, metric.unit)}
                    <span className="text-[var(--dim)]">
                      {" "}· 기간말 {metric.known.periodEnd} · 공시 {metric.known.filed}
                      {metric.known.form ? ` (${metric.known.form})` : ""}
                    </span>
                  </span>
                ) : (
                  <span className="text-[var(--dim)]">기준일에 알려진 값 없음</span>
                )}
                {metric.changedAfterAsOf && metric.latestNow && (
                  <span className="bg-[var(--warn-bg)] px-1.5 py-px text-[11px] font-bold text-[var(--warn)]">
                    기준일 이후 변경 · 최신본 {fmtPitValue(metric.latestNow.value, metric.unit)}
                    {" "}(기간말 {metric.latestNow.periodEnd}, 공시 {metric.latestNow.filed})
                  </span>
                )}
              </li>
            ))}
          </ul>

          <h4 className="mt-3 text-xs font-black">
            컨센서스 (개정 스냅샷 기준) · 알려진 스냅샷{" "}
            {data.consensus.snapshotsKnown.toLocaleString()}건
            / 전체 {data.consensus.snapshotsTotal.toLocaleString()}건
          </h4>
          <p className="mt-0.5 text-[var(--dim)]">
            기준일 이후 개정 {data.consensus.snapshotsAfterAsOf.toLocaleString()}건 제외 ·
            보안 ID 연결 {data.consensus.linkedSecurityId !== null
              ? `보안 ID ${data.consensus.linkedSecurityId}`
              : "미연결"}
            {data.consensus.unlinkedSnapshots > 0
              && ` · 미연결 스냅샷 ${data.consensus.unlinkedSnapshots.toLocaleString()}건`}
          </p>
          {data.consensus.items.length > 0 ? (
            <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
              {data.consensus.items.map((item) => (
                <li key={`${item.period}|${item.source}`} className="px-3 py-2">
                  <span className="font-bold">{item.reportDate ?? item.period}</span>{" "}
                  <span className="tnum">
                    EPS 예상 {item.epsEstimate?.toLocaleString("ko-KR", { maximumFractionDigits: 2 }) ?? "—"}
                    {item.epsActual !== null
                      && ` · 실제 ${item.epsActual.toLocaleString("ko-KR", { maximumFractionDigits: 2 })}`}
                    {item.revenueEstimate !== null
                      && ` · 매출 예상 ${fmtPitValue(item.revenueEstimate, "USD")}`}
                  </span>{" "}
                  <span className="text-[var(--dim)]">
                    스냅샷 {fmtKstFull(item.asOf)} · 개정 {item.revisionsKnown}회
                    {item.revisedAfterAsOf && " · 기준일 이후 개정 있음"}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-[var(--dim)]">
              기준일에 알려진 컨센서스 스냅샷이 없습니다 (시점 정보 없음).
            </p>
          )}
          <ul className="mt-2 space-y-1 text-[var(--dim)]">
            {data.notesKo.map((note) => <li key={note}>· {note}</li>)}
            <li>· {data.capitalization.noteKo}</li>
            <li>· {data.price.noteKo}</li>
          </ul>
        </div>
      )}
    </>
  );
}

// P2-3: frozen research layer isolation status. Reads the real stored
// rows through the layer boundary (table row counts for backup
// accounting, live pilot completeness); contribution stays stated as
// unmeasured while the frozen round is incomplete.
function FrozenResearchSection() {
  const status = useQuery({
    queryKey: ["frozenResearchStatus"],
    queryFn: () => api.getFrozenResearchStatus({}),
    staleTime: 60_000,
  });
  const data = status.data;
  return (
    <>
      <h3 className="mt-5 text-sm font-black">동결 연구층 격리 (P2-3)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        기관 연구·지능·에이전트·실증 층은 별도 모듈 경계
        (server/src/research-layer, client/src/research-layer)로 격리돼
        코어는 경계 진입점만 가져옵니다. 기록은 삭제하지 않고 보존하며,
        연구 액션은 수동 실행 전용입니다.
      </p>
      {status.isPending && (
        <p className="mt-2 text-xs text-[var(--dim)]">동결 연구층 상태를 불러오는 중입니다…</p>
      )}
      {status.isError && (
        <p className="mt-2 text-xs text-[var(--bad)]">상태를 불러오지 못했습니다. 다시 시도해 주세요.</p>
      )}
      {data && (
        <>
          <ul className="mt-2 space-y-1 text-xs leading-relaxed">
            <li>
              · 경계 파일 서버 {data.boundary.serverFiles.length}개 · 클라이언트{" "}
              {data.boundary.clientFiles.length}개, 공개 액션{" "}
              <span className="tnum font-black">{data.boundary.actionCount}개</span>,
              예약 작업 호출자 {data.boundary.scheduledCallers}개
            </li>
            <li>· {data.boundary.noteKo}</li>
            <li>
              · 파일럿 {data.pilot.runLabel}:{" "}
              <span className="tnum font-black">
                {data.pilot.completedCells}/{data.pilot.expectedCells}셀
              </span>
              {data.pilot.missingCells.length > 0
                && ` (누락 ${data.pilot.missingCells.join(", ")})`}
              {!data.pilot.found && " (동결 회차 없음)"}
            </li>
            <li>· {data.pilot.contributionKo}</li>
            <li>
              · 보존 기록 합계{" "}
              <span className="tnum font-black">{data.totalRows.toLocaleString()}행</span>
              {" "}(백업 비용 분리 집계 단위, 백업 자체에서는 제외하지 않음)
            </li>
          </ul>
          <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
            <summary className="text-xs font-bold">
              동결 연구 테이블별 저장 행수 ({data.tables.length}개 테이블)
            </summary>
            <ul className="mt-2 divide-y divide-[var(--border)]">
              {data.tables.map((table) => (
                <li key={table.name}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-1.5 text-xs leading-relaxed">
                  <span className="font-mono font-bold">{table.name}</span>
                  <span>{table.labelKo}</span>
                  <span className="tnum font-black">{table.rows.toLocaleString()}행</span>
                </li>
              ))}
            </ul>
          </details>
        </>
      )}
    </>
  );
}

// P2-4 observability & recovery: client-measured action latency,
// client error reports, log retention caps with manual prune, and
// the backup/restore procedure with drill records.
const ERROR_KIND_LABELS: Record<string, string> = {
  render: "화면 렌더", window: "윈도우 오류",
  unhandledrejection: "처리되지 않은 거부", mount: "시작 실패",
};
const DRILL_RESULT_LABELS: Record<string, string> = {
  ok: "성공", partial: "부분 성공", failed: "실패",
};

function ObservabilitySection({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const observability = useQuery({
    queryKey: ["observability"],
    queryFn: () => api.getObservability({}),
    staleTime: 60_000,
  });
  const [backupDate, setBackupDate] = useState("");
  const [drillResult, setDrillResult] = useState<"ok" | "partial" | "failed">("ok");
  const [drillNote, setDrillNote] = useState("");
  const [drillError, setDrillError] = useState<string | null>(null);

  const prune = useMutation({
    mutationFn: () => api.runRetentionPrune({}),
    onSuccess: (result) => {
      setNotice(`로그 보존 정리 완료: ${result.totalDeleted.toLocaleString()}행 삭제`);
      void queryClient.invalidateQueries({ queryKey: ["observability"] });
    },
    onError: (error) => setNotice(`정리 실패: ${error.message}`),
  });
  const recordDrill = useMutation({
    mutationFn: () => api.recordRestoreDrill({
      backupDate,
      result: drillResult,
      note: drillNote.trim() ? drillNote.trim() : undefined,
    }),
    onSuccess: (result) => {
      setNotice(result.verificationSummary
        ? `복원 훈련 기록을 저장하고 재검증했습니다. ${result.verificationSummary}`
        : "복원 훈련 기록을 저장했습니다. 재검증은 실행되지 않아 판정이 낡았을 수 있습니다.");
      void queryClient.invalidateQueries({ queryKey: ["operations-verification"] });
      setBackupDate("");
      setDrillNote("");
      setDrillError(null);
      void queryClient.invalidateQueries({ queryKey: ["observability"] });
    },
    onError: (error) => setDrillError(error.message),
  });

  const data = observability.data;
  return (
    <>
      <h3 className="mt-5 text-sm font-black">관측·복구 (P2-4)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        액션 지연은 클라이언트에서 측정한 체감 시간입니다(인자·응답 본문은
        기록하지 않음). 예약 수집 실행 시간은 위 수집 실행 기록이 정본입니다.
        클라이언트 오류는 화면 렌더·윈도우 오류·처리되지 않은 거부를
        중복 제거해 기록합니다.
      </p>
      {observability.isPending && (
        <p className="mt-2 text-xs text-[var(--dim)]">관측 상태를 불러오는 중입니다…</p>
      )}
      {observability.isError && (
        <p className="mt-2 text-xs text-[var(--bad)]">상태를 불러오지 못했습니다. 다시 시도해 주세요.</p>
      )}
      {data && (
        <>
          <h4 className="mt-3 text-xs font-black">SLO (단계 5 · 실측만)</h4>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">{data.slo.baselineKo}</p>
          {data.slo.alerts.length === 0 ? (
            <p className="mt-1 text-xs font-bold text-[var(--ok)]">임계 초과 없음 (스냅샷 나이·수집 실패·오류율 기준)</p>
          ) : (
            <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
              {data.slo.alerts.map((alert, index) => (
                <li key={`${alert.kind}-${index}`} className="px-3 py-2 text-xs leading-relaxed">
                  <span className="font-bold text-[var(--warn)]">{alert.labelKo}</span>{" "}
                  <span className="text-[var(--dim)]">{alert.detailKo}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
            최근 24시간 액션 표본 {data.slo.telemetry24h.samples.toLocaleString()}건
            {data.slo.telemetry24h.p95Ms !== null ? ` · p95 ${data.slo.telemetry24h.p95Ms.toLocaleString()}ms` : " · p95 표본 없음"}
            {data.slo.telemetry24h.errorRatePct !== null ? ` · 오류율 ${data.slo.telemetry24h.errorRatePct}%` : ""}
            {data.slo.clientErrors24h.length > 0
              ? ` · 클라이언트 오류 ${data.slo.clientErrors24h.map((e) => `${e.screen} ${e.occurrences}회`).join(", ")}`
              : " · 클라이언트 오류 0건"}
          </p>
          <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.slo.snapshots.map((snap) => (
              <li key={snap.cacheKey} className="flex flex-wrap items-baseline gap-x-3 px-3 py-1.5 text-xs leading-relaxed">
                <span className="font-bold">{snap.labelKo}</span>
                <span className={snap.slaBreached ? "font-bold text-[var(--warn)]" : "text-[var(--dim)]"}>
                  {snap.exists
                    ? `나이 ${snap.ageMinutes}분 / SLA ${snap.slaMinutes}분${snap.fingerprintMatches ? " · 최신" : " · 마지막 정상본"}`
                    : "미물질화"}
                </span>
              </li>
            ))}
          </ul>

          <h4 className="mt-3 text-xs font-black">
            액션 지연 (최근 7일, 표본 {data.telemetryTotal7d.toLocaleString()}건)
          </h4>
          {data.telemetry.length === 0 ? (
            <p className="mt-1 text-xs text-[var(--dim)]">
              아직 기록된 표본이 없습니다. 화면을 사용하면 10초·10표본 단위와 화면을 떠날 때 쌓입니다.
            </p>
          ) : (
            <div className="mt-1 overflow-x-auto border border-[var(--border)] bg-[var(--surface)]">
              <table className="w-full min-w-[520px] text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-strong)] bg-[var(--surface-alt)] text-left text-[11px] text-[var(--dim)]">
                    <th className="px-3 py-2 font-black">액션</th>
                    <th className="px-3 py-2 font-black">표본</th>
                    <th className="px-3 py-2 font-black">평균</th>
                    <th className="px-3 py-2 font-black">최대</th>
                    <th className="px-3 py-2 font-black">실패</th>
                    <th className="px-3 py-2 font-black">마지막 측정</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {data.telemetry.map((row) => (
                    <tr key={row.action}>
                      <td className="px-3 py-1.5 font-mono font-bold">{row.action}</td>
                      <td className="tnum px-3 py-1.5 font-mono">{row.samples.toLocaleString()}</td>
                      <td className="tnum px-3 py-1.5 font-mono">{row.avgMs.toLocaleString()}ms</td>
                      <td className="tnum px-3 py-1.5 font-mono">{row.maxMs.toLocaleString()}ms</td>
                      <td className="tnum px-3 py-1.5 font-mono">{row.errors.toLocaleString()}</td>
                      <td className="px-3 py-1.5 text-[var(--dim)]">
                        {row.lastAt ? `${fmtKst(row.lastAt)} 한국 시간` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h4 className="mt-4 text-xs font-black">클라이언트 오류 보고 (최근 {data.clientErrors.length}건)</h4>
          {data.clientErrors.length === 0 ? (
            <p className="mt-1 text-xs text-[var(--dim)]">보고된 클라이언트 오류가 없습니다.</p>
          ) : (
            <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
              {data.clientErrors.map((row, index) => (
                <li key={`${row.lastSeenAt}-${index}`} className="px-3 py-2 text-xs leading-relaxed">
                  <span className="font-bold text-[var(--bad)]">
                    {ERROR_KIND_LABELS[row.kind] ?? row.kind}
                  </span>{" "}
                  <span className="break-words">{row.message}</span>
                  <span className="block text-[var(--dim)]">
                    {row.occurrences.toLocaleString()}회 · 마지막 {fmtKst(row.lastSeenAt)} 한국 시간
                    {row.screen ? ` · 화면 ${row.screen}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <h4 className="mt-4 text-xs font-black">로그 보존 상한</h4>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            아래 로그 테이블만 정리합니다. 데이터 테이블과 동결 연구 기록은
            삭제 대상이 아닙니다. 정리는 텔레메트리 보고 시 시간당 1회
            자동 실행되며, 여기서 즉시 실행할 수도 있습니다.
            {data.lastPrune
              ? ` 마지막 정리 ${fmtKst(data.lastPrune.prunedAt)} 한국 시간 · ${data.lastPrune.totalDeleted.toLocaleString()}행 삭제.`
              : " 아직 정리 기록이 없습니다."}
          </p>
          <ul className="mt-1 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.retention.map((row) => (
              <li key={row.table}
                className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-1.5 text-xs leading-relaxed">
                <span className="font-mono font-bold">{row.table}</span>
                <span>{row.labelKo}</span>
                <span className="text-[var(--dim)]">
                  {row.days}일{row.maxRows ? ` · 최대 ${row.maxRows.toLocaleString()}행` : ""}
                </span>
                <span className="tnum font-black">현재 {row.rows.toLocaleString()}행</span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            disabled={prune.isPending}
            onClick={() => prune.mutate()}
            className="mt-2 border border-[var(--border-strong)] bg-[var(--surface)] px-4 py-2 text-sm font-bold disabled:opacity-50"
          >
            {prune.isPending ? "정리 중…" : "보존 상한 지금 적용"}
          </button>

          <h4 className="mt-4 text-xs font-black">백업·복원 절차와 훈련 기록</h4>
          <ol className="mt-1 list-decimal space-y-1 pl-5 text-xs leading-relaxed text-[var(--dim)]">
            {data.backupProcedureKo.map((step) => (
              <li key={step.slice(0, 24)}>{step}</li>
            ))}
          </ol>
          {data.restoreDrills.length === 0 ? (
            <p className="mt-2 text-xs text-[var(--dim)]">아직 복원 훈련 기록이 없습니다.</p>
          ) : (
            <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
              {data.restoreDrills.map((drill) => (
                <li key={drill.id} className="px-3 py-2 text-xs leading-relaxed">
                  <span className="font-bold">{drill.backupDate} 백업</span>{" "}
                  <span className={drill.result === "ok" ? "text-[var(--ok)]" : "text-[var(--bad)]"}>
                    {DRILL_RESULT_LABELS[drill.result] ?? drill.result}
                  </span>
                  <span className="text-[var(--dim)]">
                    {" "}· 기록 {fmtKst(drill.recordedAt)} 한국 시간
                    {drill.note ? ` · ${drill.note}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <form
            className="mt-3 flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!/^\d{4}-\d{2}-\d{2}$/.test(backupDate)) {
                setDrillError("백업 날짜를 YYYY-MM-DD 형식으로 입력하세요.");
                return;
              }
              recordDrill.mutate();
            }}
          >
            <label className="text-xs font-bold">
              백업 날짜
              <input
                {...FIELDS.recordRestoreDrill.backupDate}
                type="date"
                value={backupDate}
                onChange={(event) => setBackupDate(event.target.value)}
                className="mt-1 block border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              />
            </label>
            <label className="text-xs font-bold">
              결과
              <select
                value={drillResult}
                onChange={(event) =>
                  setDrillResult(event.target.value as "ok" | "partial" | "failed")}
                className="mt-1 block border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              >
                <option value="ok">성공</option>
                <option value="partial">부분 성공</option>
                <option value="failed">실패</option>
              </select>
            </label>
            <label className="min-w-48 flex-1 text-xs font-bold">
              특이사항 (선택)
              <input
                {...FIELDS.recordRestoreDrill.note}
                value={drillNote}
                onChange={(event) => setDrillNote(event.target.value)}
                className="mt-1 block w-full border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1.5 text-sm"
              />
            </label>
            <button
              type="submit"
              disabled={recordDrill.isPending}
              className="bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-50"
            >
              {recordDrill.isPending ? "저장 중…" : "훈련 기록 저장"}
            </button>
          </form>
          {drillError && <p className="mt-1 text-xs text-[var(--bad)]">{drillError}</p>}
        </>
      )}
    </>
  );
}

// Operations verification bundle: the final-check follow-up record.
// Each run evaluates the real stored rows (Nasdaq freshness,
// observability samples, 13F/consensus coverage, job SLA incl.
// weekly, gate unification, quality audit, structure records) and
// appends a dated record; the button also widens coverage first
// (FTD evidence, consensus sync, gate mirror cleanup).
const VERIFICATION_STATUS_LABELS: Record<string, { label: string; color: string }> = {
  pass: { label: "● pass", color: "var(--ok)" },
  warn: { label: "● warn", color: "var(--warn)" },
  fail: { label: "● fail", color: "var(--bad)" },
  insufficient: { label: "● 표본 부족", color: "var(--warn)" },
};

function OperationsVerificationSection({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const verification = useQuery({
    queryKey: ["operations-verification"],
    queryFn: () => api.getOperationsVerification({}),
    staleTime: 60_000,
  });
  const run = useMutation({
    mutationFn: () => api.runOperationsVerification({
      trigger: "manual", widen: true, maxCusipFiles: 12,
    }),
    onSuccess: (result) => {
      setNotice(`${result.run.summary}${result.widenNotes.length ? ` · ${result.widenNotes.join(" · ")}` : ""}`);
      void queryClient.invalidateQueries({ queryKey: ["operations-verification"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
      void queryClient.invalidateQueries({ queryKey: ["observability"] });
    },
    onError: (error) => setNotice(`운영 검증 실패: ${error.message}. 기존 데이터는 유지됩니다.`),
  });
  const data = verification.data;
  const latest = data?.latest;
  return (
    <>
      <h3 className="mt-5 text-sm font-black">운영 검증 기록</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        구조 정리가 아니라 실제 저장소의 운영 상태를 점검한 기록입니다.
        실행하면 CUSIP 증거·컨센서스 범위 확장과 게이트 미러 정리를 먼저
        수행한 뒤, 아래 기준으로 판정해 기록을 남깁니다.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={run.isPending}
          onClick={() => run.mutate()}
          aria-label="운영 검증 실행 (범위 확장 포함)"
          className="border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-50"
        >
          {run.isPending ? "검증 중… (FTD 파일 수집 포함)" : "운영 검증 실행 (범위 확장 포함)"}
        </button>
        {latest && (
          <span className="text-xs text-[var(--dim)]">
            최근 검증 {fmtKst(latest.ranAt)} 한국 시간 · {latest.trigger === "post-submit" ? "제출 후 자동" : latest.trigger === "restore-drill" ? "복원 훈련 후 자동 재검증" : "수동"}
            {" · "}
            <span className="font-bold" style={{ color: VERIFICATION_STATUS_LABELS[latest.status]?.color }}>
              {latest.summary}
            </span>
          </span>
        )}
      </div>
      {data?.stale && data.staleReasonKo && (
        <p className="mt-2 bg-[var(--warn-bg)] px-2.5 py-1.5 text-xs font-bold leading-relaxed text-[var(--warn)]">
          낡은 판정: {data.staleReasonKo}
        </p>
      )}
      {verification.isPending && (
        <p className="mt-2 text-xs text-[var(--dim)]">검증 기록을 불러오는 중입니다…</p>
      )}
      {verification.isError && (
        <p className="mt-2 text-xs text-[var(--bad)]">검증 기록을 불러오지 못했습니다. 다시 시도해 주세요.</p>
      )}
      {data && !latest && (
        <p className="mt-2 text-xs font-bold text-[var(--warn)]">
          아직 실제 저장소 검증 기록이 없습니다. 위 버튼으로 첫 검증을 실행하세요.
        </p>
      )}
      {latest && (
        <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
          {latest.checks.map((check) => (
            <li key={check.key} className="px-3 py-2 text-xs leading-relaxed">
              <span className="font-bold" style={{ color: VERIFICATION_STATUS_LABELS[check.status]?.color }}>
                {VERIFICATION_STATUS_LABELS[check.status]?.label ?? check.status}
              </span>{" "}
              <span className="font-black">{check.labelKo}</span>
              <span className="block text-[var(--dim)]">{check.evidenceKo}</span>
              <span className="block text-[11px] text-[var(--dim)]">기준: {check.criteriaKo}</span>
            </li>
          ))}
        </ul>
      )}
      {data && data.history.length > 1 && (
        <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
          <summary className="text-sm font-bold">이전 검증 기록 {data.history.length - 1}건</summary>
          <ul className="divide-y divide-[var(--border)] py-1">
            {data.history.slice(1).map((row) => (
              <li key={row.id} className="py-1.5 text-xs leading-relaxed">
                <span className="font-bold" style={{ color: VERIFICATION_STATUS_LABELS[row.status]?.color }}>
                  {VERIFICATION_STATUS_LABELS[row.status]?.label ?? row.status}
                </span>{" "}
                {fmtKst(row.ranAt)} 한국 시간 · {row.summary}
              </li>
            ))}
          </ul>
        </details>
      )}
      {data && (
        <details className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
          <summary className="text-sm font-bold">감사·검증 판정 기준</summary>
          <ul className="list-disc py-1 pl-5 text-xs leading-relaxed text-[var(--dim)]">
            {data.criteriaKo.map((line) => (
              <li key={line} className="py-0.5">{line}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

// Stage 1 completeness matrix: domain x grade coverage, freshness
// and null ratios over the listed common/ADR universe, always
// visible on the operations screen so gaps cannot hide behind a
// pass verdict. Plus Nasdaq-vs-Yahoo price agreement and the
// coverage-audit key classification.
function coverageColor(pct: number): string {
  if (pct >= 90) return "var(--ok)";
  if (pct >= 50) return "var(--warn)";
  return "var(--bad)";
}

function CompletenessSection() {
  const matrix = useQuery({
    queryKey: ["completeness-matrix"],
    queryFn: () => api.getCompletenessMatrix({}),
    staleTime: 10 * 60_000,
  });
  const data = matrix.data;
  const cmp = data?.priceSourceComparison;
  return (
    <>
      <h3 className="mt-5 text-sm font-black">완결성 매트릭스 (도메인 × 등급)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        상장 보통주·ADR 전체를 등급별로 나눠 도메인마다 저장 행 보유 종목
        비율, 최신성, 결측 비율을 그대로 공개합니다. 부족함이 통과 판정에
        가려지지 않게 하는 것이 목적이며, 수집 범위를 넓히는 2·3단계의
        판단 입력입니다.
      </p>
      {matrix.isPending && (
        <p className="mt-2 text-xs text-[var(--dim)]">완결성을 집계하는 중입니다…</p>
      )}
      {matrix.isError && (
        <p className="mt-2 text-xs text-[var(--bad)]">
          완결성 집계를 불러오지 못했습니다. 다시 시도해 주세요.
        </p>
      )}
      {data && (
        <>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            측정 {fmtKst(data.measuredAt)} 한국 시간 · 모집단{" "}
            {data.population.toLocaleString()}종목 (
            {data.gradePopulation
              .map((g) => `${g.gradeLabelKo} ${g.count.toLocaleString()}`
                + (g.provisionalOnly > 0
                  ? ` 중 임시등급만 ${g.provisionalOnly.toLocaleString()}`
                  : ""))
              .join(" · ")}
            )
          </p>
          <h4 className="mt-4 text-xs font-black">순환 수집 진행률과 완료 예상</h4>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--dim)]">
            완료 예상은 설계 속도가 아니라 최근 24시간(기록이 없으면
            7일 평균) 실제 처리 기록에서 계산한 추정입니다. 제공처 제한·실패·재확인
            순환에 따라 달라지며, 처리 기록이 없으면 산출 불가로 표시합니다.
          </p>
          <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.rotation.map((r) => (
              <li key={r.key} className="px-3 py-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                  <span className="font-black">{r.labelKo}</span>
                  <span className="text-[var(--dim)]">{r.scopeKo}</span>
                  <span className="tnum ml-auto font-mono font-black" style={{ color: coverageColor(r.pct) }}>
                    {r.pct.toFixed(1)}%
                  </span>
                  <span className="tnum text-[var(--dim)]">
                    {r.done.toLocaleString()}/{r.total.toLocaleString()} · 잔여{" "}
                    {r.remaining.toLocaleString()}
                  </span>
                </div>
                <div
                  className="mt-1.5 h-2 w-full bg-[var(--surface-alt)]"
                  role="progressbar"
                  aria-label={`${r.labelKo} 진행률`}
                  aria-valuenow={Math.round(r.pct)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.min(100, Math.max(0, r.pct))}%`,
                      background: coverageColor(r.pct),
                    }}
                  />
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
                  최근 24시간 처리 {r.touched24h.toLocaleString()} · 7일{" "}
                  {r.touched7d.toLocaleString()}
                  {r.perDay !== null
                    ? ` · 하루 약 ${r.perDay < 10 ? r.perDay.toFixed(1) : Math.round(r.perDay).toLocaleString()}건`
                    : ""}
                  {" · "}
                  <strong className="text-[var(--text)]">{r.etaKo}</strong>
                  <span className="block">{r.noteKo}</span>
                </p>
              </li>
            ))}
          </ul>
          <div className="mt-3 overflow-x-auto border border-[var(--border)] bg-[var(--surface)]">
            <table className="w-full min-w-[820px] text-xs">
              <thead>
                <tr className="border-b border-[var(--border-strong)] bg-[var(--surface-alt)] text-left text-[11px] text-[var(--dim)]">
                  <th className="px-3 py-2 font-black">도메인</th>
                  {data.gradePopulation.map((g) => (
                    <th key={g.grade} className="px-3 py-2 font-black">
                      {g.gradeLabelKo}
                      <span className="block font-normal">
                        {g.count.toLocaleString()}종목
                      </span>
                    </th>
                  ))}
                  <th className="px-3 py-2 font-black">전체</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {data.domains.map((domain) => (
                  <tr key={domain.key}>
                    <td className="px-3 py-2 align-top">
                      <span className="font-black">{domain.labelKo}</span>
                      <span className="block text-[11px] leading-relaxed text-[var(--dim)]">
                        최신성: {domain.freshLabelKo}
                      </span>
                      <span className="block text-[11px] leading-relaxed text-[var(--dim)]">
                        결측: {domain.nullLabelKo}
                      </span>
                    </td>
                    {[...domain.cells, domain.total].map((cell) => (
                      <td key={cell.grade} className="tnum px-3 py-2 align-top">
                        <span
                          className="text-sm font-black"
                          style={{ color: coverageColor(cell.coveragePct) }}
                        >
                          {cell.coveragePct.toFixed(1)}%
                        </span>
                        <span className="block text-[11px] text-[var(--dim)]">
                          {cell.covered.toLocaleString()}/
                          {cell.population.toLocaleString()}종목
                        </span>
                        <span className="block text-[11px] text-[var(--dim)]">
                          최신 {cell.fresh.toLocaleString()}
                          {cell.freshPctOfCovered !== null
                            ? ` (${cell.freshPctOfCovered.toFixed(0)}%)`
                            : ""}
                          {" · 행 "}
                          {cell.rows.toLocaleString()}
                        </span>
                        <span className="block text-[11px] text-[var(--dim)]">
                          결측{" "}
                          {cell.nullPct === null
                            ? "—"
                            : `${cell.nullPct.toFixed(1)}%`}
                          {cell.latestDate ? ` · 최신 ${cell.latestDate}` : ""}
                        </span>
                        {cell.detailKo && (
                          <span className="block text-[11px] text-[var(--dim)]">
                            {cell.detailKo}
                          </span>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5">
            <summary className="text-xs font-bold">도메인별 정의와 한계</summary>
            <ul className="list-disc py-1 pl-5 text-xs leading-relaxed text-[var(--dim)]">
              {data.domains.map((domain) => (
                <li key={domain.key} className="py-0.5">
                  <strong className="text-[var(--text)]">{domain.labelKo}</strong>
                  {": "}
                  {domain.definitionKo}
                </li>
              ))}
              {data.notesKo.map((note) => (
                <li key={note} className="py-0.5">{note}</li>
              ))}
            </ul>
          </details>

          <h4 className="mt-4 text-xs font-black">Nasdaq·Yahoo 동일 날짜 가격 대조</h4>
          {cmp && (
            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
              대조 쌍 {cmp.pairs.toLocaleString()}건 · 종목{" "}
              {cmp.symbols.toLocaleString()}개
              {cmp.fromDate && cmp.toDate ? ` · ${cmp.fromDate}~${cmp.toDate}` : ""}
              {" · 평균 절대 차이 "}
              {cmp.meanAbsPct === null ? "측정 불가" : `${cmp.meanAbsPct.toFixed(4)}%`}
              {" · 부호 평균 "}
              {cmp.meanSignedPct === null ? "측정 불가" : `${cmp.meanSignedPct.toFixed(4)}%`}
              {" · 최대 "}
              {cmp.maxAbsPct === null ? "측정 불가" : `${cmp.maxAbsPct.toFixed(2)}%`}
              {" · 완전 일치 "}
              {cmp.exact.toLocaleString()}건 · 0.1% 이내{" "}
              {cmp.within01.toLocaleString()}건 · 1% 초과{" "}
              {cmp.over1.toLocaleString()}건
              {" · 1% 이내 쌍 평균 "}
              {cmp.cleanMeanAbsPct === null ? "측정 불가" : `${cmp.cleanMeanAbsPct.toFixed(4)}%`}.
              <span className="block">
                1% 초과 원인 분해: 분할 비율과 일치(기록 확인·비율 추정 포함){" "}
                {cmp.over1SplitFactor.toLocaleString()}건 · 종목 단위 지속 오프셋{" "}
                {cmp.over1PersistentOffset.toLocaleString()}건 · $1 미만 반올림{" "}
                {cmp.over1LowPrice.toLocaleString()}건 · 최근 90일 설명 불가{" "}
                {cmp.over1RecentUnexplained.toLocaleString()}건 (최근 쌍{" "}
                {cmp.recentPairs.toLocaleString()}건 중 1% 초과{" "}
                {cmp.recentOver1.toLocaleString()}건) · 과거 설명 불가{" "}
                {cmp.over1HistoricalUnexplained.toLocaleString()}건
              </span>
              {cmp.topSymbols.length > 0 && (
                <span className="block">
                  1% 초과 최다 종목:{" "}
                  {cmp.topSymbols.map((t) =>
                    `${t.symbol} ${t.over1.toLocaleString()}/${t.pairs.toLocaleString()}쌍 (최대 ${t.maxAbsPct.toFixed(1)}%${t.hasSplitRecord ? ", 분할 기록 있음" : ", 분할 기록 없음"})`,
                  ).join(" · ")}
                </span>
              )}
              {cmp.noteKo}
              <span className="block">
                출처별 일봉:{" "}
                {cmp.sourceRows
                  .map((r) => `${r.source} ${r.rows.toLocaleString()}행/${r.symbols.toLocaleString()}종목 (최신 ${r.latest ?? "없음"})`)
                  .join(" · ")}
              </span>
            </p>
          )}

          <h4 className="mt-4 text-xs font-black">커버리지 감사·뉴스 태그 분류</h4>
          <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
            coverage_audit {data.coverageAudit.total.toLocaleString()}행 중 지표
            시리즈 일치 {data.coverageAudit.indicatorMatched.toLocaleString()}건 ·
            일봉 감사(price:) {data.coverageAudit.priceRows.toLocaleString()}건 ·
            분류 불가 고아 {data.coverageAudit.otherOrphans.toLocaleString()}건
            {data.coverageAudit.latestAuditedAt
              ? ` · 최근 감사 ${fmtKst(data.coverageAudit.latestAuditedAt)} 한국 시간`
              : ""}
            . {data.coverageAudit.noteKo}
            <span className="block">
              뉴스 기사 {data.newsOverall.events.toLocaleString()}건 중 태그 있는
              기사 {data.newsOverall.taggedEvents.toLocaleString()}건 (
              {data.newsOverall.events > 0
                ? ((data.newsOverall.taggedEvents / data.newsOverall.events) * 100).toFixed(1)
                : "0.0"}
              %) · 태그 {data.newsOverall.tags.toLocaleString()}건
            </span>
          </p>
        </>
      )}
    </>
  );
}

// Stage 5 empty loops: each loop is classified from its own stored
// records. Waiting/unavailable is shown as such, with the blocker
// and activation condition, instead of an empty surface that looks
// finished. Nothing here seeds user or research records.
const EMPTY_LOOP_STATUS_STYLE: Record<string, { color: string; bg: string }> = {
  active: { color: "var(--ok)", bg: "var(--ok-bg)" },
  waiting_input: { color: "var(--warn)", bg: "var(--warn-bg)" },
  waiting_evaluation: { color: "var(--warn)", bg: "var(--warn-bg)" },
  available_unused: { color: "var(--dim)", bg: "var(--surface-alt)" },
  unavailable_source: { color: "var(--bad)", bg: "var(--bad-bg)" },
};

function EmptyLoopSection() {
  const status = useQuery({
    queryKey: ["empty-loop-status"],
    queryFn: () => api.getEmptyLoopStatus({}),
    staleTime: 60_000,
  });
  const data = status.data;
  return (
    <>
      <h3 className="mt-5 text-sm font-black">빈 루프 상태 (5단계)</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        실데이터가 없어 비어 있는 기능을 완성된 것처럼 보이지 않게,
        실제 기록 수로 가동·대기·비활성을 구분합니다. 예시 보유나
        사후 전망, 합성 옵션 체인으로 빈 루프를 채우지 않습니다.
      </p>
      {status.isPending && (
        <p className="mt-2 text-xs text-[var(--dim)]">빈 루프 상태를 확인하는 중입니다…</p>
      )}
      {status.isError && (
        <p className="mt-2 text-xs text-[var(--bad)]">
          빈 루프 상태를 불러오지 못했습니다. 다시 시도해 주세요.
        </p>
      )}
      {data && (
        <>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            측정 {fmtKst(data.measuredAt)} 한국 시간 · 전체 {data.summary.total}개 중
            가동 {data.summary.active}개 · 입력/평가 대기 {data.summary.waiting}개 ·
            출처 없음 {data.summary.unavailable}개 · 사용 가능하나 미사용{" "}
            {data.summary.availableUnused}개
            {data.summary.dueForecasts > 0
              && ` · 기한 경과 미평가 전망 ${data.summary.dueForecasts}건`}
            . {data.noteKo}
          </p>
          <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.loops.map((item) => {
              const style = EMPTY_LOOP_STATUS_STYLE[item.status]
                ?? EMPTY_LOOP_STATUS_STYLE.available_unused;
              return (
                <li key={item.key} className="px-3 py-3 text-xs leading-relaxed">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <h4 className="text-[13px] font-black">{item.labelKo}</h4>
                    <span
                      className="px-1.5 py-px text-[11px] font-black"
                      style={{ color: style?.color, background: style?.bg }}
                    >
                      {item.statusLabelKo}
                    </span>
                    <span className="tnum font-bold">
                      기록 {item.recordCount.toLocaleString()}건
                    </span>
                    <span className="text-[var(--dim)]">{item.surfaceKo}</span>
                    {(item.status === "waiting_input"
                      || item.status === "waiting_evaluation") && (
                      <span className="border border-[var(--warn)] px-1.5 py-px text-[11px] font-black text-[var(--warn)]">
                        사용자 결정 필요
                      </span>
                    )}
                    {item.status === "unavailable_source" && (
                      <span className="border border-[var(--bad)] px-1.5 py-px text-[11px] font-black text-[var(--bad)]">
                        무료 공식 출처 확인 전까지 비활성 유지
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[var(--dim)]">{item.evidenceKo}</p>
                  <p className="mt-1">
                    <strong>사유:</strong> {item.reasonKo}
                  </p>
                  <p className="mt-0.5">
                    <strong>가동 조건:</strong> {item.activationKo}
                  </p>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}
