// Forecast record/evaluation loop screen (2026-12-25): the operating
// prediction ledger. System rule forecasts are issued weekly and
// evaluated automatically against stored values; manual judgment
// forecasts are fixed before their horizon; misses wait for a
// failure-cause review. Scores are Brier/log-loss/hit against the
// naive base rate frozen at issuance — with the sample size stated
// wherever a rate is shown. The Bayesian layer (2026-12-25) adds
// Beta-posterior hit rates with credible intervals, issuance-frozen
// predictive intervals with coverage scoring, and the current
// posterior predictive distribution per rule target.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { EmptyState, SectionTitle } from "./components";
import { FIELDS } from "./design-shared";
import { fmtKst, fmtNumber, fmtSigned } from "./lib";

type LoopData = ApiResponse<typeof api, "getForecastLoop">;
type Record_ = LoopData["records"][number];
type Posterior = LoopData["bayesian"]["overallHitPosterior"];

const pct = (v: number | null | undefined, digits = 0): string =>
  v === null || v === undefined ? "—" : `${(v * 100).toFixed(digits)}%`;


function Badge({ tone, children }: { tone: "ok" | "bad" | "warn" | "neutral"; children: string }) {
  const cls = tone === "ok"
    ? "bg-[var(--ok-bg)] text-[var(--ok)]"
    : tone === "bad"
      ? "bg-[var(--bad-bg)] text-[var(--bad)]"
      : tone === "warn"
        ? "bg-[var(--warn-bg)] text-[var(--warn)]"
        : "bg-[var(--surface-alt)] text-[var(--dim)]";
  return (
    <span className={`inline-block px-1.5 py-0.5 text-[12px] font-bold ${cls}`}>{children}</span>
  );
}

function directionKo(r: Record_): string {
  return r.probabilityUp >= 0.5
    ? `상승 ${pct(r.probabilityUp)}`
    : `하락 ${pct(1 - r.probabilityUp)}`;
}

function ProbabilityBar({ probabilityUp }: { probabilityUp: number }) {
  return (
    <span
      className="relative inline-block h-2 w-24 align-middle bg-[var(--surface-alt)]"
      role="img"
      aria-label={`상승 확률 ${pct(probabilityUp)}`}
    >
      <span
        className="absolute inset-y-0 left-0 bg-[var(--bronze)]"
        style={{ width: `${Math.round(probabilityUp * 100)}%` }}
      />
      <span className="absolute inset-y-0 left-1/2 w-px bg-[var(--border-strong)]" />
    </span>
  );
}

/** 90% credible interval on a 0-100% track: band = interval,
 * tick = posterior mean, center line = 50%. Width is the message —
 * a wide band means the evidence is not there yet. */
function PosteriorBar({ post, label }: { post: Posterior; label: string }) {
  return (
    <span
      className="relative inline-block h-2.5 w-32 align-middle bg-[var(--surface-alt)]"
      role="img"
      aria-label={`${label}: 사후 평균 ${pct(post.mean)}, 90% 신용구간 ${pct(post.ci90Low)}에서 ${pct(post.ci90High)}`}
    >
      <span
        className="absolute inset-y-0 bg-[var(--bronze)] opacity-45"
        style={{
          left: `${Math.round(post.ci90Low * 100)}%`,
          width: `${Math.max(1, Math.round((post.ci90High - post.ci90Low) * 100))}%`,
        }}
      />
      <span
        className="absolute inset-y-0 w-0.5 bg-[var(--bronze)]"
        style={{ left: `calc(${Math.round(post.mean * 100)}% - 1px)` }}
      />
      <span className="absolute inset-y-0 left-1/2 w-px bg-[var(--border-strong)]" />
    </span>
  );
}

function RecordRow({ r, onReview }: { r: Record_; onReview: (r: Record_) => void }) {
  const evaluated = r.status === "evaluated";
  const changePct = evaluated && r.actualValue !== null && r.referenceValue !== 0
    ? ((r.actualValue - r.referenceValue) / Math.abs(r.referenceValue)) * 100
    : null;
  return (
    <li className="border-b border-[var(--border)] py-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-sm font-bold">{r.targetLabel}</span>
        <Badge tone={r.origin === "system" ? "neutral" : "warn"}>
          {r.origin === "system" ? "시스템 규칙" : "수동 판단"}
        </Badge>
        <span className="tnum font-mono text-sm font-semibold">{directionKo(r)}</span>
        <ProbabilityBar probabilityUp={r.probabilityUp} />
        <span className="text-[12px] text-[var(--dim)]">
          기준선 {pct(r.naiveProbabilityUp)}
          {r.naiveCiLow !== null && r.naiveCiHigh !== null && (
            <> (90% 구간 {pct(r.naiveCiLow)}–{pct(r.naiveCiHigh)})</>
          )}
        </span>
        {evaluated && (
          <Badge tone={r.hit ? "ok" : "bad"}>{r.hit ? "적중" : "빗나감"}</Badge>
        )}
        {evaluated && r.intervalHit !== null && (
          <Badge tone={r.intervalHit ? "ok" : "bad"}>
            {r.intervalHit ? "80% 구간 안" : "80% 구간 이탈"}
          </Badge>
        )}
        {evaluated && r.reviewStatus === "pending" && (
          <Badge tone="warn">검토 대기</Badge>
        )}
        {evaluated && r.reviewStatus === "reviewed" && (
          <Badge tone="neutral">검토 완료</Badge>
        )}
      </div>
      <p className="tnum mt-1 text-[13px] text-[var(--dim)]">
        기준 <span className="font-mono">{r.referenceDate}</span>{" "}
        {fmtNumber(r.referenceValue, 2)}{r.unit ? ` ${r.unit}` : ""}
        {" → "}기한 <span className="font-mono">{r.horizonDate}</span> ({r.horizonDays}일)
        {evaluated && r.actualValue !== null && (
          <>
            {" · "}실제 <span className="font-mono">{r.actualDate}</span>{" "}
            {fmtNumber(r.actualValue, 2)} ({fmtSigned(changePct, 2, "%")})
            {" · "}Brier {fmtNumber(r.brier, 3)} (기준선 {fmtNumber(r.naiveBrier, 3)})
            {" · "}로그손실 {fmtNumber(r.logLoss, 3)}
            {r.pointError !== null && <> · 점예측 오차 {fmtSigned(r.pointError, 2)}</>}
          </>
        )}
      </p>
      {r.predQ10 !== null && r.predQ90 !== null ? (
        <p className="tnum mt-1 text-[13px] text-[var(--dim)]">
          사후 예측 80% 구간{" "}
          <span className="font-mono font-semibold text-[var(--text)]">
            {fmtNumber(r.predQ10, 2)}–{fmtNumber(r.predQ90, 2)}
          </span>
          {r.unit ? ` ${r.unit}` : ""}
          {r.predQ50 !== null && <> · 중앙값 {fmtNumber(r.predQ50, 2)}</>}
          {r.predProbUp !== null && <> · 무조건부 P(상승) {pct(r.predProbUp)}</>}
          {r.predWindows !== null && <> · 겹치지 않는 과거 {r.predWindows}개 구간</>}
          {evaluated && r.intervalScore !== null && (
            <> · 구간 점수 {fmtNumber(r.intervalScore, 2)} (낮을수록 좋음)</>
          )}
        </p>
      ) : (
        <p className="mt-1 text-[13px] text-[var(--dim)]">
          사후 예측구간 없음 — 베이지안 층 도입 전에 발행됐거나 이력이 부족한 기록입니다.
          발행 기록은 사후에 다시 쓰지 않습니다.
        </p>
      )}
      <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">{r.basis}</p>
      {r.invalidation && (
        <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">
          무효화 조건: {r.invalidation}
        </p>
      )}
      {r.reviewStatus === "reviewed" && (
        <div className="mt-2 border-l-2 border-[var(--border-strong)] pl-3 text-[13px] leading-relaxed">
          <p><strong>원인:</strong> {r.failureCause}</p>
          <p><strong>대안 설명:</strong> {r.alternativeExplanation}</p>
          <p><strong>교훈:</strong> {r.lesson}</p>
        </div>
      )}
      {evaluated && r.reviewStatus === "pending" && (
        <button
          type="button"
          onClick={() => onReview(r)}
          className="mt-2 border border-[var(--border-strong)] px-3 py-1.5 text-[13px] font-bold hover:bg-[var(--surface-alt)]"
        >
          {r.hit ? "왜 맞았는지 검토 기록" : "실패 원인 검토 기록"}
        </button>
      )}
    </li>
  );
}

const TARGET_PRESETS: { kind: "symbol" | "series"; key: string; label: string }[] = [
  { kind: "symbol", key: "SPY", label: "SPY · S&P 500 ETF" },
  { kind: "symbol", key: "QQQ", label: "QQQ · 나스닥100 ETF" },
  { kind: "symbol", key: "IWM", label: "IWM · 러셀2000 ETF" },
  { kind: "symbol", key: "DIA", label: "DIA · 다우 ETF" },
  { kind: "series", key: "fred:DGS10", label: "미국 국채 10년물 수익률" },
  { kind: "series", key: "fred:VIXCLS", label: "VIX 변동성 지수" },
];

const inputClass =
  "mt-1 w-full border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-2 text-sm";
const labelClass = "block text-[13px] font-bold";

export function ForecastScreen({ setNotice }: { setNotice: (m: string) => void }) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["forecastLoop"],
    queryFn: () => api.getForecastLoop({}),
    staleTime: 60_000,
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["forecastLoop"] });
    void queryClient.invalidateQueries({ queryKey: ["emptyLoopStatus"] });
  };

  const run = useMutation({
    mutationFn: () => api.runForecastLoop({}),
    onSuccess: (r) => { invalidate(); setNotice(`루프 실행 완료: ${r.note}`); },
    onError: (e) => setNotice(`루프 실행 실패: ${e instanceof Error ? e.message : "알 수 없는 오류"}`),
  });

  const [preset, setPreset] = useState(0);
  const [customKey, setCustomKey] = useState("");
  const [direction, setDirection] = useState<"up" | "down">("up");
  const [confidence, setConfidence] = useState("60");
  const [horizonDays, setHorizonDays] = useState("28");
  const [basis, setBasis] = useState("");
  const [invalidation, setInvalidation] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const addManual = useMutation({
    mutationFn: () => {
      const target = customKey.trim()
        ? { kind: "symbol" as const, key: customKey.trim().toUpperCase() }
        : TARGET_PRESETS[preset] ?? TARGET_PRESETS[0]!;
      return api.addManualForecast({
        targetKind: target.kind,
        targetKey: target.key,
        direction,
        confidencePct: Number(confidence),
        horizonDays: Number(horizonDays),
        basis: basis.trim(),
        invalidation: invalidation.trim() || undefined,
      });
    },
    onSuccess: () => {
      invalidate();
      setBasis(""); setInvalidation(""); setFormError(null);
      setNotice("수동 예측을 고정했습니다. 기준값과 확률은 이후 수정할 수 없고, 기한 뒤 자동 평가됩니다.");
    },
    onError: (e) => setFormError(e instanceof Error ? e.message : "기록에 실패했습니다."),
  });

  const [reviewTarget, setReviewTarget] = useState<Record_ | null>(null);
  const [failureCause, setFailureCause] = useState("");
  const [alternative, setAlternative] = useState("");
  const [lesson, setLesson] = useState("");
  const [reviewError, setReviewError] = useState<string | null>(null);

  const review = useMutation({
    mutationFn: () => api.reviewForecast({
      id: reviewTarget?.id ?? 0,
      failureCause: failureCause.trim(),
      alternativeExplanation: alternative.trim(),
      lesson: lesson.trim(),
    }),
    onSuccess: () => {
      invalidate();
      setReviewTarget(null);
      setFailureCause(""); setAlternative(""); setLesson(""); setReviewError(null);
      setNotice("검토를 기록했습니다. 실패 기억에 남고, 단일 사례로 규칙을 바꾸지는 않습니다.");
    },
    onError: (e) => setReviewError(e instanceof Error ? e.message : "검토 기록에 실패했습니다."),
  });

  if (query.isPending) {
    return <p className="py-12 text-sm text-[var(--dim)]" role="status">예측 원장을 불러오는 중입니다…</p>;
  }
  if (query.isError || !query.data) {
    return (
      <div className="py-12">
        <EmptyState>예측 원장을 불러오지 못했습니다.</EmptyState>
        <button type="button" onClick={() => void query.refetch()}
          className="mt-3 border border-[var(--border-strong)] px-3 py-2 text-sm font-bold">
          다시 시도
        </button>
      </div>
    );
  }

  const data = query.data;
  const s = data.summary;
  const open = data.records.filter((r) => r.status === "open");
  const evaluated = data.records.filter((r) => r.status === "evaluated");

  return (
    <div>
      <section aria-label="루프 상태" className="mt-4 border border-[var(--border-strong)] bg-[var(--surface)] p-4">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Badge tone={data.state.totalRuns > 0 ? "ok" : "warn"}>
            {data.state.totalRuns > 0 ? "루프 가동 중" : "루프 미실행"}
          </Badge>
          <span className="tnum text-sm">
            열린 예측 <strong>{s.open}건</strong>
            {s.nextHorizonDate && <> · 다음 기한 <span className="font-mono">{s.nextHorizonDate}</span></>}
            {" · "}평가 완료 <strong>{s.evaluated}건</strong>
            {" · "}검토 대기 <strong>{s.reviewPending}건</strong>
          </span>
          <button
            type="button"
            disabled={run.isPending}
            onClick={() => run.mutate()}
            className="ml-auto bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-60"
          >
            {run.isPending ? "실행 중…" : "지금 실행 (평가 + 주간 발행)"}
          </button>
        </div>
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
          {data.state.lastRunAt
            ? <>마지막 실행 {fmtKst(data.state.lastRunAt)} KST · 누적 {data.state.totalRuns}회 · {data.state.lastNote}</>
            : "아직 실행 기록이 없습니다. 지금 실행하면 규칙 예측이 발행되고, 이후 매일 예약 실행이 평가와 주간 발행을 이어갑니다."}
        </p>
      </section>

      <section aria-label="성과 채점" className="mt-6">
        <SectionTitle>성과 채점</SectionTitle>
        {s.evaluated === 0 ? (
          <EmptyState>
            아직 평가 완료된 예측이 없습니다. 첫 기한이 지나면 저장값으로 자동 평가되고
            적중률·Brier·기준선 대비 스킬이 여기에 표시됩니다. 사후 전망으로 평가를 앞당기지 않습니다.
          </EmptyState>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] sm:grid-cols-4">
              {[
                { label: `적중률 (n=${s.evaluated})`, value: pct(s.hitRate, 1) },
                { label: "Brier (낮을수록 좋음)", value: fmtNumber(s.meanBrier, 3) },
                { label: "기준선 Brier", value: fmtNumber(s.meanNaiveBrier, 3) },
                { label: "스킬 (1 − Brier/기준선)", value: s.skill === null ? "—" : fmtSigned(s.skill, 3) },
              ].map((cell) => (
                <div key={cell.label} className="bg-[var(--surface)] p-3">
                  <p className="text-[12px] font-bold text-[var(--dim)]">{cell.label}</p>
                  <p className="tnum mt-1 font-mono text-xl font-bold">{cell.value}</p>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
              평균 로그손실 {fmtNumber(s.meanLogLoss, 3)}.
              {s.evaluated < 30
                ? ` 평가 ${s.evaluated}건은 표본이 작아 적중률과 스킬 자체가 큰 표본 오차를 포함합니다. 확정 판정이 아니라 잠정 신호로 읽으세요.`
                : " 스킬이 양수면 과거 빈도 기준선보다 확률 배정이 나았다는 뜻이고, 음수면 기준선보다 못했다는 뜻입니다."}
            </p>
            <div className="mt-4 grid gap-6 lg:grid-cols-2">
              <div>
                <h3 className="text-sm font-black">보정 (예측 확률 구간별 실제 빈도)</h3>
                <table className="mt-2 w-full text-[13px]">
                  <thead>
                    <tr className="border-b border-[var(--border-strong)] text-left text-[var(--dim)]">
                      <th className="py-1.5 pr-2 font-bold">상승 확률 구간</th>
                      <th className="py-1.5 pr-2 font-bold">건수</th>
                      <th className="py-1.5 pr-2 font-bold">평균 예측</th>
                      <th className="py-1.5 pr-2 font-bold">실제 상승 빈도</th>
                      <th className="py-1.5 font-bold">90% 신용구간</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.calibration.map((b) => (
                      <tr key={b.label} className="tnum border-b border-[var(--border)]">
                        <td className="py-1.5 pr-2 font-mono">{b.label}</td>
                        <td className="py-1.5 pr-2">{b.count}</td>
                        <td className="py-1.5 pr-2">{pct(b.meanProbability)}</td>
                        <td className="py-1.5 pr-2">{pct(b.realizedFrequency)}</td>
                        <td className="py-1.5">
                          {b.realizedCi90Low !== null && b.realizedCi90High !== null
                            ? `${pct(b.realizedCi90Low)}–${pct(b.realizedCi90High)}`
                            : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h3 className="text-sm font-black">규칙별 성과</h3>
                <table className="mt-2 w-full text-[13px]">
                  <thead>
                    <tr className="border-b border-[var(--border-strong)] text-left text-[var(--dim)]">
                      <th className="py-1.5 pr-2 font-bold">규칙</th>
                      <th className="py-1.5 pr-2 font-bold">발행/평가</th>
                      <th className="py-1.5 pr-2 font-bold">적중률</th>
                      <th className="py-1.5 font-bold">Brier / 기준선</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byRule.map((g) => (
                      <tr key={g.key} className="tnum border-b border-[var(--border)]">
                        <td className="py-1.5 pr-2">{g.label}</td>
                        <td className="py-1.5 pr-2">{g.total}/{g.evaluated}</td>
                        <td className="py-1.5 pr-2">{pct(g.hitRate)}</td>
                        <td className="py-1.5 font-mono">
                          {fmtNumber(g.meanBrier, 3)} / {fmtNumber(g.meanNaiveBrier, 3)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </section>

      <section aria-label="베이지안 불확실성" className="mt-6">
        <SectionTitle>베이지안 불확실성</SectionTitle>
        <p className="text-[13px] leading-relaxed text-[var(--dim)]">
          점추정 대신 분포로 말합니다. 규칙 적중률은 Beta(2,2) 사전분포(50% 중심,
          가상 관측 4건)에서 출발해 평가가 쌓일수록 사후 분포가 갱신됩니다.
          표본이 작을 때 구간이 넓은 것은 결함이 아니라 정직한 불확실성입니다.
          한 번의 실패로 규칙을 기각하지 않고, 반복된 증거만이 구간을 좁힙니다.
        </p>
        <div className="mt-3 border border-[var(--border-strong)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="text-sm font-black">전체 적중률 사후 분포</span>
            <PosteriorBar post={data.bayesian.overallHitPosterior} label="전체 적중률" />
            <span className="tnum text-sm">
              사후 평균 <strong>{pct(data.bayesian.overallHitPosterior.mean)}</strong>
              {" · "}90% 신용구간 {pct(data.bayesian.overallHitPosterior.ci90Low)}–
              {pct(data.bayesian.overallHitPosterior.ci90High)}
              {" · "}P(적중률 &gt; 50%) {pct(data.bayesian.overallHitPosterior.probAboveHalf)}
            </span>
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
            {data.bayesian.overallHitPosterior.successes + data.bayesian.overallHitPosterior.failures === 0
              ? "아직 평가가 없어 위 분포는 사전분포 그 자체입니다. 첫 평가가 들어오면 그만큼만 움직입니다 — 증거 없이 좁아지지 않습니다."
              : `평가 ${data.bayesian.overallHitPosterior.successes + data.bayesian.overallHitPosterior.failures}건`
                + ` (적중 ${data.bayesian.overallHitPosterior.successes} · 빗나감 ${data.bayesian.overallHitPosterior.failures})`
                + "을 반영한 분포입니다. P(적중률 > 50%)가 동전 던지기보다 낫다는 주장의 현재 강도입니다."}
          </p>
          {data.byRule.length > 0 && (
            <table className="mt-3 w-full text-[13px]">
              <thead>
                <tr className="border-b border-[var(--border-strong)] text-left text-[var(--dim)]">
                  <th className="py-1.5 pr-2 font-bold">규칙</th>
                  <th className="py-1.5 pr-2 font-bold">적중/빗나감</th>
                  <th className="py-1.5 pr-2 font-bold">사후 평균</th>
                  <th className="py-1.5 pr-2 font-bold">90% 신용구간</th>
                  <th className="py-1.5 font-bold">P(&gt;50%)</th>
                </tr>
              </thead>
              <tbody>
                {data.byRule.map((g) => (
                  <tr key={g.key} className="tnum border-b border-[var(--border)]">
                    <td className="py-1.5 pr-2">{g.label}</td>
                    <td className="py-1.5 pr-2">
                      {g.hitPosterior.successes}/{g.hitPosterior.failures}
                    </td>
                    <td className="py-1.5 pr-2 font-semibold">{pct(g.hitPosterior.mean)}</td>
                    <td className="py-1.5 pr-2">
                      <PosteriorBar post={g.hitPosterior} label={`${g.label} 적중률`} />{" "}
                      {pct(g.hitPosterior.ci90Low)}–{pct(g.hitPosterior.ci90High)}
                    </td>
                    <td className="py-1.5">{pct(g.hitPosterior.probAboveHalf)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="tnum mt-3 text-[13px] leading-relaxed text-[var(--dim)]">
            80% 예측구간 적중:{" "}
            {data.bayesian.coverage.scored === 0
              ? "아직 구간이 고정된 예측의 평가가 없습니다. 구간을 가진 첫 예측이 평가되면 명목 80%와의 어긋남이 여기에 기록됩니다."
              : `${data.bayesian.coverage.inside}/${data.bayesian.coverage.scored}건`
                + ` · 사후 평균 ${pct(data.bayesian.coverage.posterior.mean)}`
                + ` (90% 구간 ${pct(data.bayesian.coverage.posterior.ci90Low)}–${pct(data.bayesian.coverage.posterior.ci90High)}, 명목 80%)`
                + (data.bayesian.coverage.meanIntervalScore !== null
                  ? ` · 평균 구간 점수 ${fmtNumber(data.bayesian.coverage.meanIntervalScore, 2)}`
                  : "")}
          </p>
        </div>

        <h3 className="mt-5 text-sm font-black">
          현재 사후 예측 분포 (28일, 저장 데이터 기준 참고값)
        </h3>
        <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          지금 이 순간 저장 이력으로 계산한 무조건부 분포입니다. 발행 기록이 아니며,
          각 예측에 고정되는 구간은 발행 시점 값입니다. 기준선은 겹치지 않는 과거
          구간의 상승 빈도에 대한 사후 분포입니다.
        </p>
        <div className="mt-2">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-[var(--border-strong)] text-left text-[var(--dim)]">
                <th className="py-1.5 pr-2 font-bold">대상</th>
                <th className="py-1.5 pr-2 font-bold">기준값</th>
                <th className="py-1.5 pr-2 font-bold">80% 예측구간 (q10–q90)</th>
                <th className="py-1.5 pr-2 font-bold">중앙값</th>
                <th className="py-1.5 pr-2 font-bold">P(상승)</th>
                <th className="py-1.5 font-bold">기준선 사후 (90% 구간)</th>
              </tr>
            </thead>
            <tbody>
              {data.bayesian.targets.map((t) => (
                <tr key={t.targetKey} className="tnum border-b border-[var(--border)]">
                  <td className="py-1.5 pr-2">{t.targetLabel}</td>
                  <td className="py-1.5 pr-2 font-mono">
                    {t.referenceValue !== null
                      ? `${fmtNumber(t.referenceValue, 2)}${t.unit ? ` ${t.unit}` : ""}`
                      : "—"}
                    {t.referenceDate && (
                      <span className="block text-[12px] text-[var(--dim)]">{t.referenceDate}</span>
                    )}
                  </td>
                  <td className="py-1.5 pr-2 font-mono">
                    {t.predQ10 !== null && t.predQ90 !== null
                      ? `${fmtNumber(t.predQ10, 2)}–${fmtNumber(t.predQ90, 2)}`
                      : "이력 부족"}
                  </td>
                  <td className="py-1.5 pr-2 font-mono">{fmtNumber(t.predQ50, 2)}</td>
                  <td className="py-1.5 pr-2">{pct(t.predProbUp)}</td>
                  <td className="py-1.5">
                    {t.basePosterior
                      ? `${pct(t.basePosterior.mean)} (${pct(t.basePosterior.ci90Low)}–${pct(t.basePosterior.ci90High)})`
                      : "—"}
                    {t.predWindows !== null && (
                      <span className="block text-[12px] text-[var(--dim)]">
                        겹치지 않는 {t.predWindows}개 구간
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
          예측구간은 정규-역감마 켤레 모형의 Student-t 사후 예측 분포입니다.
          대칭 가정이라 왜도와 급변을 담지 못하므로, 실제 구간 적중률이 명목
          80%에서 얼마나 벗어나는지를 위에서 계속 검증합니다. 규칙 확률(신호 기반)과
          무조건부 P(상승)이 다르면, 그 차이가 신호가 주장하는 정보량입니다.
        </p>
      </section>

      <section aria-label="열린 예측" className="mt-6">
        <SectionTitle>열린 예측 ({open.length}건)</SectionTitle>
        {open.length === 0 ? (
          <EmptyState>열린 예측이 없습니다. 루프를 실행하면 이번 주 규칙 예측이 발행됩니다.</EmptyState>
        ) : (
          <ul>{open.map((r) => <RecordRow key={r.id} r={r} onReview={setReviewTarget} />)}</ul>
        )}
      </section>

      {reviewTarget && (
        <section aria-label="검토 기록" className="mt-6 border border-[var(--warn)] bg-[var(--warn-bg)] p-4">
          <h3 className="text-sm font-black">
            검토 기록 — {reviewTarget.targetLabel} ({directionKo(reviewTarget)}, {reviewTarget.hit ? "적중" : "빗나감"})
          </h3>
          <p className="mt-1 text-[13px] leading-relaxed">
            결과를 설명하는 것만으로 끝내지 말고, 대안 설명을 실제로 확인한 뒤 기록하세요.
            검토는 한 번만 닫을 수 있고 사후 수정되지 않습니다.
          </p>
          <div className="mt-3 grid gap-3">
            <label className={labelClass}>실패 원인 (적중이면 작동한 이유)
              <textarea aria-label="실패 원인" className={inputClass} rows={2}
                value={failureCause} onChange={(e) => setFailureCause(e.target.value)}
                {...FIELDS.reviewForecast.failureCause} />
            </label>
            <label className={labelClass}>대안 설명과 확인 결과
              <textarea aria-label="대안 설명" className={inputClass} rows={2}
                value={alternative} onChange={(e) => setAlternative(e.target.value)}
                {...FIELDS.reviewForecast.alternativeExplanation} />
            </label>
            <label className={labelClass}>교훈 (다음 예측에서 바꿀 것)
              <textarea aria-label="교훈" className={inputClass} rows={2}
                value={lesson} onChange={(e) => setLesson(e.target.value)}
                {...FIELDS.reviewForecast.lesson} />
            </label>
          </div>
          {reviewError && <p className="mt-2 text-[13px] font-bold text-[var(--bad)]" role="alert">{reviewError}</p>}
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={review.isPending}
              onClick={() => {
                if (!failureCause.trim() || !alternative.trim() || !lesson.trim()) {
                  setReviewError("원인·대안 설명·교훈을 모두 입력하세요.");
                  return;
                }
                review.mutate();
              }}
              className="bg-[var(--accent)] px-3.5 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-60">
              {review.isPending ? "기록 중…" : "검토 닫기"}
            </button>
            <button type="button" onClick={() => setReviewTarget(null)}
              className="border border-[var(--border-strong)] px-3.5 py-2 text-sm font-bold">
              취소
            </button>
          </div>
        </section>
      )}

      <section aria-label="평가 완료" className="mt-6">
        <SectionTitle>평가 완료 · 실패 기억 ({evaluated.length}건)</SectionTitle>
        {evaluated.length === 0 ? (
          <EmptyState>평가 완료 기록이 아직 없습니다.</EmptyState>
        ) : (
          <ul>{evaluated.map((r) => <RecordRow key={r.id} r={r} onReview={setReviewTarget} />)}</ul>
        )}
      </section>

      <section aria-label="수동 예측 기록" className="mt-6 border border-[var(--border-strong)] bg-[var(--surface)] p-4">
        <h3 className="headline text-[17px] font-black">수동 판단 예측 고정</h3>
        <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">
          판단이 생길 때 기한 전에 고정하세요. 기준값은 지금 최신 저장값으로 잡히고,
          확률과 근거는 이후 수정할 수 없습니다. 기한 뒤 자동 평가·채점됩니다.
        </p>
        <form
          className="mt-3 grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!basis.trim()) { setFormError("근거를 입력하세요. 근거 없는 예측은 기록하지 않습니다."); return; }
            const conf = Number(confidence);
            if (!Number.isFinite(conf) || conf < 51 || conf > 95) {
              setFormError("확신도는 51–95% 사이여야 합니다.");
              return;
            }
            setFormError(null);
            addManual.mutate();
          }}
        >
          <label className={labelClass}>대상
            <select aria-label="예측 대상" className={inputClass} value={preset}
              onChange={(e) => setPreset(Number(e.target.value))}>
              {TARGET_PRESETS.map((t, i) => (
                <option key={t.key} value={i}>{t.label}</option>
              ))}
            </select>
          </label>
          <label className={labelClass}>직접 티커 (입력하면 위 선택 대신 사용)
            <input aria-label="직접 티커" className={inputClass} value={customKey}
              onChange={(e) => setCustomKey(e.target.value)} placeholder="예: NVDA"
              {...FIELDS.addManualForecast.targetKey} />
          </label>
          <label className={labelClass}>방향
            <select aria-label="예측 방향" className={inputClass} value={direction}
              onChange={(e) => setDirection(e.target.value as "up" | "down")}>
              <option value="up">상승 (기한값 &gt; 기준값)</option>
              <option value="down">하락 (기한값 &lt; 기준값)</option>
            </select>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className={labelClass}>확신도 %
              <input aria-label="확신도" className={inputClass} inputMode="numeric"
                value={confidence} onChange={(e) => setConfidence(e.target.value)}
                {...FIELDS.addManualForecast.confidencePct} />
            </label>
            <label className={labelClass}>기한 (일)
              <input aria-label="기한 일수" className={inputClass} inputMode="numeric"
                value={horizonDays} onChange={(e) => setHorizonDays(e.target.value)}
                {...FIELDS.addManualForecast.horizonDays} />
            </label>
          </div>
          <label className={`${labelClass} sm:col-span-2`}>근거
            <textarea aria-label="예측 근거" className={inputClass} rows={2}
              value={basis} onChange={(e) => setBasis(e.target.value)}
              placeholder="어떤 데이터와 메커니즘으로 이 방향을 보는가"
              {...FIELDS.addManualForecast.basis} />
          </label>
          <label className={`${labelClass} sm:col-span-2`}>무효화 조건 (선택)
            <input aria-label="무효화 조건" className={inputClass}
              value={invalidation} onChange={(e) => setInvalidation(e.target.value)}
              placeholder="어떤 일이 일어나면 이 판단이 틀린 것으로 볼 것인가"
              {...FIELDS.addManualForecast.invalidation} />
          </label>
          {formError && (
            <p className="text-[13px] font-bold text-[var(--bad)] sm:col-span-2" role="alert">{formError}</p>
          )}
          <div className="sm:col-span-2">
            <button type="submit" disabled={addManual.isPending}
              className="bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-60">
              {addManual.isPending ? "고정 중…" : "예측 고정"}
            </button>
          </div>
        </form>
      </section>

      <section aria-label="루프 규칙" className="mt-6">
        <SectionTitle>루프 규칙과 한계</SectionTitle>
        <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-[var(--dim)]">
          {data.rulesKo.map((line) => <li key={line}>{line}</li>)}
          <li>
            이 루프의 목적은 신호를 자랑하는 것이 아니라 신호가 죽는 것을 감지하는 것입니다.
            규칙 성과가 기준선 아래로 반복되면 그 사실 자체가 기록으로 남습니다.
          </li>
        </ul>
      </section>
    </div>
  );
}
