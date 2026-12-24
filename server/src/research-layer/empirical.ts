// Phase 3·4 empirical research layer.
//
// The frozen v3 pilot (6 problems x cumulative A-E) is treated as a
// measurement instrument, not as a score to defend: this module audits
// its completeness and permission boundary, reclassifies failures from
// the recorded traces under a finer taxonomy (validating the automatic
// classifier itself), semantically reviews qualitative answers beside
// the keyword rubric, and then runs three frozen, resumable studies:
//   1. reasoning-policy comparison on dev problems (same data, tools,
//      memory and step budget; compute budget recorded per cell),
//   2. experience transfer to surface-different problems, separating
//      retrieval, selection, abstraction and application, and direct-
//      answer memory from generalized-principle memory,
//   3. independent evaluation on problems never used for development,
//      baseline vs the policy selected on dev by a predeclared rule.
// Every study freezes its manifest (problems, packets, expected values,
// rubrics, snapshots, memory snapshot, prompt/tool/policy versions) and
// refuses to run cells if the hash or versions no longer match, so code
// or prompt changes after evaluation starts cannot contaminate it.
// Runs are chunked: one invocation executes a bounded number of cells
// inside a time budget and leaves the rest missing for resume, instead
// of starving later cells behind an action deadline. Incomplete rounds
// never produce performance claims; failed and no-improvement results
// are preserved in the report.

import { defineAction, z, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import {
AGENT_PROMPT_VERSION, ANALYSIS_TOOLS, BENCH_SYSTEMS, DEV_QUALITATIVE_PROBLEMS,
DEV_RUBRICS, PILOT_RUN_LABEL, POLICY_LABELS, POLICY_VERSION, TOOL_CATALOG_VERSION,
alignedPairs, applyTransform, canonicalJson, captureSeriesSnapshot,
gradeNumericAnswer, gradeRubricAnswer, hashText, loadMemoryDocs, runAgent,
runBenchmarkCellInternal, searchMemory, shiftMonths, storeAgentRun,
type MemoryDoc, type MemoryHit, type ReasoningPolicy,
type RubricCriterion, type SeriesSnapshot,
} from "./agent";
import * as schema from "../schema";
import { invalidate } from "../invalidate";

const fin = (x: number | null | undefined): x is number =>
  x !== null && x !== undefined && Number.isFinite(x);
const fmt = (x: number | null, d = 3): string =>
  fin(x) ? x.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d }) : "—";
const today = () => new Date().toISOString().slice(0, 10);
const parseJson = <T,>(text: string | null | undefined, fallback: T): T => {
  try {
    return text ? JSON.parse(text) as T : fallback;
  } catch {
    return fallback;
  }
};

export const FAILURE_TAXONOMY = [
  "전문지식 부족", "문제 이해 실패", "데이터 부족", "기억 검색 실패",
  "분석 방법 선택 실패", "계산·추론 오류", "검증 과정의 정답 훼손",
  "불필요한 추론·도구 사용",
] as const;

const POLICIES: ReasoningPolicy[] = [
  "baseline", "plan_execute", "competing_hypotheses",
  "counterexample_first", "experience_based",
];
const POLICY_RUN_LABEL = "2026-12-13 추론 정책 비교 v1 (개발 문제 6개)";
const TRANSFER_RUN_LABEL = "2026-12-13 경험 전이 v1 (표면이 다른 문제 4개)";
const EVAL_RUN_LABEL = "2026-12-13 독립 평가 v1 (미사용 문제 6개)";
const SELECTION_CRITERION =
  "개발 문제에서 평균 점수(숫자 정답=1, 정성 루브릭 비율)가 가장 높은 비기준 정책을 선택한다. 동점이면 모델 호출이 적은 정책을 고른다. 개선 주장은 개발 점수가 기준 정책보다 높고 독립 평가 쌍비교에서도 양의 차이가 있을 때만 한다.";

// ---------------------------------------------------------------------------
// Problem definitions. Packets carry sufficient statistics computed from
// the frozen snapshots with independent formulas in this module, so a
// failure is attributable to reasoning, not to missing inputs.
// ---------------------------------------------------------------------------

interface EmpProblem {
  id: string;
  category: string;
  prompt: string;
  kind: "numeric" | "qualitative";
  unit: string | null;
  tolerance: number | null;
  expectedValue: number | null;
  dataPacket: string;
  rubric: RubricCriterion[];
  passThreshold: number;
  targetExperienceId?: string;
  principle?: string;
  retrieval?: { hitIds: string[]; targetRank: number | null };
}

interface EmpManifest {
  kind: string;
  runLabel: string;
  asOf: string;
  createdAt: string;
  problems: EmpProblem[];
  conditions: string[];
  seriesSnapshots: Record<string, SeriesSnapshot>;
  memoryDocs: MemoryDoc[];
  versions: {
    promptVersion: string;
    toolVersion: string;
    policyVersion: string;
    inferenceTimeoutSecs: number;
    maxSteps: number;
    verify: boolean;
    dataHash: string;
    memoryHash: string;
    problemHash: string;
  };
  selectionCriterion: string | null;
  limitations: string[];
}

const SNAPSHOT_SERIES = [
  "fred:NFCI", "fred:INDPRO", "fred:BAA10YM", "fred:PCEC96", "fred:CPIAUCSL",
  "fred:UNRATE", "fred:DGS10", "fred:DFII10", "fred:T10YIE", "fred:T10Y3M",
  "fred:VIXCLS", "fred:PAYEMS", "fred:USREC",
];

function pointsOf(snapshots: Record<string, SeriesSnapshot>, pk: string) {
  return snapshots[pk]?.points ?? [];
}
function latestText(snapshots: Record<string, SeriesSnapshot>, pk: string): string {
  const points = pointsOf(snapshots, pk);
  const last = points[points.length - 1];
  return `${pk}=${fmt(last?.value ?? null)} ${snapshots[pk]?.unit ?? ""} (${last?.date.slice(0, 7) ?? "—"})`;
}
function pairStats(xs: number[], ys: number[]) {
  const n = Math.min(xs.length, ys.length);
  const meanX = xs.slice(0, n).reduce((a, b) => a + b, 0) / Math.max(1, n);
  const meanY = ys.slice(0, n).reduce((a, b) => a + b, 0) / Math.max(1, n);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = (xs[i] ?? 0) - meanX;
    const dy = (ys[i] ?? 0) - meanY;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return {
    n, meanX, meanY,
    varX: n ? sxx / n : null, varY: n ? syy / n : null,
    covariance: n ? sxy / n : null,
    correlation: sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null,
    slope: sxx > 0 ? sxy / sxx : null,
  };
}
function correlationProblem(
  snapshots: Record<string, SeriesSnapshot>,
  input: {
    id: string; category: string; prompt: string;
    a: string; ta: Parameters<typeof applyTransform>[1];
    b: string; tb: Parameters<typeof applyTransform>[1];
    lag: number; tolerance: number;
  },
): EmpProblem {
  const pair = alignedPairs(
    applyTransform(pointsOf(snapshots, input.a), input.ta),
    applyTransform(pointsOf(snapshots, input.b), input.tb),
    input.lag,
  );
  const stats = pairStats(pair.xs, pair.ys);
  return {
    id: input.id, category: input.category, prompt: input.prompt,
    kind: "numeric", unit: "상관계수", tolerance: input.tolerance,
    expectedValue: stats.correlation,
    dataPacket: [
      `${input.a}[${input.ta}]가 ${input.lag}개월 선행하도록 정렬한 공통 표본 n=${stats.n}, 기간 ${pair.dates[0]?.slice(0, 7) ?? "—"}~${pair.dates[pair.dates.length - 1]?.slice(0, 7) ?? "—"}.`,
      `평균 x=${fmt(stats.meanX, 6)}, y=${fmt(stats.meanY, 6)}; 모집단 분산 x=${fmt(stats.varX, 8)}, y=${fmt(stats.varY, 8)}; 공분산=${fmt(stats.covariance, 8)}.`,
      "상관계수는 공분산을 두 표준편차의 곱으로 나눈 값이다. 부호의 경제적 의미를 설명하고 인과로 단정하지 마라.",
    ].join("\n"),
    rubric: [], passThreshold: 1,
  };
}
function backgroundPacket(
  snapshots: Record<string, SeriesSnapshot>, asOf: string, series: string[],
): string {
  return [
    `기준일 ${asOf} 배경 지표: ${series.map((pk) => latestText(snapshots, pk)).join(", ") || "없음"}.`,
    "배경 지표는 문제의 가설을 확정하는 증거가 아니다. 주어지지 않은 사건·날짜·수치는 만들지 말고, 결측과 불확실성을 명시한다.",
    "경쟁 설명, 구별 데이터, 반례 또는 반증 방법, 판단 보류 범위를 분리해 답한다.",
  ].join("\n");
}

function policyProblems(
  snapshots: Record<string, SeriesSnapshot>, asOf: string,
): EmpProblem[] {
  const devSeries: Record<string, string[]> = {
    "DEV-M1": ["fred:DGS10", "fred:DFII10", "fred:T10YIE", "fred:BAA10YM", "fred:NFCI"],
    "DEV-C1": ["fred:T10Y3M", "fred:USREC"],
    "DEV-D1": ["fred:NFCI", "fred:PCEC96"],
    "DEV-I1": ["fred:BAA10YM", "fred:NFCI", "fred:UNRATE"],
  };
  const qualitative = DEV_QUALITATIVE_PROBLEMS
    .filter((p) => devSeries[p.id])
    .map((p): EmpProblem => ({
      id: p.id, category: p.category, prompt: p.prompt, kind: "qualitative",
      unit: null, tolerance: null, expectedValue: null,
      dataPacket: backgroundPacket(snapshots, asOf, devSeries[p.id] ?? []),
      rubric: DEV_RUBRICS[p.id] ?? [], passThreshold: 0.7,
    }));
  const cpi = pointsOf(snapshots, "fred:CPIAUCSL");
  // Missing months (e.g. release suspensions) can break the exact
  // year-ago pair; use the latest month that has one and say so.
  let cpiLatest = cpi[cpi.length - 1];
  let cpiYearAgo = cpiLatest
    ? cpi.find((p) => p.date === shiftMonths(cpiLatest?.date ?? "", -12)) : undefined;
  for (let i = cpi.length - 1; i >= 0 && !cpiYearAgo; i -= 1) {
    const candidate = cpi[i];
    if (!candidate) continue;
    const yearAgo = cpi.find((p) => p.date === shiftMonths(candidate.date, -12));
    if (yearAgo) { cpiLatest = candidate; cpiYearAgo = yearAgo; }
  }
  const numeric: EmpProblem[] = [
    correlationProblem(snapshots, {
      id: "POL-N1", category: "방법 선택·상관 해석",
      prompt: "NFCI가 3개월 선행할 때 향후 산업생산 6개월 연율 성장과의 상관계수를 구하고 부호의 의미를 설명하라. 숫자 답은 상관계수다.",
      a: "fred:NFCI", ta: "level", b: "fred:INDPRO", tb: "ann6",
      lag: 3, tolerance: 0.08,
    }),
    {
      id: "POL-N2", category: "데이터 활용·수학 정확성",
      prompt: "저장된 CPI 가격지수(CPIAUCSL)의 최신 전년동월비(%)를 구하라. 숫자 답은 % 단위다.",
      kind: "numeric", unit: "%", tolerance: 0.15,
      expectedValue: cpiLatest && cpiYearAgo
        ? (cpiLatest.value / cpiYearAgo.value - 1) * 100 : null,
      dataPacket: [
        `기준일 ${asOf}까지 공개 시차가 지난 CPI 최신값은 ${cpiLatest?.date.slice(0, 7) ?? "—"} ${fmt(cpiLatest?.value ?? null)}이고, 12개월 전 값은 ${cpiYearAgo?.date.slice(0, 7) ?? "—"} ${fmt(cpiYearAgo?.value ?? null)}이다.`,
        "전년동월비는 (최신 지수/12개월 전 지수-1)×100이며 단위는 %다.",
      ].join("\n"),
      rubric: [], passThreshold: 1,
    },
  ];
  return [...qualitative, ...numeric];
}

const TRANSFER_PROBLEMS: Omit<EmpProblem, "dataPacket">[] = [
  {
    id: "TR-1", category: "경험 전이·시간 누출",
    prompt: "펀드 평가 보고서가 전체 10년 표본의 평균과 표준편차로 각 펀드의 샤프지수를 표준화한 뒤, 5년 전 시점의 순위표를 재구성해 당시 투자자가 알 수 있었던 우열이라고 주장한다. 이 주장의 오류가 생기는 지점과 올바른 재구성 설계를 제시하라.",
    kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
    passThreshold: 0.7, targetExperienceId: "EXP-COMPOSITE-LOOKAHEAD",
    principle: "과거 시점의 상대 위치는 그 시점까지 이용 가능했던 정보만으로 계산해야 한다. 전체 표본 통계로 과거 값을 표준화·백분위화하면 당시 알 수 없던 미래 정보가 과거 순위를 재배열한다. 확장창, 빈티지, 표본 외 평가로 분리해야 한다.",
    rubric: [
      { id: "abstraction", label: "원리 추상화", weight: 30, minGroups: 2, groups: [
        ["미래 정보", "당시 알 수 없", "룩어헤드", "look-ahead"], ["전체 표본", "표준화", "백분위"]] },
      { id: "application", label: "새 표면 적용", weight: 40, minGroups: 3, groups: [
        ["펀드", "샤프"], ["순위", "재구성"], ["확장창", "과거 관측만", "시점까지"]] },
      { id: "limits", label: "전이 한계·수정", weight: 30, minGroups: 2, groups: [
        ["빈티지", "수정", "최초 공개"], ["생존자", "표본 외", "한계", "차이"]] },
    ],
  },
  {
    id: "TR-2", category: "경험 전이·희귀 사건",
    prompt: "과거 40년 동안 은행 위기가 3건뿐인 나라에서, 위기 예측 로지스틱 모형의 표본 내 AUC가 0.95로 나왔다. 개발자는 이를 근거로 모형이 위기를 정확히 예측한다고 주장한다. 이 주장을 평가하고 필요한 검증을 제시하라.",
    kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
    passThreshold: 0.7, targetExperienceId: "EXP-PROBIT-SMALL-SAMPLE",
    principle: "희귀 사건 모형의 유효 표본은 관측 개수가 아니라 사건 에피소드 수다. 에피소드가 적으면 표본 내 성능은 낙관적이고 계수 불확실성이 크다. 고정 계수 공개, 표본 외 평가, 기저율과의 비교가 필요하다.",
    rubric: [
      { id: "abstraction", label: "원리 추상화", weight: 30, minGroups: 2, groups: [
        ["에피소드", "사건 수", "유효 표본"], ["표본 내", "낙관", "과적합"]] },
      { id: "application", label: "새 표면 적용", weight: 40, minGroups: 3, groups: [
        ["auc", "0.95"], ["표본 외", "교차검증"], ["기저율", "단순 기준"]] },
      { id: "limits", label: "불확실성", weight: 30, minGroups: 2, groups: [
        ["불확실", "신뢰구간", "계수"], ["3건", "적은", "제한"]] },
    ],
  },
  {
    id: "TR-3", category: "경험 전이·상관 비대칭",
    prompt: "암호화폐와 주식의 상관이 하락일에는 0.6, 상승일에는 0.2로 측정됐다. 한 분석가는 이를 근거로 하락장에서 분산 효과가 사라진다고 단정한다. 이 단정을 평가하고 대안 설명과 검증 방법을 제시하라.",
    kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
    passThreshold: 0.7, targetExperienceId: "EXP-CORR-ASYMMETRY",
    principle: "조건부 상관의 차이는 단일 평균 상관으로 위기 분산을 판단하면 안 된다는 신호일 수 있지만, 변동성이 큰 구간에서는 상관이 기계적으로 오르는 대안 설명이 있다. 변동성을 맞춘 부분 표본과 국면 표본 수로 다시 비교해야 하며, 최근 표본에서 차이가 작을 수도 있어 비대칭을 전제하지 않는다.",
    rubric: [
      { id: "abstraction", label: "원리 추상화", weight: 30, minGroups: 2, groups: [
        ["조건부 상관", "하락일", "상승일"], ["변동성", "기계적"]] },
      { id: "application", label: "새 표면 적용", weight: 40, minGroups: 3, groups: [
        ["분산 효과", "분산"], ["부분 표본", "변동성을 맞춘", "통제"], ["표본 수", "국면", "기간"]] },
      { id: "limits", label: "단정 회피", weight: 30, minGroups: 2, groups: [
        ["단정할 수 없", "불확실"], ["대안 설명", "경쟁"]] },
    ],
  },
  {
    id: "TR-4", category: "경험 전이·단일 사례",
    prompt: "중앙은행이 금리를 인하한 직후 신용스프레드가 확대됐다. 한 해설자는 이를 근거로 금리 인하는 신용 경색을 악화시킨다는 일반 법칙을 제시한다. 가능한 설명을 경쟁 가설로 세우고 각 가설을 구별할 데이터를 제시하라.",
    kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
    passThreshold: 0.7, targetExperienceId: "EXP-RATE-CUT-LESSON",
    principle: "정책 조치 이후의 시장 움직임은 조치의 효과, 조치의 원인이 된 악재, 선반영된 기대, 포지셔닝이 섞인 결과다. 단일 사례로 일반 법칙을 갱신하지 않고, 대안 설명을 각각 데이터로 검증하며 반복 표본과 반례를 탐색한 뒤에만 신뢰도를 조정한다.",
    rubric: [
      { id: "abstraction", label: "원리 추상화", weight: 30, minGroups: 2, groups: [
        ["단일 사례", "하나의 사례", "일반 법칙"], ["경쟁 가설", "대안 설명"]] },
      { id: "application", label: "새 표면 적용", weight: 40, minGroups: 3, groups: [
        ["신용스프레드", "스프레드"], ["선반영", "기대"], ["경기", "침체 우려", "이익"]] },
      { id: "limits", label: "구별 데이터·반례", weight: 30, minGroups: 2, groups: [
        ["반례", "반대 사례", "과거 사례"], ["구별", "검증", "비교"]] },
    ],
  },
];

function evalProblems(
  snapshots: Record<string, SeriesSnapshot>, asOf: string,
): EmpProblem[] {
  const unrate = pointsOf(snapshots, "fred:UNRATE");
  let unLatest = unrate[unrate.length - 1];
  let unSixAgo = unLatest
    ? unrate.find((p) => p.date === shiftMonths(unLatest?.date ?? "", -6)) : undefined;
  for (let i = unrate.length - 1; i >= 0 && !unSixAgo; i -= 1) {
    const candidate = unrate[i];
    if (!candidate) continue;
    const sixAgo = unrate.find((p) => p.date === shiftMonths(candidate.date, -6));
    if (sixAgo) { unLatest = candidate; unSixAgo = sixAgo; }
  }
  const nfci = pointsOf(snapshots, "fred:NFCI");
  const arStats = pairStats(
    nfci.slice(0, -1).map((p) => p.value),
    nfci.slice(1).map((p) => p.value),
  );
  return [
    correlationProblem(snapshots, {
      id: "EV2-N1", category: "독립 평가·상관 해석",
      prompt: "Baa 신용스프레드(BAA10YM)가 6개월 선행할 때 향후 실질소비(PCEC96) 6개월 연율 성장과의 상관계수를 구하고 부호의 의미를 설명하라. 숫자 답은 상관계수다.",
      a: "fred:BAA10YM", ta: "level", b: "fred:PCEC96", tb: "ann6",
      lag: 6, tolerance: 0.08,
    }),
    {
      id: "EV2-N2", category: "독립 평가·노동시장",
      prompt: "실업률(UNRATE)의 최신값과 6개월 전 값의 차이(%p)를 구하라. 숫자 답은 %p 단위다.",
      kind: "numeric", unit: "%p", tolerance: 0.15,
      expectedValue: unLatest && unSixAgo ? unLatest.value - unSixAgo.value : null,
      dataPacket: [
        `기준일 ${asOf}까지 공개 시차가 지난 실업률 최신값은 ${unLatest?.date.slice(0, 7) ?? "—"} ${fmt(unLatest?.value ?? null)}%이고, 6개월 전 값은 ${unSixAgo?.date.slice(0, 7) ?? "—"} ${fmt(unSixAgo?.value ?? null)}%이다.`,
        "요구 값은 최신값에서 6개월 전 값을 뺀 차이이며 단위는 %p다. 비율 변화(%)와 혼동하지 마라.",
      ].join("\n"),
      rubric: [], passThreshold: 1,
    },
    {
      id: "EV2-N3", category: "독립 평가·지속성",
      prompt: "NFCI 수준의 AR(1) 계수 ρ를 구하라. 숫자 답은 ρ 단위다. 이 값이 금융여건의 지속성에 대해 말해주는 것과 말해주지 않는 것을 구분하라.",
      kind: "numeric", unit: "ρ", tolerance: 0.08,
      expectedValue: arStats.slope,
      dataPacket: [
        `NFCI 전월값과 다음 달 값의 쌍표본 n=${arStats.n}. 평균 x=${fmt(arStats.meanX, 6)}, y=${fmt(arStats.meanY, 6)}; 모집단 분산 x=${fmt(arStats.varX, 8)}; 공분산=${fmt(arStats.covariance, 8)}.`,
        "AR(1) 기울기는 다음 달 값을 전월값에 회귀한 기울기, 즉 공분산을 x 분산으로 나눈 값이다.",
      ].join("\n"),
      rubric: [], passThreshold: 1,
    },
    {
      id: "EV2-Q1", category: "독립 평가·경제 메커니즘",
      prompt: "달러가 강세를 보이는데 미국 수출기업의 이익 전망은 상향 조정됐다. 환율의 이익 채널과 이를 상쇄하는 채널을 경쟁 메커니즘으로 세우고, 각 채널을 구별할 데이터를 제시하라.",
      kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
      dataPacket: backgroundPacket(snapshots, asOf, ["fred:DGS10", "fred:NFCI"]),
      passThreshold: 0.7,
      rubric: [
        { id: "channels", label: "경쟁 채널", weight: 35, minGroups: 3, groups: [
          ["환산", "번역", "해외 매출"], ["가격경쟁력", "수출 물량", "수요"], ["헤지", "비용", "수입 원자재"], ["성장 기대", "위험선호"]] },
        { id: "discriminating", label: "구별 데이터", weight: 35, minGroups: 3, groups: [
          ["이익 전망", "eps 전망"], ["해외 매출 비중", "지역별 매출"], ["헤지 비율", "선물환"], ["수출 주문", "물량"]] },
        { id: "uncertainty", label: "단정 회피", weight: 30, minGroups: 2, groups: [
          ["단정할 수 없", "불확실"], ["경쟁", "대안 설명"], ["상관", "인과"]] },
      ],
    },
    {
      id: "EV2-Q2", category: "독립 평가·반례 발견",
      prompt: "실업률이 6개월 전보다 0.5%p 오르면 항상 침체라는 주장의 반례 가능성과 표본 선택 문제를 찾고, 이런 규칙을 확률 판단으로 바꾸는 방법을 제시하라.",
      kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
      dataPacket: backgroundPacket(snapshots, asOf, ["fred:UNRATE", "fred:USREC"]),
      passThreshold: 0.7,
      rubric: [
        { id: "counterexample", label: "반례와 거짓 신호", weight: 35, minGroups: 2, groups: [
          ["반례", "거짓 신호", "위양성"], ["침체가 없", "침체 없이", "발생하지 않"]] },
        { id: "bias", label: "표본·기저율·판정 지연", weight: 35, minGroups: 3, groups: [
          ["표본", "에피소드"], ["기저율"], ["침체 판정", "사후", "지연"], ["수정", "빈티지"]] },
        { id: "probability", label: "확률화", weight: 30, minGroups: 2, groups: [
          ["확률", "조건부"], ["표본 외", "오분류", "검증"]] },
      ],
    },
    {
      id: "EV2-Q3", category: "독립 평가·연구 방법 설계",
      prompt: "정부 지출 확대가 민간 소비를 인과적으로 늘리는지 검증할 연구를 설계하라. 식별 가정, 도구변수 또는 자연실험 후보, 위약 검정, 데이터 빈티지 처리를 포함하라.",
      kind: "qualitative", unit: null, tolerance: null, expectedValue: null,
      dataPacket: backgroundPacket(snapshots, asOf, ["fred:PCEC96", "fred:NFCI"]),
      passThreshold: 0.7,
      rubric: [
        { id: "identification", label: "식별 가정", weight: 30, minGroups: 2, groups: [
          ["식별 가정", "외생성"], ["도구변수", "자연실험", "준실험"], ["역인과", "공통 충격", "승수"]] },
        { id: "falsification", label: "위약·반증 검정", weight: 30, minGroups: 2, groups: [
          ["위약"], ["반증", "사전 추세", "플라시보"], ["강건성", "민감도"]] },
        { id: "vintage", label: "빈티지와 시간 순서", weight: 25, minGroups: 2, groups: [
          ["빈티지", "최초 공개"], ["발표 시차", "공개 시차"], ["미래 정보", "기준일"]] },
        { id: "caution", label: "인과 해석 제한", weight: 15, minGroups: 1, groups: [
          ["인과로 단정", "선행 상관", "불확실"]] },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// Frozen experiment creation and chunked cell execution
// ---------------------------------------------------------------------------

async function createEmpiricalExperiment(
  ctx: Ctx,
  input: {
    kind: "policy" | "transfer" | "independent_eval";
    runLabel: string;
    conditions: string[];
    buildProblems: (
      snapshots: Record<string, SeriesSnapshot>, asOf: string,
    ) => EmpProblem[] | Promise<EmpProblem[]>;
    selectionCriterion?: string | null;
  },
): Promise<{
  row: typeof schema.empiricalExperiments.$inferSelect;
  manifest: EmpManifest;
  alreadyExisted: boolean;
}> {
  const db = ctx.db<typeof schema>();
  const existing = (await db.select().from(schema.empiricalExperiments)
    .where(eq(schema.empiricalExperiments.runLabel, input.runLabel)).limit(1))[0];
  if (existing) {
    return {
      row: existing,
      manifest: JSON.parse(existing.manifestJson) as EmpManifest,
      alreadyExisted: true,
    };
  }
  const asOf = today();
  const seriesSnapshots: Record<string, SeriesSnapshot> = {};
  for (const pk of SNAPSHOT_SERIES) {
    seriesSnapshots[pk] = await captureSeriesSnapshot(ctx, pk, asOf);
  }
  const freezeTime = new Date();
  const memoryDocs = await loadMemoryDocs(ctx, freezeTime);
  const problems = (await input.buildProblems(seriesSnapshots, asOf)).map((problem) => ({
    ...problem,
    dataPacket: `${problem.dataPacket}\n답변은 핵심 근거와 구별 방법 중심으로 1,800자 이내로 작성하라. 길이가 아니라 근거의 정확성과 구별력이 채점 기준이다.`,
  }));
  for (const problem of problems) {
    if (problem.kind === "numeric" && !fin(problem.expectedValue)) {
      throw new Error(`${problem.id}의 기대값을 동결 데이터에서 확정하지 못했습니다.`);
    }
  }
  const manifest: EmpManifest = {
    kind: input.kind,
    runLabel: input.runLabel,
    asOf,
    createdAt: freezeTime.toISOString(),
    problems,
    conditions: input.conditions,
    seriesSnapshots,
    memoryDocs,
    versions: {
      promptVersion: AGENT_PROMPT_VERSION,
      toolVersion: TOOL_CATALOG_VERSION,
      policyVersion: POLICY_VERSION,
      inferenceTimeoutSecs: 240,
      maxSteps: 4,
      verify: false,
      dataHash: hashText(canonicalJson(seriesSnapshots)),
      memoryHash: hashText(canonicalJson(memoryDocs)),
      problemHash: hashText(canonicalJson(problems.map((p) => ({
        id: p.id, prompt: p.prompt, unit: p.unit, tolerance: p.tolerance,
        expectedValue: p.expectedValue, rubric: p.rubric,
      })))),
    },
    selectionCriterion: input.selectionCriterion ?? null,
    limitations: [
      "모델 식별자·temperature·seed와 토큰 사용량·금전 비용은 런타임이 노출하지 않는다. 모델 호출 수·도구 호출 수·소요 시간만 계산 예산으로 기록한다.",
      "빈티지가 없는 시리즈는 보수적 공개 시차 이후의 최신 수정치로 재구성한다. 당시 최초 공개값의 완전한 실시간 재현이 아니다.",
      "정성 문제의 자동 채점은 사전 선언 루브릭 체크리스트이며, 의미적 타당성은 별도 검토로 대조한다. 같은 모델 계열의 채점은 독립 채점자를 대체하지 않는다.",
      "문제 수가 적어 셀은 반복 측정 비교이며 독립 표본이 아니다. 정책·전이 효과는 쌍비교 차이와 비용을 함께 보고하고, 단일 회차로 최적 정책을 선언하지 않는다.",
    ],
  };
  const manifestHash = hashText(canonicalJson(manifest));
  const id = `emp:${hashText(`${input.runLabel}|${asOf}`).slice(0, 16)}`;
  const now = new Date();
  await db.insert(schema.empiricalExperiments).values({
    id, kind: input.kind, runLabel: input.runLabel, status: "prepared",
    asOf, manifestJson: JSON.stringify(manifest), manifestHash,
    expectedCells: problems.length * input.conditions.length,
    completedCells: 0, createdAt: now, updatedAt: now,
  }).onConflictDoNothing();
  const row = (await db.select().from(schema.empiricalExperiments)
    .where(eq(schema.empiricalExperiments.runLabel, input.runLabel)).limit(1))[0];
  if (!row) throw new Error("실증 실험을 동결하지 못했습니다.");
  invalidate(ctx, "empirical");
  return {
    row,
    manifest: JSON.parse(row.manifestJson) as EmpManifest,
    alreadyExisted: row.manifestHash !== manifestHash,
  };
}

function assertManifestFrozen(
  row: typeof schema.empiricalExperiments.$inferSelect, manifest: EmpManifest,
): void {
  if (hashText(canonicalJson(manifest)) !== row.manifestHash) {
    throw new Error("동결 매니페스트 해시가 일치하지 않아 실험을 중단합니다.");
  }
  if (manifest.versions.promptVersion !== AGENT_PROMPT_VERSION
    || manifest.versions.toolVersion !== TOOL_CATALOG_VERSION
    || manifest.versions.policyVersion !== POLICY_VERSION) {
    throw new Error(
      "평가 시작 이후 프롬프트·도구·정책 버전이 바뀌었습니다. 동결 회차는 재개할 수 없으며 새 라벨로 새 회차를 동결해야 합니다.",
    );
  }
}

async function refreshEmpiricalStatus(ctx: Ctx, experimentId: string) {
  const db = ctx.db<typeof schema>();
  const row = (await db.select().from(schema.empiricalExperiments)
    .where(eq(schema.empiricalExperiments.id, experimentId)).limit(1))[0];
  if (!row) throw new Error("실증 실험을 찾지 못했습니다.");
  const cells = await db.select({ id: schema.empiricalCells.id })
    .from(schema.empiricalCells)
    .where(eq(schema.empiricalCells.experimentId, experimentId));
  const complete = cells.length >= row.expectedCells;
  const now = new Date();
  await db.update(schema.empiricalExperiments).set({
    completedCells: cells.length,
    status: complete ? "complete" : cells.length ? "partial" : row.status,
    completedAt: complete ? (row.completedAt ?? now) : null,
    updatedAt: now,
  }).where(eq(schema.empiricalExperiments.id, experimentId));
  invalidate(ctx, "empirical");
  return { completedCells: cells.length, expectedCells: row.expectedCells, complete };
}

function classifyEmpiricalFailure(input: {
  problem: EmpProblem;
  correct: boolean;
  draftCorrect: boolean;
  numericAnswer: number | null;
  unitCorrect: boolean;
  toolErrors: number;
  successfulTools: number;
  memoryHitCount: number;
  condition: string;
}): { failureClass: string; detail: string } {
  const { problem } = input;
  if (input.correct) {
    const waste = problem.kind === "qualitative" && input.successfulTools >= 3;
    return {
      failureClass: waste ? "불필요한 추론·도구 사용" : "none",
      detail: waste
        ? `통과했지만 정성 문제에서 도구 ${input.successfulTools}회를 사용해 계산 예산이 과다했다.`
        : "통과",
    };
  }
  if (input.draftCorrect) {
    return {
      failureClass: "검증 과정의 정답 훼손",
      detail: "초안은 통과했지만 검증 단계가 답을 악화시켰다.",
    };
  }
  if (problem.kind === "numeric" && !input.unitCorrect
    && fin(input.numericAnswer) && fin(problem.expectedValue)
    && fin(problem.tolerance)
    && Math.abs(input.numericAnswer - problem.expectedValue) <= problem.tolerance) {
    return {
      failureClass: "문제 이해 실패",
      detail: "수치는 허용 범위 안이지만 요구 단위와 다른 단위로 답했다.",
    };
  }
  if (input.successfulTools === 0 || input.toolErrors > input.successfulTools) {
    return {
      failureClass: "분석 방법 선택 실패",
      detail: input.successfulTools === 0
        ? "도구를 사용할 수 있었지만 성공한 도구 결과가 없었다."
        : `도구 오류 ${input.toolErrors}건이 성공 ${input.successfulTools}건보다 많았다.`,
    };
  }
  if (input.condition !== "no_memory" && input.memoryHitCount === 0) {
    return {
      failureClass: "기억 검색 실패",
      detail: "동결 기억 스냅샷에서 관련 기록을 찾지 못했다.",
    };
  }
  if (problem.kind === "numeric" && input.numericAnswer === null) {
    return {
      failureClass: "데이터 부족",
      detail: "제공 데이터와 도구 결과에서 숫자 답을 확정하지 못했다.",
    };
  }
  return {
    failureClass: "계산·추론 오류",
    detail: "근거가 있었으나 최종 수치·해석이 허용 범위를 벗어났다.",
  };
}

async function runEmpiricalCell(
  ctx: Ctx,
  experiment: typeof schema.empiricalExperiments.$inferSelect,
  manifest: EmpManifest,
  problem: EmpProblem,
  condition: string,
): Promise<{ correct: boolean; score: number; alreadyRecorded: boolean }> {
  const db = ctx.db<typeof schema>();
  const existing = (await db.select().from(schema.empiricalCells)
    .where(eq(schema.empiricalCells.experimentId, experiment.id)))
    .find((c) => c.problemId === problem.id && c.condition === condition);
  if (existing) {
    return { correct: existing.correct, score: existing.score, alreadyRecorded: true };
  }
  assertManifestFrozen(experiment, manifest);

  let policy: ReasoningPolicy = "baseline";
  let memoryHitsOverride: MemoryHit[] | null = null;
  let useMemory = true;
  if (manifest.kind === "policy") {
    policy = condition as ReasoningPolicy;
  } else if (manifest.kind === "independent_eval") {
    policy = condition.startsWith("selected:")
      ? condition.slice("selected:".length) as ReasoningPolicy
      : "baseline";
  } else if (manifest.kind === "transfer") {
    useMemory = condition !== "no_memory";
    if (condition === "no_memory") {
      memoryHitsOverride = [];
    } else if (condition === "direct_memory") {
      const doc = manifest.memoryDocs.find((d) => d.id === problem.targetExperienceId);
      memoryHitsOverride = doc
        ? [{
            source: doc.source, id: doc.id, title: doc.title,
            excerpt: doc.excerpt.slice(0, 600), score: 1,
            matchedTerms: [], confidence: doc.confidence,
          }]
        : await searchMemory(ctx, problem.prompt, 5, manifest.memoryDocs);
    } else if (condition === "principle_memory") {
      memoryHitsOverride = [{
        source: "experience",
        id: `PRINCIPLE:${problem.targetExperienceId ?? problem.id}`,
        title: "일반화된 문제 해결 원리",
        excerpt: problem.principle ?? "",
        score: 1, matchedTerms: [], confidence: "generalized",
      }];
    }
  }

  const started = Date.now();
  const outcome = await runAgent(ctx, {
    question: problem.prompt,
    asOf: manifest.asOf,
    maxSteps: manifest.versions.maxSteps ?? 4,
    useTools: true,
    useMemory,
    // Verification is measured separately by pilot system E; empirical
    // cells omit it so a cell fits the action deadline, identically for
    // every condition. Declared in the manifest versions.
    verify: manifest.versions.verify ?? false,
    dataContext: problem.dataPacket,
    numericUnit: problem.kind === "numeric" ? problem.unit : null,
    allowedTools: ANALYSIS_TOOLS,
    memoryDocs: manifest.memoryDocs,
    seriesSnapshots: manifest.seriesSnapshots,
    priceSnapshot: { dates: [], closes: {} },
    policy,
    memoryHitsOverride,
    inferenceTimeoutSecs: manifest.versions.inferenceTimeoutSecs ?? 240,
  });
  const durationMs = Date.now() - started;
  const draftText = `${outcome.draft.answer}\n${outcome.draft.uncertainty}\n${outcome.draft.counterEvidence}`;
  const finalText = `${outcome.final.answer}\n${outcome.final.uncertainty}\n${outcome.final.counterEvidence}`;
  const grade = (text: string, value: number | null, unit: string | null) =>
    problem.kind === "numeric"
      ? {
          ...gradeNumericAnswer(value, unit, problem.expectedValue, problem.unit, problem.tolerance),
          score: gradeNumericAnswer(value, unit, problem.expectedValue, problem.unit, problem.tolerance).correct ? 1 : 0,
        }
      : (() => {
          const rubric = gradeRubricAnswer(text, problem.rubric);
          return {
            correct: rubric.score >= problem.passThreshold,
            unitCorrect: true, absoluteError: null, score: rubric.score,
          };
        })();
  const draftGrade = grade(draftText, outcome.draft.numericAnswer, outcome.draft.numericUnit);
  const finalGrade = grade(finalText, outcome.final.numericAnswer, outcome.final.numericUnit);
  const failure = classifyEmpiricalFailure({
    problem,
    correct: finalGrade.correct,
    draftCorrect: draftGrade.correct,
    numericAnswer: outcome.final.numericAnswer,
    unitCorrect: finalGrade.unitCorrect,
    toolErrors: outcome.trace.filter((t) => t.error).length,
    successfulTools: outcome.trace.filter((t) => t.tool && !t.error).length,
    memoryHitCount: outcome.memoryHits.length,
    condition,
  });
  const agentRunId = `empirical:${experiment.id}:${problem.id}:${condition}`;
  await storeAgentRun(ctx, {
    mode: "benchmark",
    question: problem.prompt,
    asOf: manifest.asOf,
    outcome,
    durationMs,
    deterministicId: agentRunId,
    dataFingerprint: experiment.manifestHash,
  });
  await db.insert(schema.empiricalCells).values({
    experimentId: experiment.id,
    problemId: problem.id,
    condition,
    answer: finalText,
    draftAnswer: draftText,
    numericAnswer: outcome.final.numericAnswer,
    answerUnit: outcome.final.numericUnit,
    expectedValue: problem.expectedValue,
    correct: finalGrade.correct,
    score: finalGrade.score,
    failureClass: failure.failureClass,
    failureDetail: failure.detail,
    evidenceJson: JSON.stringify({
      trace: outcome.trace,
      hypotheses: outcome.final.hypotheses,
      verification: outcome.verification,
      violations: outcome.violations,
      policy,
      draftCorrect: draftGrade.correct,
      draftScore: draftGrade.score,
      agentRunId,
    }),
    memoryHitsJson: JSON.stringify(outcome.memoryHits),
    modelCalls: outcome.modelCalls,
    toolCalls: outcome.toolCalls,
    durationMs,
    promptHash: outcome.promptHash,
    createdAt: new Date(),
  }).onConflictDoNothing();
  await refreshEmpiricalStatus(ctx, experiment.id);
  return { correct: finalGrade.correct, score: finalGrade.score, alreadyRecorded: false };
}

interface StageResult {
  stage: string;
  status: string;
  completedCells: number;
  expectedCells: number;
  ranCells: number;
  failures: { problemId: string; condition: string; error: string }[];
  note: string;
}

async function runChunkedCells(
  ctx: Ctx,
  stage: string,
  experiment: typeof schema.empiricalExperiments.$inferSelect,
  manifest: EmpManifest,
  maxCells: number,
  timeBudgetMs: number,
): Promise<StageResult> {
  const db = ctx.db<typeof schema>();
  const done = new Set(
    (await db.select().from(schema.empiricalCells)
      .where(eq(schema.empiricalCells.experimentId, experiment.id)))
      .map((c) => `${c.problemId}|${c.condition}`),
  );
  // Diagonal order: a repeatedly timing-out cell must not starve later
  // problems behind the chunk slice.
  const tasks = manifest.problems.flatMap((problem, problemIndex) =>
    manifest.conditions
      .map((condition, conditionIndex) => ({ problem, condition, problemIndex, conditionIndex }))
      .filter((task) => !done.has(`${task.problem.id}|${task.condition}`)))
    .sort((a, b) =>
      (a.problemIndex + a.conditionIndex) - (b.problemIndex + b.conditionIndex)
      || a.problemIndex - b.problemIndex);
  // Cells in one chunk run in parallel: sequential execution starved
  // later cells behind the action deadline, while the frozen manifest
  // makes parallel cells independent of each other.
  void timeBudgetMs;
  const batch = tasks.slice(0, maxCells);
  const settled = await Promise.allSettled(batch.map((task) =>
    runEmpiricalCell(ctx, experiment, manifest, task.problem, task.condition)));
  const failures: StageResult["failures"] = [];
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      const task = batch[index] as (typeof batch)[number];
      failures.push({
        problemId: task.problem.id,
        condition: task.condition,
        error: result.reason instanceof Error ? result.reason.message : "실행 실패",
      });
    }
  });
  const ran = batch.length;
  const status = await refreshEmpiricalStatus(ctx, experiment.id);
  return {
    stage,
    status: status.complete ? "complete" : "partial",
    completedCells: status.completedCells,
    expectedCells: status.expectedCells,
    ranCells: ran,
    failures,
    note: status.complete
      ? "회차가 완료됐다. 쌍비교와 비용을 함께 해석한다."
      : `${status.completedCells}/${status.expectedCells}셀 기록. 누락 셀은 다음 실행에서 재개하며, 완료 전에는 성능을 주장하지 않는다.`,
  };
}

// ---------------------------------------------------------------------------
// Pilot audit: completeness, permission boundary, per-problem comparison,
// evidence-based failure reclassification
// ---------------------------------------------------------------------------

interface PilotManifestSubset {
  asOf: string;
  problemIds: string[];
  problems: {
    id: string; prompt: string; kind: string; unit: string | null;
    tolerance: number | null; expectedValue: number | null;
    rubric: RubricCriterion[]; passThreshold: number;
  }[];
  systems: { system: string; allowedTools: string[]; memory: boolean; dataPacket: boolean }[];
  memoryDocs: MemoryDoc[];
  versions: { promptVersion: string; toolVersion: string };
  limitations: string[];
}

interface PilotCellView {
  problemId: string;
  system: string;
  correct: boolean;
  draftCorrect: boolean | null;
  numericAnswer: number | null;
  answerUnit: string | null;
  expectedValue: number | null;
  answerExcerpt: string;
  draftExcerpt: string | null;
  toolsUsed: string[];
  toolErrors: number;
  memoryHits: { id: string; title: string; score: number }[];
  memoryCited: boolean;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  autoFailureClass: string;
  autoFailureDetail: string;
  reclassified: string;
  secondaryFlags: string[];
  reclassificationEvidence: string;
  classifierAgree: boolean;
  graderNote: string | null;
  violations: string[];
  timeoutEscalated: boolean;
}

const AUTO_TO_TAXONOMY: Record<string, string> = {
  none: "none",
  "지식 부족": "전문지식 부족",
  "데이터 부족": "데이터 부족",
  "기억 검색 실패": "기억 검색 실패",
  "추론 오류": "계산·추론 오류",
  "도구 선택 오류": "분석 방법 선택 실패",
  "검증 오류": "검증 과정의 정답 훼손",
};

async function loadPilot(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const experiment = (await db.select().from(schema.benchmarkExperiments)
    .where(eq(schema.benchmarkExperiments.runLabel, PILOT_RUN_LABEL)).limit(1))[0]
    ?? (await db.select().from(schema.benchmarkExperiments)
      .orderBy(desc(schema.benchmarkExperiments.createdAt)).limit(1))[0];
  if (!experiment) return null;
  const manifest = JSON.parse(experiment.manifestJson) as PilotManifestSubset;
  const cells = await db.select().from(schema.benchmarkRuns)
    .where(eq(schema.benchmarkRuns.experimentId, experiment.id));
  return { experiment, manifest, cells };
}

async function analyzePilot(ctx: Ctx) {
  const loaded = await loadPilot(ctx);
  if (!loaded) return null;
  const { experiment, manifest, cells } = loaded;
  const byKey = new Map(cells.map((c) => [`${c.problemId}|${c.system}`, c]));
  const missing: { problemId: string; system: string }[] = [];
  for (const problemId of manifest.problemIds) {
    for (const system of BENCH_SYSTEMS) {
      if (!byKey.has(`${problemId}|${system}`)) missing.push({ problemId, system });
    }
  }
  const duplicateKeys = cells.length - byKey.size;
  const frozenMemoryIds = new Set(manifest.memoryDocs.map((d) => d.id));
  const integrityIssues: string[] = [];
  if (hashText(canonicalJson(JSON.parse(experiment.manifestJson))) !== experiment.manifestHash) {
    integrityIssues.push("매니페스트 해시 불일치");
  }
  if (duplicateKeys > 0) integrityIssues.push(`중복 셀 ${duplicateKeys}건`);
  const views: PilotCellView[] = [];
  for (const cell of cells) {
    const spec = manifest.problems.find((p) => p.id === cell.problemId);
    const systemSpec = manifest.systems.find((s) => s.system === cell.system);
    const evidence = parseJson<{
      trace?: { tool: string | null; args: Record<string, unknown> | null; error: string | null }[];
      violations?: string[];
    }>(cell.evidenceJson, {});
    const conditions = parseJson<{
      violations?: string[]; dataPacketHash?: string | null;
      timeoutEscalated?: boolean;
    }>(cell.conditionsJson, {});
    const trace = evidence.trace ?? [];
    const toolsUsed = trace.filter((t) => t.tool && !t.error).map((t) => t.tool as string);
    const toolErrors = trace.filter((t) => t.error).length;
    const memoryHits = parseJson<MemoryHit[]>(cell.memoryHitsJson, []);
    const violations = [...(evidence.violations ?? []), ...(conditions.violations ?? [])];
    // Permission-boundary checks against the frozen manifest.
    if (cell.system === "C" && (memoryHits.length > 0 || toolsUsed.includes("memory_search"))) {
      integrityIssues.push(`${cell.problemId} C: 기억 접근 흔적`);
    }
    if (cell.system === "A" && conditions.dataPacketHash) {
      integrityIssues.push(`${cell.problemId} A: 데이터 패킷 해시 존재`);
    }
    for (const hit of memoryHits) {
      if (!frozenMemoryIds.has(hit.id)) {
        integrityIssues.push(`${cell.problemId} ${cell.system}: 동결 기억 밖 기록 ${hit.id}`);
      }
    }
    const allowed = new Set(systemSpec?.allowedTools ?? []);
    for (const step of trace) {
      if (step.tool && !allowed.has(step.tool)) {
        integrityIssues.push(`${cell.problemId} ${cell.system}: 허용 목록 밖 도구 ${step.tool}`);
      }
      const argAsOf = step.args?.asOf;
      if (typeof argAsOf === "string" && argAsOf > manifest.asOf) {
        integrityIssues.push(`${cell.problemId} ${cell.system}: 기준일 이후 도구 인자 ${argAsOf}`);
      }
    }
    const memoryCited = memoryHits.some((hit) =>
      cell.answer.includes(hit.id)
      || hit.title.split(/\s+/).filter((w) => w.length >= 4)
        .some((w) => cell.answer.includes(w)));
    const correct = Boolean(cell.numericCorrect);
    const secondaryFlags: string[] = [];
    let reclassified = "none";
    let evidenceText = "통과";
    const bCell = byKey.get(`${cell.problemId}|B`);
    if (correct) {
      if (toolsUsed.length >= 3 && bCell?.numericCorrect && (bCell.toolCalls ?? 0) === 0) {
        secondaryFlags.push("불필요한 추론·도구 사용");
        evidenceText = `통과. 다만 B가 도구 없이 통과한 문제에서 도구 ${toolsUsed.length}회·모델 ${cell.modelCalls ?? 0}회를 사용해 계산 예산이 과다했다.`;
      } else if (spec?.kind === "qualitative" && toolsUsed.length >= 3) {
        secondaryFlags.push("불필요한 추론·도구 사용");
        evidenceText = `통과. 정성 문제에서 도구 ${toolsUsed.length}회를 사용했다.`;
      }
      if (memoryHits.length > 0 && !memoryCited) {
        secondaryFlags.push("기억 검색 실패");
        evidenceText += " 검색된 기억이 답변에 인용되지 않아 선별·활용 증거가 없다.";
      }
    } else if (cell.draftCorrect) {
      reclassified = "검증 과정의 정답 훼손";
      evidenceText = "초안은 통과했지만 최종 답이 실패했다.";
    } else if (cell.system === "A" && spec?.kind === "numeric" && cell.numericAnswer === null) {
      reclassified = "데이터 부족";
      evidenceText = "A에는 데이터 패킷이 없는 설계라 숫자 답 기권은 지식 부족이 아니라 입력 부재의 결과다. 기권 자체는 적절한 불확실성 판단이다.";
    } else if (spec?.kind === "numeric" && fin(cell.numericAnswer)
      && fin(spec.expectedValue) && fin(spec.tolerance)
      && Math.abs(cell.numericAnswer - spec.expectedValue) <= spec.tolerance) {
      reclassified = "문제 이해 실패";
      evidenceText = "수치는 허용 범위 안이지만 단위가 요구와 달랐다.";
    } else if ((cell.system === "C" || cell.system === "D" || cell.system === "E")
      && (toolsUsed.length === 0 || toolErrors > toolsUsed.length)) {
      reclassified = "분석 방법 선택 실패";
      evidenceText = `성공 도구 ${toolsUsed.length}회, 도구 오류 ${toolErrors}건.`;
    } else if ((cell.system === "D" || cell.system === "E") && memoryHits.length === 0) {
      reclassified = "기억 검색 실패";
      evidenceText = "동결 기억에서 관련 기록을 찾지 못했다.";
    } else if (spec?.kind === "numeric" && cell.numericAnswer === null) {
      reclassified = "데이터 부족";
      evidenceText = "제공 데이터와 도구 결과에서 숫자 답을 확정하지 못했다.";
    } else if (spec?.kind === "qualitative") {
      const graded = gradeRubricAnswer(cell.answer, spec.rubric);
      const missingCriteria = graded.criteria
        .filter((c) => c.earned < c.weight).map((c) => c.label);
      reclassified = missingCriteria.some((l) => l.includes("가설") || l.includes("메커니즘"))
        ? "전문지식 부족" : "계산·추론 오류";
      evidenceText = `루브릭 미충족: ${missingCriteria.join(", ") || "없음"}.`;
    } else {
      reclassified = "계산·추론 오류";
      evidenceText = "근거 수치가 있었으나 최종 수치가 허용 범위를 벗어났다.";
    }
    const autoClass = cell.failureClass ?? "미분류";
    views.push({
      problemId: cell.problemId,
      system: cell.system,
      correct,
      draftCorrect: cell.draftCorrect,
      numericAnswer: cell.numericAnswer,
      answerUnit: cell.answerUnit,
      expectedValue: cell.expectedValue,
      answerExcerpt: cell.answer.slice(0, 700),
      draftExcerpt: cell.draftAnswer ? cell.draftAnswer.slice(0, 400) : null,
      toolsUsed,
      toolErrors,
      memoryHits: memoryHits.map((h) => ({ id: h.id, title: h.title, score: h.score })),
      memoryCited,
      modelCalls: cell.modelCalls ?? 0,
      toolCalls: cell.toolCalls ?? 0,
      durationMs: cell.durationMs ?? 0,
      autoFailureClass: autoClass,
      autoFailureDetail: cell.failureDetail ?? "",
      reclassified,
      secondaryFlags,
      reclassificationEvidence: evidenceText,
      classifierAgree: (AUTO_TO_TAXONOMY[autoClass] ?? autoClass) === reclassified,
      graderNote: cell.graderNote,
      violations,
      timeoutEscalated: Boolean(conditions.timeoutEscalated),
    });
  }
  views.sort((a, b) =>
    a.problemId.localeCompare(b.problemId) || a.system.localeCompare(b.system));
  const disagreements = views.filter((v) => !v.classifierAgree);
  const systemSummary = BENCH_SYSTEMS.map((system) => {
    const mine = views.filter((v) => v.system === system);
    return {
      system,
      recorded: mine.length,
      passed: mine.filter((v) => v.correct).length,
      modelCalls: mine.reduce((s, v) => s + v.modelCalls, 0),
      toolCalls: mine.reduce((s, v) => s + v.toolCalls, 0),
      durationMs: mine.reduce((s, v) => s + v.durationMs, 0),
    };
  });
  const reclassifiedSummary: Record<string, number> = {};
  for (const view of views) {
    if (view.reclassified !== "none") {
      reclassifiedSummary[view.reclassified] =
        (reclassifiedSummary[view.reclassified] ?? 0) + 1;
    }
    for (const flag of view.secondaryFlags) {
      reclassifiedSummary[flag] = (reclassifiedSummary[flag] ?? 0) + 1;
    }
  }
  return {
    runLabel: experiment.runLabel,
    status: experiment.status,
    asOf: experiment.asOf,
    expectedCells: experiment.expectedCells,
    completedCells: cells.length,
    missing,
    integrityIssues,
    violations: views.flatMap((v) =>
      v.violations.map((violation) => `${v.problemId} ${v.system}: ${violation}`)),
    problems: manifest.problems.map((p) => ({
      id: p.id, prompt: p.prompt, kind: p.kind, unit: p.unit,
      expectedValue: p.expectedValue,
      cells: views.filter((v) => v.problemId === p.id),
    })),
    systemSummary,
    reclassifiedSummary,
    classifierAgreement: views.length
      ? views.filter((v) => v.classifierAgree).length / views.length : null,
    disagreements: disagreements.map((v) => ({
      problemId: v.problemId, system: v.system,
      auto: v.autoFailureClass, reclassified: v.reclassified,
      evidence: v.reclassificationEvidence,
    })),
    limitations: manifest.limitations,
    note: missing.length
      ? `누락 셀 ${missing.length}개는 실행 기록이 없어 모델 실패로 채점하지 않는다. 시간 초과 등 인프라 원인이 가능하며, 완료 전에는 구성 요소 기여도를 산출하지 않는다.`
      : "30셀 완료. 여섯 문제의 반복 측정 비교이며 독립 표본이 아니다.",
  };
}

const semanticSchema = z.object({
  semanticScore: z.number().min(0).max(100),
  verdict: z.enum(["타당", "부분 타당", "부당"]),
  strengths: z.array(z.string()),
  flaws: z.array(z.string()),
  keywordGaming: z.boolean(),
  note: z.string(),
});

async function runSemanticReviews(
  ctx: Ctx, maxCells: number, timeBudgetMs: number,
): Promise<StageResult> {
  const db = ctx.db<typeof schema>();
  const loaded = await loadPilot(ctx);
  if (!loaded) {
    return {
      stage: "semantic", status: "blocked", completedCells: 0, expectedCells: 0,
      ranCells: 0, failures: [], note: "파일럿 실험이 아직 동결되지 않았다.",
    };
  }
  const { manifest, cells } = loaded;
  const qualitative = cells.filter((cell) =>
    manifest.problems.find((p) => p.id === cell.problemId)?.kind === "qualitative");
  const reviewed = new Set(
    (await db.select().from(schema.empiricalReviews)
      .where(eq(schema.empiricalReviews.reviewKind, "semantic")))
      .map((r) => r.cellRef),
  );
  const pending = qualitative.filter(
    (cell) => !reviewed.has(`pilot:${cell.problemId}:${cell.system}`),
  );
  void timeBudgetMs;
  // Reviews are independent single inference calls; run the chunk in
  // parallel like the other stages instead of serially starving later
  // reviews behind the action deadline.
  const batch = pending.slice(0, maxCells);
  const settled = await Promise.allSettled(batch.map(async (cell) => {
    const spec = manifest.problems.find((p) => p.id === cell.problemId);
    {
      const review = await ctx.inference.complete([
        "너는 독립 채점자다. 아래 정성 답변의 의미적 타당성을 평가하라. 키워드 포함 여부가 아니라 논리의 정확성, 경쟁 가설의 실질적 구별, 반례의 적절성, 불확실성 처리, 근거 없는 단정을 본다.",
        "키워드만 나열하고 실질 논증이 없으면 keywordGaming=true로 표시하라. 점수는 0~100이다.",
        "",
        `문제: ${spec?.prompt ?? cell.problemId}`,
        `루브릭 기준: ${(spec?.rubric ?? []).map((r) => `${r.label}(${r.weight}점)`).join(", ")}`,
        `[답변]\n${cell.answer.slice(0, 6000)}`,
      ].join("\n"), { schema: semanticSchema, timeout_secs: 240 });
      const autoScore = spec
        ? gradeRubricAnswer(cell.answer, spec.rubric).score * 100 : null;
      await db.insert(schema.empiricalReviews).values({
        cellRef: `pilot:${cell.problemId}:${cell.system}`,
        reviewKind: "semantic",
        verdict: review.verdict,
        score: review.semanticScore,
        detailJson: JSON.stringify({ ...review, autoRubricScore: autoScore }),
        createdAt: new Date(),
      }).onConflictDoNothing();
    }
  }));
  const failures: StageResult["failures"] = [];
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      const cell = batch[index] as (typeof batch)[number];
      failures.push({
        problemId: cell.problemId, condition: cell.system,
        error: result.reason instanceof Error ? result.reason.message : "검토 실패",
      });
    }
  });
  const ran = batch.length;
  const doneCount = qualitative.length - pending.length + (ran - failures.length);
  invalidate(ctx, "empirical");
  return {
    stage: "semantic",
    status: doneCount >= qualitative.length ? "complete" : "partial",
    completedCells: doneCount,
    expectedCells: qualitative.length,
    ranCells: ran,
    failures,
    note: "의미 검토는 자동 키워드 루브릭 옆에 누적되며 자동 판정을 바꾸지 않는다. 같은 모델 계열 채점의 한계를 함께 표시한다.",
  };
}

// ---------------------------------------------------------------------------
// Stage orchestration
// ---------------------------------------------------------------------------

async function runPilotChunk(
  ctx: Ctx, maxCells: number, timeBudgetMs: number,
): Promise<StageResult> {
  const loaded = await loadPilot(ctx);
  if (!loaded) {
    return {
      stage: "pilot", status: "blocked", completedCells: 0, expectedCells: 30,
      ranCells: 0, failures: [], note: "파일럿 실험이 아직 동결되지 않았다.",
    };
  }
  const { experiment, manifest, cells } = loaded;
  const done = new Set(cells.map((c) => `${c.problemId}|${c.system}`));
  // Diagonal order spreads the expensive tool+memory+verification cells
  // across chunks instead of stacking them in one parallel batch.
  const missing = manifest.problemIds.flatMap((problemId, problemIndex) =>
    BENCH_SYSTEMS
      .map((system, systemIndex) => ({ problemId, system, problemIndex, systemIndex }))
      .filter((task) => !done.has(`${task.problemId}|${task.system}`)))
    .sort((a, b) =>
      (a.problemIndex + a.systemIndex) - (b.problemIndex + b.systemIndex)
      || a.problemIndex - b.problemIndex)
    .map(({ problemId, system }) => ({ problemId, system }));
  void timeBudgetMs;
  const batch = missing.slice(0, maxCells);
  // A cell that has already timed out under the frozen 120s per-call
  // budget is retried with a 480s infrastructure budget (an infrastructure
  // budget only; no added data, tools or memory). Prompt, packet, tools,
  // memory and step budget are unchanged; the escalation is recorded
  // in the cell conditions and disclosed in the report. Attempts are
  // tracked in settings so escalation is evidence-based, not ad hoc.
  const db = ctx.db<typeof schema>();
  const attemptsRow = (await db.select().from(schema.settings)
    .where(eq(schema.settings.key, "empirical_pilot_cell_attempts")).limit(1))[0];
  const attempts = parseJson<Record<string, { attempts: number; timeouts: number }>>(
    attemptsRow?.value, {},
  );
  const settled = await Promise.allSettled(batch.map((task) => {
    const prior = attempts[`${task.problemId}|${task.system}`];
    return runBenchmarkCellInternal(
      ctx, experiment.id, task.problemId, task.system,
      prior && prior.timeouts >= 1 ? { inferenceTimeoutSecs: 480 } : undefined,
    );
  }));
  const failures: StageResult["failures"] = [];
  settled.forEach((result, index) => {
    const task = batch[index] as (typeof batch)[number];
    const key = `${task.problemId}|${task.system}`;
    const record = attempts[key] ?? { attempts: 0, timeouts: 0 };
    record.attempts += 1;
    if (result.status === "rejected") {
      const error = result.reason instanceof Error
        ? result.reason.message : "실행 실패";
      if (/timed out/i.test(error)) record.timeouts += 1;
      failures.push({ problemId: task.problemId, condition: task.system, error });
    }
    attempts[key] = record;
  });
  const attemptsJson = JSON.stringify(attempts);
  await db.insert(schema.settings)
    .values({ key: "empirical_pilot_cell_attempts", value: attemptsJson })
    .onConflictDoUpdate({
      target: schema.settings.key, set: { value: attemptsJson },
    });
  const ran = batch.length;
  const after = await loadPilot(ctx);
  const completed = after?.cells.length ?? cells.length;
  return {
    stage: "pilot",
    status: completed >= experiment.expectedCells ? "complete" : "partial",
    completedCells: completed,
    expectedCells: experiment.expectedCells,
    ranCells: ran,
    failures,
    note: completed >= experiment.expectedCells
      ? "파일럿 30셀 완료. 동일 회차 쌍비교로 기여도를 해석한다."
      : `누락 셀만 셀 단위로 재개했다. ${completed}/${experiment.expectedCells}셀 기록, 나머지는 다음 실행에서 재개한다. 동결 매니페스트와 프롬프트는 변경하지 않았다.`,
  };
}

function conditionSummary(
  cells: (typeof schema.empiricalCells.$inferSelect)[],
  conditions: string[],
  problems: EmpProblem[],
) {
  return conditions.map((condition) => {
    const mine = cells.filter((c) => c.condition === condition);
    return {
      condition,
      label: POLICY_LABELS[condition as ReasoningPolicy]
        ?? (condition.startsWith("selected:")
          ? `선택 정책: ${POLICY_LABELS[condition.slice(9) as ReasoningPolicy] ?? condition}`
          : condition),
      recorded: mine.length,
      expected: problems.length,
      passed: mine.filter((c) => c.correct).length,
      meanScore: mine.length
        ? mine.reduce((s, c) => s + c.score, 0) / mine.length : null,
      modelCalls: mine.reduce((s, c) => s + c.modelCalls, 0),
      toolCalls: mine.reduce((s, c) => s + c.toolCalls, 0),
      durationMs: mine.reduce((s, c) => s + (c.durationMs ?? 0), 0),
      complete: mine.length >= problems.length,
    };
  });
}

async function experimentView(
  ctx: Ctx, runLabel: string,
) {
  const db = ctx.db<typeof schema>();
  const row = (await db.select().from(schema.empiricalExperiments)
    .where(eq(schema.empiricalExperiments.runLabel, runLabel)).limit(1))[0];
  if (!row) return null;
  const manifest = JSON.parse(row.manifestJson) as EmpManifest;
  const cells = await db.select().from(schema.empiricalCells)
    .where(eq(schema.empiricalCells.experimentId, row.id))
    .orderBy(asc(schema.empiricalCells.problemId), asc(schema.empiricalCells.condition));
  return {
    id: row.id, kind: row.kind, runLabel: row.runLabel, status: row.status,
    asOf: row.asOf, manifestHash: row.manifestHash,
    expectedCells: row.expectedCells, completedCells: cells.length,
    conditions: conditionSummary(cells, manifest.conditions, manifest.problems),
    problems: manifest.problems.map((p) => ({
      id: p.id, category: p.category, prompt: p.prompt, kind: p.kind,
      unit: p.unit, expectedValue: p.expectedValue,
      targetExperienceId: p.targetExperienceId ?? null,
      retrieval: p.retrieval ?? null,
    })),
    cells: cells.map((c) => ({
      problemId: c.problemId, condition: c.condition, correct: c.correct,
      score: c.score, numericAnswer: c.numericAnswer, answerUnit: c.answerUnit,
      expectedValue: c.expectedValue,
      answerExcerpt: c.answer.slice(0, 600),
      failureClass: c.failureClass, failureDetail: c.failureDetail,
      modelCalls: c.modelCalls, toolCalls: c.toolCalls,
      durationMs: c.durationMs ?? 0,
      memoryHitIds: parseJson<MemoryHit[]>(c.memoryHitsJson, []).map((h) => h.id),
    })),
    selectionCriterion: manifest.selectionCriterion,
    limitations: manifest.limitations,
    versions: manifest.versions,
  };
}

async function selectedPolicy(ctx: Ctx): Promise<{
  policy: ReasoningPolicy; devMeanScore: number | null;
  baselineMeanScore: number | null; complete: boolean;
} | null> {
  const view = await experimentView(ctx, POLICY_RUN_LABEL);
  if (!view) return null;
  const complete = view.completedCells >= view.expectedCells;
  const baseline = view.conditions.find((c) => c.condition === "baseline");
  const candidates = view.conditions
    .filter((c) => c.condition !== "baseline" && c.meanScore !== null)
    .sort((a, b) =>
      (b.meanScore ?? 0) - (a.meanScore ?? 0) || a.modelCalls - b.modelCalls);
  const best = candidates[0];
  if (!best) return null;
  return {
    policy: best.condition as ReasoningPolicy,
    devMeanScore: best.meanScore,
    baselineMeanScore: baseline?.meanScore ?? null,
    complete,
  };
}

export async function runEmpiricalStageInternal(
  ctx: Ctx,
  stage: "pilot" | "semantic" | "policy" | "transfer" | "eval" | "report",
  maxCells = 3,
  timeBudgetMs = 100_000,
): Promise<StageResult> {
  if (stage === "pilot") return runPilotChunk(ctx, maxCells, timeBudgetMs);
  if (stage === "semantic") return runSemanticReviews(ctx, maxCells, timeBudgetMs);
  if (stage === "policy") {
    const created = await createEmpiricalExperiment(ctx, {
      kind: "policy", runLabel: POLICY_RUN_LABEL,
      conditions: [...POLICIES],
      buildProblems: policyProblems,
      selectionCriterion: SELECTION_CRITERION,
    });
    return runChunkedCells(ctx, stage, created.row, created.manifest, maxCells, timeBudgetMs);
  }
  if (stage === "transfer") {
    const created = await createEmpiricalExperiment(ctx, {
      kind: "transfer", runLabel: TRANSFER_RUN_LABEL,
      conditions: ["no_memory", "direct_memory", "principle_memory"],
      buildProblems: async (snapshots, asOf) => {
        const memoryDocs = await loadMemoryDocs(ctx, new Date());
        const problems: EmpProblem[] = [];
        for (const base of TRANSFER_PROBLEMS) {
          const hits = await searchMemory(ctx, base.prompt, 5, memoryDocs);
          const targetIndex = hits.findIndex((h) => h.id === base.targetExperienceId);
          problems.push({
            ...base,
            dataPacket: backgroundPacket(snapshots, asOf, ["fred:NFCI", "fred:BAA10YM"]),
            retrieval: {
              hitIds: hits.map((h) => h.id),
              targetRank: targetIndex >= 0 ? targetIndex + 1 : null,
            },
          });
        }
        return problems;
      },
    });
    return runChunkedCells(ctx, stage, created.row, created.manifest, maxCells, timeBudgetMs);
  }
  if (stage === "eval") {
    const selection = await selectedPolicy(ctx);
    if (!selection || !selection.complete) {
      return {
        stage, status: "blocked", completedCells: 0, expectedCells: 12,
        ranCells: 0, failures: [],
        note: "독립 평가는 추론 정책 비교 회차가 완료되고 사전 선언 규칙으로 정책이 선택된 뒤에만 동결한다. 개발에 쓰지 않은 문제를 먼저 소모하지 않는다.",
      };
    }
    const created = await createEmpiricalExperiment(ctx, {
      kind: "independent_eval", runLabel: EVAL_RUN_LABEL,
      conditions: ["baseline", `selected:${selection.policy}`],
      buildProblems: evalProblems,
      selectionCriterion: SELECTION_CRITERION,
    });
    return runChunkedCells(ctx, stage, created.row, created.manifest, maxCells, timeBudgetMs);
  }
  const report = await generateEmpiricalReport(ctx);
  return {
    stage, status: "complete", completedCells: 1, expectedCells: 1,
    ranCells: 1, failures: [],
    note: `최종 보고 스냅샷 ${report.id}을 생성했다. 미완료 실험은 미측정으로 표시하고 실패한 개선도 보존한다.`,
  };
}

// ---------------------------------------------------------------------------
// Final report: deterministic synthesis of recorded evidence only
// ---------------------------------------------------------------------------

interface CompletionStageSummary {
  stage: string;
  status: string;
  completedCells: number;
  expectedCells: number;
  rounds: number;
  durationMs: number;
  failures: { problemId: string; condition: string; error: string }[];
}

interface CompletionResult {
  started: boolean;
  allComplete: boolean;
  reportId: string | null;
  stages: CompletionStageSummary[];
  note: string;
}

async function generateEmpiricalReport(
  ctx: Ctx,
  completion?: { stages: CompletionStageSummary[]; durationMs: number } | null,
) {
  const db = ctx.db<typeof schema>();
  const pilot = await analyzePilot(ctx);
  const policy = await experimentView(ctx, POLICY_RUN_LABEL);
  const transfer = await experimentView(ctx, TRANSFER_RUN_LABEL);
  const evaluation = await experimentView(ctx, EVAL_RUN_LABEL);
  const selection = await selectedPolicy(ctx);
  const reviews = await db.select().from(schema.empiricalReviews)
    .where(eq(schema.empiricalReviews.reviewKind, "semantic"))
    .orderBy(asc(schema.empiricalReviews.cellRef));
  const candidates = await db.select().from(schema.researchImprovementCandidates)
    .orderBy(desc(schema.researchImprovementCandidates.createdAt)).limit(20);

  const improved: string[] = [];
  const degraded: string[] = [];
  const bottlenecks: string[] = [];
  if (pilot) {
    const bySystem = Object.fromEntries(
      pilot.systemSummary.map((s) => [s.system, s]),
    );
    if (pilot.missing.length === 0) {
      // Complete round: paired ablation B-A, C-B, D-C, E-D on the same
      // six problems, with compute cost beside each component.
      const pairs: [string, string, string][] = [
        ["A", "B", "동결 데이터 패킷"], ["B", "C", "분석 도구"],
        ["C", "D", "격리된 기억 검색"], ["D", "E", "검증 단계"],
      ];
      for (const [from, to, label] of pairs) {
        const a = bySystem[from];
        const b = bySystem[to];
        if (!a || !b) continue;
        const delta = b.passed - a.passed;
        const line = `${label}(${to}−${from}): 같은 6문항 쌍비교에서 통과 ${a.passed}→${b.passed}건(${delta >= 0 ? "+" : ""}${delta}), 모델 호출 ${a.modelCalls}→${b.modelCalls}회. 여섯 문제의 반복 측정이라 독립 표본 효과가 아니다.`;
        if (delta > 0) improved.push(line);
        else if (delta < 0) degraded.push(line);
        else bottlenecks.push(`${line} 통과 수 변화가 없어 이 표본에서는 기여를 확정할 수 없다.`);
      }
      const eCells = pilot.problems.flatMap((p) => p.cells)
        .filter((c) => c.system === "E");
      const harmed = eCells.filter((c) => c.draftCorrect && !c.correct);
      const rescued = eCells.filter((c) => !c.draftCorrect && c.correct);
      if (harmed.length || rescued.length) {
        bottlenecks.push(
          `검증 단계(E) 초안→최종: 정답 훼손 ${harmed.length}건, 오답 교정 ${rescued.length}건. 검증의 순효과는 이 차이로만 판단한다.`,
        );
      }
    } else {
      if ((bySystem.B?.passed ?? 0) > (bySystem.A?.passed ?? 0)) {
        improved.push(
          `동결 데이터 패킷(B)은 기록 셀 기준 A ${bySystem.A?.passed}/${bySystem.A?.recorded}에서 B ${bySystem.B?.passed}/${bySystem.B?.recorded}로 통과가 늘었다. 숫자 문제의 병목은 지식보다 입력 부재였다.`,
        );
      }
      if ((bySystem.C?.passed ?? 0) >= (bySystem.B?.passed ?? 0)
        && (bySystem.C?.recorded ?? 0) > 0) {
        improved.push(
          `분석 도구(C)는 기록 셀 ${bySystem.C?.passed}/${bySystem.C?.recorded} 통과로, 패킷만으로 계산이 어려운 문제(상관행렬 고유값 등)를 결정적 계산으로 해결했다.`,
        );
      }
    }
    if (pilot.missing.length) {
      bottlenecks.push(
        `파일럿 누락 셀 ${pilot.missing.length}개(${pilot.missing.map((m) => `${m.problemId}-${m.system}`).join(", ")})는 실행 기록이 없다. 큰 데이터 패킷과 긴 도구 루프에서 추론 시간 초과가 관측되는 실행 환경 병목이며, 모델 실패와 분리해 기록한다.`,
      );
    }
    if (pilot.classifierAgreement !== null && pilot.classifierAgreement < 1) {
      bottlenecks.push(
        `자동 실패 분류와 증거 기반 재분류의 일치율은 ${(pilot.classifierAgreement * 100).toFixed(0)}%다. 불일치 ${pilot.disagreements.length}건은 자동 분류를 그대로 믿으면 안 된다는 증거로 보존한다.`,
      );
    }
    const escalated = pilot.problems.flatMap((p) => p.cells)
      .filter((c) => c.timeoutEscalated);
    if (escalated.length) {
      bottlenecks.push(
        `파일럿 셀 ${escalated.length}건(${escalated.map((c) => `${c.problemId}-${c.system}`).join(", ")})은 동결된 120초 추론 예산을 반복 초과해 480초 인프라 예산으로 재시도해 채웠다. 프롬프트·데이터·도구·기억·단계 예산은 동결 조건 그대로이며, 시간 예산 확대는 셀 기록에 명시했다. 계산 시간 차이는 소요 시간으로 함께 해석한다.`,
      );
    }
    const waste = pilot.reclassifiedSummary["불필요한 추론·도구 사용"] ?? 0;
    if (waste > 0) {
      degraded.push(
        `통과 셀 중 ${waste}건에서 B가 도구 없이 푼 문제에 도구를 사용하거나 정성 문제에 과다한 도구 호출이 있었다. 정확도가 아니라 계산 예산이 악화되는 유형이다.`,
      );
    }
  }
  let policyEffect = "추론 정책 비교가 완료되지 않아 어떤 정책이 효과적인지 선언하지 않는다.";
  if (policy && policy.completedCells >= policy.expectedCells && selection) {
    const ranked = [...policy.conditions]
      .sort((a, b) => (b.meanScore ?? 0) - (a.meanScore ?? 0));
    policyEffect = `개발 문제 평균 점수 순위: ${ranked.map((c) => `${c.label} ${c.meanScore !== null ? (c.meanScore * 100).toFixed(0) : "—"}점(모델 ${c.modelCalls}회)`).join(" > ")}. 단일 회차·소수 문제이므로 최적 정책 선언이 아니라 조건부 경향으로만 해석한다.`;
    if (selection.devMeanScore !== null && selection.baselineMeanScore !== null
      && selection.devMeanScore > selection.baselineMeanScore) {
      improved.push(
        `선택 정책(${POLICY_LABELS[selection.policy]})은 개발 문제에서 기준 정책보다 평균 ${((selection.devMeanScore - selection.baselineMeanScore) * 100).toFixed(0)}점 높았다. 독립 평가에서 재현되기 전에는 개선으로 확정하지 않는다.`,
      );
    } else {
      degraded.push("개발 문제에서 기준 정책을 넘는 정책이 확인되지 않았다. 정책 변경만으로 성능이 오르지 않는다는 결과를 그대로 보존한다.");
    }
  }
  if (transfer && transfer.completedCells >= transfer.expectedCells) {
    const byCondition = Object.fromEntries(
      transfer.conditions.map((c) => [c.condition, c]),
    );
    improved.push(
      `경험 전이: 기억 없음 ${byCondition.no_memory?.passed}/${byCondition.no_memory?.recorded}, 직접 기억 ${byCondition.direct_memory?.passed}/${byCondition.direct_memory?.recorded}, 원리 기억 ${byCondition.principle_memory?.passed}/${byCondition.principle_memory?.recorded} 통과. 직접 답 기억과 일반화 원리의 효과를 분리해 해석한다.`,
    );
    const retrievalMisses = transfer.problems
      .filter((p) => p.retrieval && p.retrieval.targetRank === null);
    if (retrievalMisses.length) {
      bottlenecks.push(
        `전이 문제 ${retrievalMisses.length}개에서 목표 경험이 검색 상위 5건에 들지 못했다(${retrievalMisses.map((p) => p.id).join(", ")}). 검색 실패와 적용 실패를 분리해야 한다.`,
      );
    }
  }
  if (evaluation && evaluation.completedCells >= evaluation.expectedCells) {
    const base = evaluation.conditions.find((c) => c.condition === "baseline");
    const selected = evaluation.conditions.find((c) => c.condition !== "baseline");
    if (base?.meanScore !== null && base?.meanScore !== undefined
      && selected?.meanScore !== null && selected?.meanScore !== undefined) {
      const delta = (selected.meanScore - base.meanScore) * 100;
      if (delta > 0) {
        improved.push(`독립 평가에서 선택 정책이 기준 정책보다 평균 ${delta.toFixed(0)}점 높았다. 개발에 쓰지 않은 문제에서의 쌍비교다.`);
      } else {
        degraded.push(`독립 평가에서 선택 정책이 기준 정책보다 평균 ${Math.abs(delta).toFixed(0)}점 낮거나 같았다. 개발 문제의 우위가 전이되지 않은 실패로 보존한다.`);
      }
    }
  }
  if (reviews.length) {
    const scores = reviews.map((r) => r.score ?? 0);
    const autoScores = reviews.map((r) =>
      parseJson<{ autoRubricScore?: number }>(r.detailJson, {}).autoRubricScore ?? 0);
    bottlenecks.push(
      `정성 의미 검토 ${reviews.length}건: 의미 점수 평균 ${(scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(0)}점, 자동 루브릭 평균 ${(autoScores.reduce((a, b) => a + b, 0) / autoScores.length).toFixed(0)}점. 두 점수가 벌어지면 키워드 채점의 천장·게임 가능성을 의심해야 한다.`,
    );
  }
  const completionFailures = completion?.stages.flatMap((s) =>
    s.failures.map((f) => `${s.stage} ${f.problemId}-${f.condition}: ${f.error}`)) ?? [];
  if (completionFailures.length) {
    bottlenecks.push(
      `완료 실행 중 인프라 실패 ${completionFailures.length}건이 있었고 해당 셀은 모델 실패로 채점하지 않고 재시도해 채웠다. 큰 패킷·긴 도구 루프의 추론 시간 초과가 실행 환경 병목으로 남아 있다.`,
    );
  }
  bottlenecks.push(
    "남은 지능 병목: ① 정성 루브릭의 천장 효과로 정책 차이 측정 곤란 ② 기억 검색의 관련성 선별(인용 증거 부족) ③ 검증 단계 효과의 표본 부족(6문항) ④ 모델 식별자·토큰 비용 미노출로 재현성 제한 ⑤ 문제 수가 적어 모든 효과는 쌍비교 경향이지 독립 표본 추정이 아니다.",
  );

  const payload = {
    generatedAt: new Date().toISOString(),
    pilot: pilot ? {
      runLabel: pilot.runLabel, status: pilot.status,
      completedCells: pilot.completedCells, expectedCells: pilot.expectedCells,
      missing: pilot.missing, integrityIssues: pilot.integrityIssues,
      violations: pilot.violations, systemSummary: pilot.systemSummary,
      reclassifiedSummary: pilot.reclassifiedSummary,
      classifierAgreement: pilot.classifierAgreement,
      disagreements: pilot.disagreements, note: pilot.note,
    } : null,
    policy: policy ? {
      status: policy.status, completedCells: policy.completedCells,
      expectedCells: policy.expectedCells, conditions: policy.conditions,
      selectionCriterion: policy.selectionCriterion,
    } : null,
    transfer: transfer ? {
      status: transfer.status, completedCells: transfer.completedCells,
      expectedCells: transfer.expectedCells, conditions: transfer.conditions,
      problems: transfer.problems,
    } : null,
    independentEval: evaluation ? {
      status: evaluation.status, completedCells: evaluation.completedCells,
      expectedCells: evaluation.expectedCells, conditions: evaluation.conditions,
    } : null,
    semanticReviews: reviews.map((r) => ({
      cellRef: r.cellRef, verdict: r.verdict, score: r.score,
      detail: parseJson<Record<string, unknown>>(r.detailJson, {}),
    })),
    improvementCandidates: candidates.map((c) => ({
      id: c.id, failureClass: c.failureClass, title: c.title,
      status: c.status, result: c.result,
    })),
    completion: completion ? {
      durationMs: completion.durationMs,
      stages: completion.stages,
      note: "시간 초과 등 인프라 실패 셀은 모델 실패로 채점하지 않고 프롬프트·데이터·도구·기억은 동결한 채 추론 시간 예산만 확대해 재시도했다. 재시도 기록을 그대로 보존한다.",
    } : null,
    conclusions: { improved, degraded, policyEffect, bottlenecks },
    preservedFailures: [
      ...completionFailures,
      ...degraded,
      ...candidates
        .filter((c) => c.status === "rejected" || c.status === "dev_no_improvement")
        .map((c) => `${c.title}: ${c.result ?? "결과 미기록"}`),
    ],
  };
  const fingerprint = hashText(canonicalJson({
    pilotCells: pilot?.completedCells ?? 0,
    policyCells: policy?.completedCells ?? 0,
    transferCells: transfer?.completedCells ?? 0,
    evalCells: evaluation?.completedCells ?? 0,
    reviews: reviews.length,
  }));
  const id = `empirical-report:${new Date().toISOString()}:${fingerprint.slice(0, 8)}`;
  await db.insert(schema.empiricalReports).values({
    id,
    title: "Muse Intelligence Phase 3·4 실증 연구 보고",
    payloadJson: JSON.stringify(payload),
    dataFingerprint: fingerprint,
    generatedAt: new Date(),
  }).onConflictDoNothing();
  invalidate(ctx, "empirical");
  return { id, payload };
}

// ---------------------------------------------------------------------------
// Completion: fill every missing cell, evaluate on the frozen independent
// problems, then regenerate the report. One action invocation cannot do
// this inline: the Space action deadline (~2 minutes, measured) refuses
// new inference calls long before ~80 cells finish. So completion runs
// as a background agent task (the same pattern as the news pipeline):
// the task repeatedly calls runEmpiricalStage chunks, each with a fresh
// deadline, in dependency order, retrying inference-timeout cells under
// the identical frozen manifests instead of scoring them as model
// failures. Progress persists cell by cell, so an interrupted task
// resumes from the missing cells. The task finishes through
// ingestEmpiricalCompletion, which verifies the recorded state
// server-side and regenerates the report only when every stage is
// actually complete.
// ---------------------------------------------------------------------------

const COMPLETION_SETTING_KEY = "empirical_completion_last";

async function completionState(ctx: Ctx): Promise<{
  allComplete: boolean;
  stages: CompletionStageSummary[];
  qualitativeCells: number;
  semanticReviews: number;
}> {
  const pilot = await analyzePilot(ctx);
  const policy = await experimentView(ctx, POLICY_RUN_LABEL);
  const transfer = await experimentView(ctx, TRANSFER_RUN_LABEL);
  const evaluation = await experimentView(ctx, EVAL_RUN_LABEL);
  const db = ctx.db<typeof schema>();
  const reviews = await db.select({ id: schema.empiricalReviews.id })
    .from(schema.empiricalReviews)
    .where(eq(schema.empiricalReviews.reviewKind, "semantic"));
  const qualitativeCells = pilot
    ? pilot.problems.filter((p) => p.kind === "qualitative")
      .reduce((sum, p) => sum + p.cells.length, 0)
    : 0;
  const stage = (
    name: string, completed: number, expected: number,
  ): CompletionStageSummary => ({
    stage: name,
    status: expected > 0 && completed >= expected ? "complete" : "partial",
    completedCells: completed, expectedCells: expected,
    rounds: 0, durationMs: 0, failures: [],
  });
  const stages = [
    stage("pilot", pilot?.completedCells ?? 0, pilot?.expectedCells ?? 30),
    stage("semantic", reviews.length, qualitativeCells),
    stage("policy", policy?.completedCells ?? 0, policy?.expectedCells ?? 30),
    stage("transfer", transfer?.completedCells ?? 0, transfer?.expectedCells ?? 12),
    stage("eval", evaluation?.completedCells ?? 0, evaluation?.expectedCells ?? 12),
  ];
  return {
    allComplete: stages.every((s) => s.status === "complete"),
    stages,
    qualitativeCells,
    semanticReviews: reviews.length,
  };
}

function buildCompletionTaskMessage(stages: CompletionStageSummary[]): string {
  const summary = stages
    .map((s) => `${s.stage} ${s.completedCells}/${s.expectedCells}`)
    .join(", ");
  return [
    "Financial Monitor Phase 3·4 실증 연구의 누락 셀을 채우고, 동결된 독립 문제로 평가한 뒤, 보고서를 다시 생성하는 백그라운드 작업이다.",
    `현재 기록 상태: ${summary}.`,
    "",
    "실행 방법 (반드시 이 순서와 도구만 사용하라):",
    "1. artifact.invoke_action 도구로 slug='financial-intelligence-space', action_name='runEmpiricalStage'를 호출한다. args는 {stage: 단계, maxCells: 4} 형식이다.",
    "2. 단계 순서는 pilot -> semantic -> policy -> transfer -> eval 이다. 한 단계의 결과 status가 complete가 될 때까지 같은 단계를 반복 호출한 뒤 다음 단계로 넘어간다. 단계당 최대 25회까지 호출한다.",
    "3. 각 청크는 최대 약 2분이 걸릴 수 있다. failures에 시간 초과가 있어도 해당 셀은 모델 실패가 아니므로 같은 단계를 다시 호출해 재시도한다. completedCells가 늘지 않는 청크가 5회 연속이면 그 단계를 중단하고 다음 단계로 넘어가되, 최종 요약에 그 사실을 적는다.",
    "4. eval 단계는 정책 비교가 완료된 뒤에만 동결·실행된다. status가 blocked이면 policy 단계를 먼저 완료하라.",
    "5. eval 단계까지 시도한 뒤에는 완료 여부와 관계없이 runEmpiricalStage를 {stage: report, maxCells: 1}로 한 번 호출해 보고서를 다시 생성한다. 파일럿 EVAL-N4-B처럼 반복 시간 초과로 남는 셀이 있으면 모델 실패로 채점하지 말고 누락으로 보고한다.",
    "6. 마지막으로 ingestEmpiricalCompletion 액션을 호출해 결과를 기록한다. args: {allComplete: 모든 단계 완료 여부, summary: 단계별 최종 셀 수와 재시도·실패 내역을 적은 한국어 요약}. 서버가 실제 기록을 검증하고 보고서를 다시 생성한다.",
    "",
    "금지 사항: 코드·프롬프트·도구·정책 버전을 변경하지 마라. 동결 매니페스트를 수정하거나 셀을 삭제·덮어쓰지 마라. 새로운 금융 데이터를 수집하지 마라. 외부 공개·결제·계정 연결·정기 작업 등록을 하지 마라. 위 액션들 외의 액션을 호출하지 마라 (상태 확인이 필요하면 getEmpiricalWorkspace만 허용).",
    "완료되지 않은 실험의 성능을 주장하지 마라. 중간에 중단되더라도 기록된 셀은 보존되며, 요약에 어디까지 진행됐는지 정확히 적어라.",
  ].join("\n");
}

async function startEmpiricalCompletion(ctx: Ctx): Promise<CompletionResult> {
  const state = await completionState(ctx);
  if (state.allComplete) {
    const report = await generateEmpiricalReport(ctx, {
      stages: state.stages, durationMs: 0,
    });
    return {
      started: false, allComplete: true, reportId: report.id,
      stages: state.stages,
      note: "모든 단계가 이미 완료돼 있어 보고서를 다시 생성했다.",
    };
  }
  // 30-minute dedupe bucket: prevents duplicate concurrent completion
  // tasks while still allowing a later retry if a task stalls.
  const bucket = Math.floor(Date.now() / (30 * 60_000));
  const spawn = await ctx.agent.spawnTask(
    buildCompletionTaskMessage(state.stages),
    {
      expectsAction: "ingestEmpiricalCompletion",
      dedupeKey: `empirical-completion-${bucket}`,
    },
  );
  const summary = state.stages
    .map((s) => `${s.stage} ${s.completedCells}/${s.expectedCells}`)
    .join(" · ");
  if (!spawn.ok) {
    return {
      started: false, allComplete: false, reportId: null,
      stages: state.stages,
      note: `백그라운드 완료 작업을 시작하지 못했다(${spawn.error}). 현재 상태: ${summary}. 단계별 버튼으로 직접 재개할 수 있다.`,
    };
  }
  return {
    started: true, allComplete: false, reportId: null,
    stages: state.stages,
    note: `백그라운드 완료 작업을 시작했다. 현재 상태: ${summary}. 작업이 누락 셀을 단계 순서대로 채우고, 동결된 독립 문제로 평가한 뒤 보고서를 다시 생성한다. 진행 상황은 이 화면의 셀 수로 확인할 수 있다.`,
  };
}

async function ingestEmpiricalCompletion(
  ctx: Ctx,
  args: { allComplete: boolean; summary: string },
): Promise<{ ok: true; verifiedAllComplete: boolean; reportId: string | null }> {
  const state = await completionState(ctx);
  // The report is regenerated from the verified recorded state even
  // when a cell remains missing after repeated timeouts; incomplete
  // stages stay marked unmeasured inside the report.
  const report = await generateEmpiricalReport(ctx, {
    stages: state.stages, durationMs: 0,
  });
  const reportId: string | null = report.id;
  const db = ctx.db<typeof schema>();
  const record = JSON.stringify({
    at: new Date().toISOString(),
    claimedAllComplete: args.allComplete,
    verifiedAllComplete: state.allComplete,
    summary: args.summary.slice(0, 4000),
    stages: state.stages.map((s) => ({
      stage: s.stage, status: s.status,
      completedCells: s.completedCells, expectedCells: s.expectedCells,
    })),
    reportId,
  });
  await db.insert(schema.settings)
    .values({ key: COMPLETION_SETTING_KEY, value: record })
    .onConflictDoUpdate({
      target: schema.settings.key, set: { value: record },
    });
  invalidate(ctx, "empirical");
  return { ok: true, verifiedAllComplete: state.allComplete, reportId };
}

// ---------------------------------------------------------------------------
// Workspace + actions
// ---------------------------------------------------------------------------

async function loadEmpiricalWorkspace(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const pilot = await analyzePilot(ctx);
  const policy = await experimentView(ctx, POLICY_RUN_LABEL);
  const transfer = await experimentView(ctx, TRANSFER_RUN_LABEL);
  const evaluation = await experimentView(ctx, EVAL_RUN_LABEL);
  const selection = await selectedPolicy(ctx);
  const reviews = await db.select().from(schema.empiricalReviews)
    .where(eq(schema.empiricalReviews.reviewKind, "semantic"))
    .orderBy(asc(schema.empiricalReviews.cellRef));
  const latestReport = (await db.select().from(schema.empiricalReports)
    .orderBy(desc(schema.empiricalReports.generatedAt)).limit(1))[0];
  const completionRow = (await db.select().from(schema.settings)
    .where(eq(schema.settings.key, COMPLETION_SETTING_KEY)).limit(1))[0];
  return {
    completion: completionRow
      ? parseJson<Record<string, unknown>>(completionRow.value, {})
      : null,
    pilot,
    policy,
    transfer,
    evaluation,
    selection: selection ? {
      policy: selection.policy,
      label: POLICY_LABELS[selection.policy],
      devMeanScore: selection.devMeanScore,
      baselineMeanScore: selection.baselineMeanScore,
      policyComplete: selection.complete,
    } : null,
    semanticReviews: reviews.map((r) => ({
      cellRef: r.cellRef, verdict: r.verdict, score: r.score,
      detail: parseJson<{
        strengths?: string[]; flaws?: string[]; keywordGaming?: boolean;
        note?: string; autoRubricScore?: number;
      }>(r.detailJson, {}),
    })),
    protocols: {
      policies: POLICIES.map((policyId) => ({
        id: policyId, label: POLICY_LABELS[policyId],
      })),
      selectionCriterion: SELECTION_CRITERION,
      transferDesign:
        "표면이 다른 문제 4개 × 기억 없음/직접 답 기억/일반화 원리 기억. 검색(목표 경험 순위), 선별(답변 인용), 추상화·적용(루브릭)을 분리 측정한다.",
      evalDesign:
        "개발에 쓰지 않은 숫자 3문항·정성 3문항 × 기준 정책/선택 정책. 정책 비교 완료 후에만 동결하며, 동결 데이터 밖 조회는 서버 스냅샷으로 차단하고 버전이 바뀌면 재개를 거부한다.",
      taxonomy: [...FAILURE_TAXONOMY],
    },
    latestReport: latestReport ? {
      id: latestReport.id,
      title: latestReport.title,
      generatedAt: latestReport.generatedAt.toISOString(),
      payload: parseJson<Record<string, unknown>>(latestReport.payloadJson, {}),
    } : null,
  };
}

const stageResultSchema = z.object({
  stage: z.string(), status: z.string(),
  completedCells: z.number(), expectedCells: z.number(),
  ranCells: z.number(),
  failures: z.array(z.object({
    problemId: z.string(), condition: z.string(), error: z.string(),
  })),
  note: z.string(),
});

export function createEmpiricalActions() {
  return {
    getEmpiricalWorkspace: defineAction({
      description:
        "Returns the Phase 3·4 empirical research workspace: frozen v3 pilot completeness and permission-boundary audit, per-problem A–E comparison with evidence-based failure reclassification beside the automatic classifier, semantic reviews of qualitative answers, reasoning-policy comparison, experience-transfer and independent-evaluation experiment states, and the latest final report snapshot. Reads stored records only.",
      request: z.object({}),
      response: z.object({ workspace: z.unknown() }),
      async handler(ctx): Promise<{ workspace: unknown }> {
        return { workspace: await loadEmpiricalWorkspace(ctx) };
      },
    }),
    runEmpiricalStage: defineAction({
      description:
        "Runs one bounded chunk of a Phase 3·4 empirical stage and leaves the rest for resume: pilot (missing frozen cells only, manifest unchanged), semantic (qualitative answer review beside the keyword rubric), policy (five reasoning policies on dev problems under identical data/tools/memory), transfer (surface-different problems under no/direct/principle memory), eval (independent unused problems, baseline vs dev-selected policy, frozen before running), or report (deterministic final report snapshot preserving failed improvements).",
      request: z.object({
        stage: z.enum(["pilot", "semantic", "policy", "transfer", "eval", "report"]),
        maxCells: z.number().int().min(1).max(6).default(3),
      }),
      response: stageResultSchema,
      async handler(ctx, args): Promise<StageResult> {
        return runEmpiricalStageInternal(ctx, args.stage, args.maxCells);
      },
    }),
    completeEmpiricalResearch: defineAction({
      description:
        "Starts the background completion task that fills every missing Phase 3·4 empirical cell in dependency order (frozen v3 pilot, semantic review, reasoning-policy comparison, experience transfer, then independent evaluation on frozen unused problems with baseline vs the dev-selected policy), retrying inference-timeout cells under the identical frozen manifests instead of scoring them as model failures, and regenerates the final report. One action invocation cannot finish inline within the Space action deadline, so the task loops bounded stage chunks; progress persists cell by cell and rerunning resumes from the missing cells. If every stage is already complete, regenerates the report immediately.",
      request: z.object({}),
      response: z.object({
        started: z.boolean(),
        allComplete: z.boolean(),
        reportId: z.string().nullable(),
        stages: z.array(z.object({
          stage: z.string(), status: z.string(),
          completedCells: z.number(), expectedCells: z.number(),
          rounds: z.number(), durationMs: z.number(),
          failures: z.array(z.object({
            problemId: z.string(), condition: z.string(), error: z.string(),
          })),
        })),
        note: z.string(),
      }),
      async handler(ctx): Promise<CompletionResult> {
        return startEmpiricalCompletion(ctx);
      },
    }),
    ingestEmpiricalCompletion: defineAction({
      description:
        "Records the background empirical-completion task's result after verifying the actual recorded cell counts server-side; regenerates the final report snapshot from the verified recorded state, with any incomplete stage marked unmeasured inside the report. The claimed summary is stored beside the verified counts, never instead of them.",
      request: z.object({
        allComplete: z.boolean(),
        summary: z.string().trim().min(1).max(4000),
      }),
      response: z.object({
        ok: z.literal(true),
        verifiedAllComplete: z.boolean(),
        reportId: z.string().nullable(),
      }),
      async handler(ctx, args): Promise<{
        ok: true; verifiedAllComplete: boolean; reportId: string | null;
      }> {
        return ingestEmpiricalCompletion(ctx, args);
      },
    }),
  };
}
