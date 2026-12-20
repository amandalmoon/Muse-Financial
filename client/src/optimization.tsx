// Stage 4: how this system should be optimized.
//
// The verdict up front, then the live evidence, then the blueprint.
// Core idea: keep the full listed universe, but stop treating every
// symbol, dataset and screen with the same intensity. Collection,
// maintenance, computation and LLM use are differentiated by grade,
// change and actual use; screens read precomputed snapshots instead
// of re-aggregating raw history on every open.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { SectionTitle } from "./components";
import { fmtKstFull } from "./lib";

function fmt(n: number): string {
  return n.toLocaleString("ko-KR");
}
function pct(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}%`;
}

const LAYERS: { layer: string; problem: string; target: string; device: string }[] = [
  {
    layer: "수집",
    problem: "전 종목 초기 소급과 일상 갱신이 같은 큐에서 경쟁하고, 실패 종목이 반복 재시도로 처리량을 잠식합니다.",
    target: "초기 소급 큐와 유지보수 큐를 분리하고, 유지보수는 등급·변화량·이벤트로 차등합니다.",
    device: "우선순위 점수(등급×노후도×관심×공시 이벤트), 제공처별 토큰 버킷, 체크포인트, 데드레터 큐",
  },
  {
    layer: "저장",
    problem: "원자료 행마다 개념 라벨·출처 URL·수집 시각이 반복되고, 원자료와 파생 결과가 같은 층에 섞여 있습니다.",
    target: "원자료는 감사·재계산용으로 보존하고, 화면용 파생 스냅샷을 별도 층으로 둡니다.",
    device: "개념·접수번호·배치 사전 정규화, 조회 패턴 기준 인덱스, 로그 보존 기간, 데이터 버전 워터마크",
  },
  {
    layer: "계산",
    problem: "스크리너·시장 폭·팩터·등급 집계가 화면을 열 때마다 대상 종목의 수년치 일봉과 재무 사실을 다시 읽어 계산합니다.",
    target: "마감·수집 직후 한 번 계산해 저장하고, 화면은 결과만 읽습니다. 같은 입력이면 같은 결과를 재사용합니다.",
    device: "종목별 일별 통계, 등급·섹터 집계, 월별 팩터, TTM 재무 스냅샷, 입력 해시 기반 캐시",
  },
  {
    layer: "조회 · 화면",
    problem: "갱신 한 번에 전체 쿼리를 무효화하고, 폴링과 큰 페이로드가 데이터 양에 비례해 늘어납니다.",
    target: "바뀐 데이터셋만 무효화하고, 화면별 페이로드 상한과 신선도 기준을 둡니다.",
    device: "데이터셋 버전 확인, 범위 지정 무효화, 페이지네이션·지연 로딩, 장중·표시 중에만 폴링",
  },
  {
    layer: "지능 · 비용",
    problem: "API로 되는 수집까지 에이전트 작업을 거치면 크레딧 소진이 곧 수집 중단이 됩니다.",
    target: "수집·계산은 결정적 코드가 맡고, LLM은 뉴스 검증·편집·연구 판단에만 씁니다.",
    device: "신규 사실당 에이전트 비용 측정, 사건 해시 캐시, 작은 패킷, 중복 사건 재독 금지",
  },
];

const APPLIED: { title: string; detail: string }[] = [
  {
    title: "목록 조회 — 전수 집계 스캔 제거",
    detail: "기업 목록·재무 커버리지가 열릴 때마다 수백만 행 재무 테이블을 GROUP BY 하던 경로를 없앴습니다. 수집 시점에 종목별 사실 수·최신 공시일을 메타데이터로 기록하고 목록은 그것만 읽으므로, 재무가 쌓일수록 느려지지 않습니다. 전체종목·상위 500·스크리너 목록도 필요한 열만 읽습니다.",
  },
  {
    title: "일봉 조회 — 기간만큼만, 병렬로",
    detail: "차트 패널이 30일 표시에도 종목별 10년 전체를 순차로 읽던 것을 요청 기간+기준봉만 종목 병렬로 읽도록 바꿨습니다. 일봉 테이블에는 (종목, 날짜, 종가, 거래량, 고가, 저가) 커버링 인덱스를 추가해 시장 폭·등급·스크리너의 구간 스캔이 인덱스만으로 끝납니다.",
  },
  {
    title: "목록 수집 — 다중행 저장",
    detail: "전체종목 목록 갱신이 약 7,400개 단일 행 문장이던 것을 200행 단위 다중행 upsert(약 37개 문장)로 바꿨습니다. 목록은 20시간 이상 지났을 때만 다시 받고, 실패해도 기존 목록으로 일봉 수집을 계속합니다.",
  },
  {
    title: "일봉 수집 — 무응답 대기 단축, 속도는 유지",
    detail: "Nasdaq 무응답 종목의 시간 초과를 20초에서 12초로 줄여 서킷 브레이커가 빨리 작동하고 레인이 성공 가능한 종목으로 돌아갑니다. 요청 속도(4레인·300ms 간격)는 올리지 않았습니다 — 속도를 올린 뒤 Nasdaq가 이 회선을 막은 전례가 있어, 처리량은 헛된 대기를 줄이는 쪽으로 확보합니다.",
  },
  {
    title: "화면 — 검색 디바운스와 캐시",
    detail: "전체종목 검색은 키 입력마다가 아니라 300ms 멈춤마다 조회하고 이전 페이지를 유지합니다. 목록·차트·스크리너·실무분석 결과는 5분 캐시를 써서 화면을 오갈 때 같은 집계를 반복하지 않으며, 수집 후에는 관련 쿼리만 무효화됩니다.",
  },
];

const CADENCE: { grade: string; price: string; financial: string; analysis: string }[] = [
  { grade: "핵심급", price: "장중 시세 + 마감 일봉 매일", financial: "공시 감지 즉시", analysis: "사전계산·알림·팩터 전부" },
  { grade: "확장급", price: "마감 일봉 매일", financial: "공시 감지 후 일괄", analysis: "사전계산·스크리너·등급 집계" },
  { grade: "관찰급", price: "주간 일봉 + 목록 스냅샷 매일", financial: "열 때 수집(온디맨드)", analysis: "중앙값 중심, 재무 집계는 보유율 충족 시" },
  { grade: "제외급", price: "목록 스냅샷 매일, 깊은 이력은 분기·온디맨드", financial: "온디맨드만", analysis: "종목별 표시만, 등급 집계 제외" },
  { grade: "미분류", price: "사유 해소 큐에서만 재시도", financial: "주식수 확인 후 등급 확정부터", analysis: "집계 제외, 사유 표시 유지" },
];

const ROADMAP: { stage: string; title: string; work: string; exit: string; gain: string }[] = [
  {
    stage: "4-1",
    title: "계측과 기준선",
    work: "이 진단 화면을 기준선으로 삼고, 액션별 응답 시간·페이로드, 수집 처리량(종목/시간), 백로그 ETA, 신규 사실당 에이전트 작업을 실행 기록에 남깁니다.",
    exit: "병목 순위를 가정이 아닌 실측으로 말할 수 있고, ETA가 처리량 실측으로 계산됩니다.",
    gain: "어디를 고쳐야 하는지 논쟁이 아니라 수치로 결정합니다.",
  },
  {
    stage: "4-2",
    title: "증분 수집과 우선순위 큐",
    work: "목록 스냅샷 diff로 바뀐 종목만, SEC는 공시 목록 확인 후 바뀐 기업만, FRED는 빈티지 기준으로 증분 수집합니다. 영구 불가 종목은 긴 재시도 주기로 분리합니다.",
    exit: "같은 신선도를 유지하면서 제공처 호출과 에이전트 작업이 기준선 대비 줄어듭니다.",
    gain: "수집 비용이 종목 수가 아니라 변화량에 비례하게 됩니다.",
  },
  {
    stage: "4-3",
    title: "사전계산 스냅샷과 캐시",
    work: "종목별 일별 통계(수익률·변동성·이동평균·거래대금), 등급·섹터 집계, 월별 팩터, TTM 재무를 마감 후 한 번 계산해 저장하고 화면은 스냅샷만 읽습니다.",
    exit: "스크리너·시장 폭·팩터 화면 응답이 원자료 행 수와 무관해집니다.",
    gain: "전 종목으로 넓혀도 화면 속도가 유지됩니다.",
  },
  {
    stage: "4-4",
    title: "저장 정규화와 비용 상한",
    work: "반복 문자열을 사전 테이블로 정규화하고, 로그 보존·인덱스를 정리하며, 작업별 호출·에이전트 예산 상한과 자동 강등 규칙을 둡니다. 연구 층은 동결을 유지합니다.",
    exit: "DB 증가율이 데이터 증가율보다 낮아지고, 예산 초과 시 핵심 수집부터 보호됩니다.",
    gain: "시스템이 커져도 운영 비용이 예측 가능해집니다.",
  },
];

const SLOS: { label: string; target: string; note: string }[] = [
  { label: "핵심급 신선도", target: "마감 일봉 다음 거래일 개장 전 반영", note: "장중 시세는 기존 5분 주기 유지" },
  { label: "수집 성공률", target: "최근 7일 99% 이상", note: "크레딧·인증 실패는 분리 집계" },
  { label: "백로그", target: "ETA를 실측 처리량으로 표시", note: "가정 기반 ETA는 4-1에서 교체" },
  { label: "화면 응답", target: "기준선 측정 후 상한 확정", note: "측정 전 목표를 지어내지 않음" },
  { label: "재무 집계 표시", target: "보유율 80%·표본 10개 이상만", note: "표본 편향 방지 규칙 유지" },
  { label: "LLM 비용", target: "신규 사실당 에이전트 작업 측정", note: "수집은 코드, 검증·편집만 LLM" },
];

export function OptimizationPanel() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["system-optimization"],
    queryFn: () => api.getSystemOptimization({}),
    staleTime: 5 * 60_000,
  });
  const data = query.data;

  return (
    <>
      <SectionTitle
        right={
          <button
            type="button"
            onClick={() => void queryClient.invalidateQueries({ queryKey: ["system-optimization"] })}
            aria-label="시스템 최적화 진단 다시 계산"
            className="border border-[var(--border-strong)] bg-[var(--surface-alt)] px-3 py-1.5 text-[13px] font-bold"
          >
            진단 다시 계산
          </button>
        }
      >
        4단계 · 시스템 최적화 구상
      </SectionTitle>

      <div className="border border-[var(--border-strong)] bg-[var(--surface)] px-4 py-4">
        <p className="headline text-lg font-black leading-snug sm:text-xl">
          전 종목 확보는 유지하고, 갱신·계산·조회의 강도만 차등한다
        </p>
        <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
          지금 병목은 데이터가 많다는 사실 자체가 아니라, 모든 종목과 화면을 같은 강도로 처리하는 방식입니다.
          핵심급은 시가총액의 대부분이지만 종목 수로는 소수이고, 관찰·제외급이 종목 수의 대부분입니다.
          그래서 최적화의 방향은 수집 범위를 줄이는 것이 아니라, 초기 소급은 전 종목으로 끝내고
          유지보수·사전계산·알림·LLM 사용을 등급과 변화량, 실제 사용에 비례시키는 것입니다.
          화면은 원자료를 다시 집계하지 않고 마감 후 사전계산한 스냅샷을 읽습니다.
        </p>
        {data && (
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            진단 기준 {fmtKstFull(data.generatedAt)} 한국 시간 · {data.methodKo}
          </p>
        )}
      </div>

      <h3 className="mt-6 text-sm font-black">목록·일봉 로딩 최적화 — 적용됨</h3>
      <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
        {APPLIED.map((row) => (
          <li key={row.title} className="px-3 py-2.5">
            <p className="text-sm font-black">{row.title}</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">{row.detail}</p>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        남은 구조적 과제는 아래 구상의 사전계산 스냅샷(4-3)입니다. 스크리너·시장 폭·팩터는 여전히 열 때
        구간 일봉을 집계하므로, 전 종목으로 분석 범위를 넓히기 전에는 스냅샷 층이 필요합니다.
      </p>

      {query.isPending && <p className="py-4 text-sm text-[var(--dim)]">시스템 진단을 불러오는 중입니다…</p>}
      {query.error && (
        <p className="py-4 text-sm text-[var(--bad)]">
          진단을 불러오지 못했습니다. 아래 구상은 그대로이며, 수치는 다시 계산으로 확인할 수 있습니다.
        </p>
      )}

      {data && (
        <>
          <div className="mt-3 grid grid-cols-2 gap-px border border-[var(--border)] bg-[var(--border)] lg:grid-cols-4">
            {[
              ["상장 증권", `${fmt(data.scale.listedSecurities)}개`, `보통주·ADR ${fmt(data.scale.equity)} · 그 외 ${fmt(data.scale.nonEquity)} · S&P 500 ${fmt(data.scale.sp500)}`],
              ["저장 일봉 · 재무", `${fmt(data.scale.priceRows)}행`, `재무 사실 ${fmt(data.scale.financialFacts)}건 (진행 메타데이터 합계)`],
              ["수집 백로그", `일봉 ${fmt(data.backlog.priceMissing)}종목`, `재무 미보유 ${fmt(data.backlog.financialMissing)}종목 · 미분류 ${fmt(data.backlog.unclassified)}종목`],
              ["최근 7일 운영", `실행 ${fmt(data.operations.runs7d)}회`, `성공률 ${pct(data.operations.successRate7d)} · 에이전트 작업 ${fmt(data.operations.agentTasks7d)}회 · API 약 ${fmt(data.operations.apiCalls7d)}회`],
            ].map(([label, value, note]) => (
              <div key={label} className="bg-[var(--surface)] px-3 py-3">
                <p className="text-xs font-bold text-[var(--dim)]">{label}</p>
                <p className="tnum mt-1 text-lg font-black leading-tight">{value}</p>
                <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">{note}</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            지표 시리즈 {fmt(data.scale.indicatorSeries)}개 · 검증 뉴스 {fmt(data.scale.newsEvents)}건 ·
            법안 {fmt(data.scale.bills)}건 · 일정 {fmt(data.scale.calendarEvents)}건.
            백로그 ETA는 시간당 240종목 가정 시 약{" "}
            {data.backlog.etaHoursAt120PerHour === null
              ? "—"
              : `${data.backlog.etaHoursAt120PerHour.toFixed(1)}시간`}
            입니다. {data.backlog.etaNoteKo}
          </p>

          <h3 className="mt-6 text-sm font-black">등급별 현재 상태 — 차등의 근거</h3>
          <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.grades.map((grade) => (
              <li key={grade.grade} className="px-3 py-2.5">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-sm font-black">{grade.labelKo}</span>
                  <span className="tnum text-sm font-bold">{fmt(grade.count)}종목</span>
                  <span className="text-xs text-[var(--dim)]">시가총액 비중 {pct(grade.capSharePct)}</span>
                  <span className="text-xs text-[var(--dim)]">확정 등급 {pct(grade.confirmedPct)}</span>
                </div>
                <p className="tnum mt-1 text-xs leading-relaxed text-[var(--dim)]">
                  일봉 소급 {pct(grade.priceCoveragePct)} (남은 {fmt(grade.priceMissing)}종목) ·
                  재무 보유 {pct(grade.financialCoveragePct)} (남은 {fmt(grade.financialMissing)}종목)
                </p>
                <div
                  className="mt-1.5 h-1.5 bg-[var(--surface-alt)]"
                  role="img"
                  aria-label={`${grade.labelKo} 일봉 소급 ${pct(grade.priceCoveragePct)}, 재무 보유 ${pct(grade.financialCoveragePct)}`}
                >
                  <div
                    className="h-full bg-[var(--bronze)]"
                    style={{ width: `${Math.min(100, Math.max(0, grade.priceCoveragePct ?? 0))}%` }}
                  />
                </div>
              </li>
            ))}
          </ul>

          <h3 className="mt-6 text-sm font-black">병목 순위 — 먼저 고칠 것</h3>
          <ol className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
            {data.bottlenecks.map((item) => (
              <li key={item.rank} className="px-3 py-3">
                <p className="text-sm font-black leading-snug">
                  <span className="tnum mr-2 font-mono text-[var(--accent)]">{item.rank}</span>
                  {item.titleKo}
                  <span
                    className="ml-2 text-xs font-bold"
                    style={{
                      color: item.severityKo === "높음" ? "var(--bad)"
                        : item.severityKo === "중간" ? "var(--warn)" : "var(--dim)",
                    }}
                  >
                    {item.layerKo} · {item.severityKo}
                  </span>
                </p>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">{item.evidenceKo}</p>
                <p className="mt-1 text-[13px] leading-relaxed">
                  <strong>조치</strong> {item.actionKo}
                </p>
              </li>
            ))}
          </ol>
        </>
      )}

      <h3 className="mt-6 text-sm font-black">목표 구조 — 다섯 층</h3>
      <div className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
        {LAYERS.map((row) => (
          <article key={row.layer} className="px-3 py-3 sm:grid sm:grid-cols-[7rem_1fr] sm:gap-3">
            <h4 className="text-sm font-black">{row.layer}</h4>
            <div className="mt-1 space-y-1 text-[13px] leading-relaxed sm:mt-0">
              <p><span className="font-bold text-[var(--bad)]">지금</span> <span className="text-[var(--dim)]">{row.problem}</span></p>
              <p><span className="font-bold text-[var(--ok)]">목표</span> {row.target}</p>
              <p className="text-xs text-[var(--dim)]">장치: {row.device}</p>
            </div>
          </article>
        ))}
      </div>

      <h3 className="mt-6 text-sm font-black">등급별 유지보수 차등안</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
        제안입니다. 현재 수집 범위를 즉시 바꾸지 않으며, 전 종목 초기 소급이 끝난 뒤 유지보수 단계에 적용합니다.
        공시·실적·가격 급변 이벤트가 있으면 등급과 무관하게 즉시 승격해 수집합니다.
      </p>
      <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
        {CADENCE.map((row) => (
          <li key={row.grade} className="px-3 py-2.5 text-[13px] leading-relaxed">
            <span className="font-black">{row.grade}</span>
            <span className="text-[var(--dim)]">
              {" "}· 가격 {row.price} · 재무 {row.financial} · 분석 {row.analysis}
            </span>
          </li>
        ))}
      </ul>

      <h3 className="mt-6 text-sm font-black">실행 순서와 완료 기준</h3>
      <ol className="mt-2 space-y-3">
        {ROADMAP.map((row) => (
          <li key={row.stage} className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
            <p className="text-sm font-black">
              <span className="tnum mr-2 font-mono text-[var(--accent)]">{row.stage}</span>
              {row.title}
            </p>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--dim)]">{row.work}</p>
            <p className="mt-1 text-[13px] leading-relaxed"><strong>완료 기준</strong> {row.exit}</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]"><strong className="text-[var(--text)]">기대 효과</strong> {row.gain}</p>
          </li>
        ))}
      </ol>

      <h3 className="mt-6 text-sm font-black">운영 목표</h3>
      <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)] bg-[var(--surface)]">
        {SLOS.map((row) => (
          <li key={row.label} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2.5 text-[13px]">
            <span className="font-black">{row.label}</span>
            <span className="font-bold">{row.target}</span>
            <span className="text-xs text-[var(--dim)]">{row.note}</span>
          </li>
        ))}
      </ul>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
          <h4 className="text-sm font-black">하지 않을 것</h4>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-[var(--dim)]">
            <li>수집 범위를 핵심급으로 되돌려 전 종목 확보를 포기하지 않습니다.</li>
            <li>승인 없이 원자료를 삭제하거나 오래된 일봉을 다운샘플하지 않습니다.</li>
            <li>유료 실시간 피드를 전제로 설계하지 않습니다. 무료 출처의 한계는 표시로 구분합니다.</li>
            <li>동결된 연구 층을 최적화 명목으로 다시 확장하지 않습니다.</li>
            <li>측정 없이 주기를 줄이거나 캐시를 넣어 신선도를 희생하지 않습니다.</li>
          </ul>
        </div>
        <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
          <h4 className="text-sm font-black">결정이 필요한 것</h4>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-[var(--dim)]">
            <li>제외급 유지보수 주기 — 추천: 목록 매일, 깊은 이력은 분기·온디맨드.</li>
            <li>로그·실행 기록 보존 기간 — 추천: 상세 로그 90일, 집계는 영구 보존.</li>
            <li>예산 초과 시 강등 순서 — 추천: 뉴스·연구부터 줄이고 핵심 수집은 마지막까지 보호.</li>
          </ul>
          <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
            이 결정 전에도 4-1 계측과 4-2 증분 수집은 진행할 수 있습니다.
          </p>
        </div>
      </div>
    </>
  );
}
